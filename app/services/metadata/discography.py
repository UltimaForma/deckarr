"""Full Artist Discography Browser service (Discogs + MusicBrainz + Local Library cross-check)."""

import asyncio
import json
import logging
import re
import time
from collections import defaultdict
from typing import Any, Optional

from sqlalchemy.orm import Session

from app.models import AudioAnalysisCache, HistoryEvent, LooseTrackCache, Release, Series
from app.services.metadata.aggregator import MetadataAggregator, _titles_refer_to_same_release
from app.utils import get_setting, normalize_text, slugify, sort_title

logger = logging.getLogger(__name__)

# In-memory TTL cache for external Discogs/MusicBrainz artist discographies (avoids rate-limit delays on reopen)
_DISCOGRAPHY_CACHE_TTL_SEC = 600.0
_DISCOGRAPHY_CACHE_MAX = 40
_DISCOGRAPHY_CACHE: dict[tuple[str, Optional[int], Optional[str]], tuple[float, dict[str, Any]]] = {}

_FEAT_SPLIT_RE = re.compile(r"\s*(?:\(|\b)(?:feat\.?|ft\.?|featuring)\s+([^)]+?)(?:\)|$)", re.IGNORECASE)
_COLLAB_SPLIT_RE = re.compile(
    r"\s+(?:vs\.?|versus|presents|pres\.?|meets|with|x)\s+|,\s*|;\s*|\s*/\s*",
    re.IGNORECASE,
)
_ELECTRONIC_HINTS = {
    "trance", "electronic", "techno", "house", "progressive", "uplifting", "eurodance",
    "edm", "dj", "producer", "ambient", "downtempo", "breaks", "drum and bass", "dnb",
    "hardstyle", "psytrance", "balearic", "chillout", "club", "dance", "synth", "rave",
}
_STRIP_MIX_PARENS_RE = re.compile(
    r"\s*[\(\[][^)\]]*(?:mix|remix|edit|version|dub|rework|remaster|bootleg|club|radio|extended|original|vocal|instrumental|acoustic|ep|single)[^)\]]*[\)\]]",
    re.IGNORECASE,
)


def extract_artist_candidates(raw_artist: str) -> tuple[str, list[str]]:
    """
    Parse a track's artist tag into (primary_artist, related_artists).
    Keeps iconic duos with '&' intact (e.g. 'Above & Beyond', 'Aly & Fila') as primary,
    while stripping 'feat./ft.' and splitting 'vs. / presents / ,' into quick-switch chips.
    """
    raw = (raw_artist or "").strip()
    if not raw or raw.lower() in {"unknown artist", "various artists", "various", "va"}:
        return "", []

    related: list[str] = []

    def _add_rel(name: str) -> None:
        cleaned = re.sub(r"\s+", " ", (name or "").strip(" -–—()[]"))
        if cleaned and cleaned.lower() not in {"various", "various artists", "va", "unknown artist"}:
            if all(normalize_text(cleaned) != normalize_text(r) for r in related):
                related.append(cleaned)

    # Extract featured vocalists/artists
    for m in _FEAT_SPLIT_RE.finditer(raw):
        for part in re.split(r"\s*&\s*|,\s*", m.group(1)):
            _add_rel(part)

    without_feat = _FEAT_SPLIT_RE.sub("", raw).strip(" -–—")
    # Split on vs. / presents / comma / slash
    collab_parts = [p.strip() for p in _COLLAB_SPLIT_RE.split(without_feat) if p.strip()]

    primary = collab_parts[0] if collab_parts else without_feat
    for p in collab_parts[1:]:
        _add_rel(p)

    # If primary contains '&' (could be a duo OR two solo artists), keep duo as primary
    # and also add each half as a related quick-switch option!
    if " & " in primary:
        for half in primary.split(" & "):
            _add_rel(half)

    # Remove primary itself from related list
    prim_norm = normalize_text(primary)
    related = [r for r in related if normalize_text(r) != prim_norm]
    return primary or raw, related[:8]


def _pick_best_artist_hit(hits: list[dict[str, Any]], query: str) -> Optional[dict[str, Any]]:
    """Choose the best matching Discogs or MusicBrainz artist, favoring exact name + electronic genre."""
    if not hits:
        return None
    q_norm = normalize_text(query)
    best = hits[0]
    best_score = -100

    for idx, h in enumerate(hits):
        title = (h.get("title") or "").strip()
        t_norm = normalize_text(title)
        score = max(0, 10 - idx)
        if t_norm == q_norm:
            score += 50
        elif q_norm and (t_norm.startswith(q_norm) or q_norm in t_norm):
            score += 20
        desc_blob = f"{h.get('description', '')} {' '.join(h.get('genres') or [])}".lower()
        if any(hint in desc_blob for hint in _ELECTRONIC_HINTS):
            score += 18
        if h.get("cover_url"):
            score += 4
        if score > best_score:
            best_score = score
            best = h

    return best


def _merge_discography_items(
    discogs_items: list[dict[str, Any]],
    mb_items: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Merge Discogs and MusicBrainz discography lists without losing IDs, labels, or covers."""
    merged: list[dict[str, Any]] = []
    index_by_key: dict[tuple[str, str], int] = {}
    index_by_title: dict[str, int] = {}

    # Seed with Discogs first (better electronic Single/EP/Remix coverage & labels)
    for item in discogs_items:
        entry = dict(item)
        entry["sources"] = list(entry.get("sources") or ["discogs"])
        norm_t = normalize_text(entry.get("title", ""))
        key = (entry["category"], norm_t)
        if norm_t and key not in index_by_key:
            index_by_key[key] = len(merged)
            if norm_t not in index_by_title:
                index_by_title[norm_t] = len(merged)
            merged.append(entry)

    # Merge MusicBrainz release-groups
    for mb in mb_items:
        norm_t = normalize_text(mb.get("title", ""))
        if not norm_t:
            continue
        key = (mb["category"], norm_t)
        match_idx = index_by_key.get(key)
        if match_idx is None:
            # Also match across single_ep <-> album if exact normalized title & year within 1 year
            cand_idx = index_by_title.get(norm_t)
            if cand_idx is not None:
                cand = merged[cand_idx]
                same_group = cand["category"] == mb["category"] or (
                    {cand["category"], mb["category"]} <= {"album", "single_ep"}
                )
                y1, y2 = cand.get("year"), mb.get("year")
                year_ok = not y1 or not y2 or abs(int(y1) - int(y2)) <= 1
                if same_group and year_ok:
                    match_idx = cand_idx

        if match_idx is not None:
            existing = merged[match_idx]
            if not existing.get("musicbrainz_release_group_id"):
                existing["musicbrainz_release_group_id"] = mb.get("musicbrainz_release_group_id")
            if "musicbrainz" not in existing["sources"]:
                existing["sources"].append("musicbrainz")
            if not existing.get("cover_url") and mb.get("cover_url"):
                existing["cover_url"] = mb["cover_url"]
            if mb.get("year") and (not existing.get("year") or mb["year"] < existing["year"]):
                existing["year"] = mb["year"]
                existing["release_date"] = mb.get("release_date") or str(mb["year"])
            # MusicBrainz primary-type "Album" is very reliable — promote ambiguous Discogs single_ep if MB says Album
            if mb["category"] == "album" and existing["category"] == "single_ep" and existing.get("release_type") == "Single / Release":
                existing["category"] = "album"
                existing["release_type"] = "Album"
        else:
            entry = dict(mb)
            entry["sources"] = list(entry.get("sources") or ["musicbrainz"])
            index_by_key[key] = len(merged)
            if norm_t not in index_by_title:
                index_by_title[norm_t] = len(merged)
            merged.append(entry)

    # Sort newest first (unknown years last), then alphabetically
    merged.sort(key=lambda r: (r.get("year") is not None, r.get("year") or 0, r.get("title", "").lower()), reverse=True)
    return merged


def _build_loose_lookup(db: Session, artist_norm: str) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]], list[dict[str, Any]]]:
    """
    Query SQLite LooseTrackCache + AudioAnalysisCache (fast, zero disk I/O) to cross-check
    which tracks/remixes by this artist the user already owns in Loose Tracks.
    """
    rows = (
        db.query(
            LooseTrackCache.file_path,
            LooseTrackCache.artist,
            LooseTrackCache.title,
            LooseTrackCache.file_name,
            LooseTrackCache.format,
            LooseTrackCache.duration_sec,
            LooseTrackCache.full_key,
            LooseTrackCache.base_key,
            AudioAnalysisCache.bpm,
            AudioAnalysisCache.camelot_key,
        )
        .outerjoin(AudioAnalysisCache, LooseTrackCache.file_path == AudioAnalysisCache.file_path)
        .all()
    )

    artist_loose: list[dict[str, Any]] = []
    by_norm_title: dict[str, list[dict[str, Any]]] = defaultdict(list)
    all_parsed: list[dict[str, Any]] = []

    for r in rows:
        art = (r[1] or "").strip()
        ttl = (r[2] or "").strip()
        art_norm = normalize_text(art)
        ttl_norm = normalize_text(ttl)
        base_ttl = normalize_text(_STRIP_MIX_PARENS_RE.sub("", ttl).strip()) or ttl_norm
        info = {
            "file_path": r[0],
            "artist": art,
            "title": ttl,
            "file_name": r[3] or "",
            "format": r[4] or "",
            "duration_sec": r[5] or 0.0,
            "bpm": r[8],
            "camelot_key": r[9] or "",
            "_art_norm": art_norm,
            "_ttl_norm": ttl_norm,
            "_base_ttl": base_ttl,
        }
        all_parsed.append(info)
        if ttl_norm:
            by_norm_title[ttl_norm].append(info)
        if base_ttl and base_ttl != ttl_norm:
            by_norm_title[base_ttl].append(info)

        if artist_norm and (
            artist_norm in art_norm
            or (art_norm and art_norm in artist_norm and len(art_norm) >= 4)
            or artist_norm in ttl_norm  # Catches remixes like "Track (Ferry Corsten Remix)"
        ):
            artist_loose.append({
                "file_path": r[0],
                "artist": art,
                "title": ttl,
                "file_name": r[3] or "",
                "format": r[4] or "",
                "duration_sec": r[5] or 0.0,
                "bpm": r[8],
                "camelot_key": r[9] or "",
            })

    artist_loose.sort(key=lambda t: (t["artist"].lower(), t["title"].lower()))
    return artist_loose, by_norm_title, all_parsed


def _match_item_to_loose(
    item_title: str,
    item_artist: str,
    target_artist_norm: str,
    is_remix: bool,
    by_norm_title: dict[str, list[dict[str, Any]]],
    artist_parsed: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Find matching local Loose Tracks for a discography release or track."""
    raw_t = (item_title or "").strip()
    norm_t = normalize_text(raw_t)
    base_t = normalize_text(_STRIP_MIX_PARENS_RE.sub("", raw_t).strip()) or norm_t
    item_art_norm = normalize_text(item_artist)

    hits: list[dict[str, Any]] = []
    seen_paths: set[str] = set()

    def _consider(tr: dict[str, Any]) -> None:
        if tr["file_path"] in seen_paths:
            return
        if is_remix:
            # For a remix entry, the local track must mention either the remixer or the original artist
            if (
                target_artist_norm not in tr["_ttl_norm"]
                and target_artist_norm not in tr["_art_norm"]
                and (not item_art_norm or item_art_norm not in tr["_art_norm"])
            ):
                return
        else:
            # Main release: require artist overlap (either target artist or release artist)
            if target_artist_norm and target_artist_norm not in tr["_art_norm"] and target_artist_norm not in tr["_ttl_norm"]:
                if not item_art_norm or item_art_norm not in tr["_art_norm"]:
                    return
        seen_paths.add(tr["file_path"])
        hits.append({
            "file_path": tr["file_path"],
            "artist": tr["artist"],
            "title": tr["title"],
            "format": tr["format"],
            "duration_sec": tr["duration_sec"],
            "bpm": tr["bpm"],
            "camelot_key": tr["camelot_key"],
        })

    for key in (norm_t, base_t):
        if key and key in by_norm_title:
            for cand in by_norm_title[key]:
                _consider(cand)

    # Secondary fuzzy check within this artist's own loose tracks (e.g. "Punk (Kid Vicious Remix)" matches Single "Punk")
    if not hits and len(base_t) >= 4:
        pattern = re.compile(rf"\b{re.escape(base_t)}\b")
        for tr in artist_parsed:
            if pattern.search(tr["_base_ttl"]) or pattern.search(tr["_ttl_norm"]):
                _consider(tr)

    return hits[:6]


def _enrich_with_local_library(
    db: Session,
    payload: dict[str, Any],
) -> dict[str, Any]:
    """Attach fresh local ownership flags (Loose Tracks + Artist Albums library) to a cached discography payload."""
    artist_info = dict(payload["artist"])
    artist_name = artist_info.get("name") or ""
    artist_norm = normalize_text(artist_name)

    # 1) Check Artist Albums library (`Series` with entry_kind == 'artist')
    matching_series: Optional[Series] = None
    all_artist_series = db.query(Series).filter(Series.entry_kind == "artist").all()
    dg_id = artist_info.get("discogs_artist_id")
    mb_id = artist_info.get("musicbrainz_artist_id")
    for s in all_artist_series:
        if mb_id and s.musicbrainz_artist_id == mb_id:
            matching_series = s
            break
        if dg_id and s.discogs_artist_id == dg_id:
            matching_series = s
            break
        if artist_norm and normalize_text(s.title) == artist_norm:
            matching_series = s
            break

    library_releases = list(matching_series.releases) if matching_series else []
    artist_info["in_library"] = matching_series is not None
    artist_info["library_series_id"] = matching_series.id if matching_series else None
    artist_info["library_imported_albums"] = sum(1 for r in library_releases if r.status in ("imported", "curated"))
    artist_info["library_total_albums"] = len(library_releases)

    # 2) Check Loose Tracks cache
    artist_loose, by_norm_title, all_parsed = _build_loose_lookup(db, artist_norm)
    artist_parsed = [
        tr for tr in all_parsed
        if artist_norm and (artist_norm in tr["_art_norm"] or artist_norm in tr["_ttl_norm"])
    ]

    enriched_items: list[dict[str, Any]] = []
    for raw_item in payload.get("items") or []:
        item = dict(raw_item)
        # Match against Artist Albums library releases
        lib_rel = None
        for r in library_releases:
            if (
                (item.get("musicbrainz_release_group_id") and r.musicbrainz_release_group_id == item["musicbrainz_release_group_id"])
                or (item.get("discogs_master_id") and r.discogs_master_id == item["discogs_master_id"])
                or (item.get("discogs_release_id") and r.discogs_release_id == item["discogs_release_id"])
                or _titles_refer_to_same_release(
                    title_a=r.title or "",
                    mixer_a=r.mixer or "",
                    vol_a=r.volume_number or "",
                    title_b=item.get("title") or "",
                    mixer_b=item.get("artist") or "",
                    vol_b=str(item.get("year") or ""),
                    series_title=artist_name,
                )
            ):
                lib_rel = r
                break

        item["library_release_id"] = lib_rel.id if lib_rel else None
        item["library_status"] = lib_rel.status if lib_rel else None
        item["library_quality"] = lib_rel.quality_obtained if lib_rel else ""

        loose_matches = _match_item_to_loose(
            item_title=item.get("title") or "",
            item_artist=item.get("artist") or artist_name,
            target_artist_norm=artist_norm,
            is_remix=(item.get("category") == "remix"),
            by_norm_title=by_norm_title,
            artist_parsed=artist_parsed,
        )
        item["in_loose_tracks"] = len(loose_matches) > 0
        item["loose_matches"] = loose_matches
        enriched_items.append(item)

    counts = {
        "all": len(enriched_items),
        "album": sum(1 for i in enriched_items if i["category"] == "album"),
        "single_ep": sum(1 for i in enriched_items if i["category"] == "single_ep"),
        "remix": sum(1 for i in enriched_items if i["category"] == "remix"),
        "compilation": sum(1 for i in enriched_items if i["category"] == "compilation"),
        "owned": sum(1 for i in enriched_items if i["in_loose_tracks"] or i["library_status"] in ("imported", "curated")),
    }

    return {
        **payload,
        "artist": artist_info,
        "counts": counts,
        "local_loose_tracks": artist_loose,
        "items": enriched_items,
    }


async def fetch_artist_discography(
    db: Session,
    artist_name: str,
    discogs_artist_id: Optional[int] = None,
    musicbrainz_artist_id: Optional[str] = None,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """
    Resolve an artist across Discogs & MusicBrainz, fetch their full discography
    (Studio Albums, Singles & EPs, Remixes, Compilations), and cross-check local ownership.
    """
    primary_name, related_artists = extract_artist_candidates(artist_name)
    effective_query = (primary_name or artist_name or "").strip()
    if not effective_query and not discogs_artist_id and not musicbrainz_artist_id:
        raise ValueError("Artist name is required")

    cache_key = (normalize_text(effective_query), discogs_artist_id, (musicbrainz_artist_id or "").strip() or None)
    now = time.monotonic()
    if not force_refresh and cache_key in _DISCOGRAPHY_CACHE:
        ts, cached_payload = _DISCOGRAPHY_CACHE[cache_key]
        if now - ts < _DISCOGRAPHY_CACHE_TTL_SEC:
            out = _enrich_with_local_library(db, cached_payload)
            out["cached"] = True
            return out

    agg = MetadataAggregator.from_db(db)

    # Step 1: Resolve artist on Discogs & MusicBrainz in parallel (unless IDs already chosen)
    dg_hits: list[dict[str, Any]] = []
    mb_hits: list[dict[str, Any]] = []
    search_tasks = []
    if not discogs_artist_id and effective_query:
        search_tasks.append(("dg", agg._safe_call(agg.discogs.search_artists(effective_query, limit=6), "discogs-artist")))
    if not musicbrainz_artist_id and effective_query:
        search_tasks.append(("mb", agg._safe_call(agg.mb.search_artists(effective_query, limit=6), "musicbrainz-artist")))

    if search_tasks:
        results = await asyncio.gather(*(t[1] for t in search_tasks))
        for (src, _), res in zip(search_tasks, results):
            if src == "dg":
                dg_hits = res
            else:
                mb_hits = res

    best_dg = _pick_best_artist_hit(dg_hits, effective_query) if dg_hits else None
    best_mb = _pick_best_artist_hit(mb_hits, effective_query) if mb_hits else None

    resolved_dg_id = discogs_artist_id or (best_dg.get("discogs_artist_id") if best_dg else None)
    resolved_mb_id = (musicbrainz_artist_id or "").strip() or (best_mb.get("musicbrainz_artist_id") if best_mb else None)
    resolved_name = (
        (best_mb.get("title") if best_mb and normalize_text(best_mb.get("title", "")) == normalize_text(effective_query) else "")
        or (best_dg.get("title") if best_dg else "")
        or (best_mb.get("title") if best_mb else "")
        or effective_query
    )

    # Build disambiguation alternatives so user can switch if multiple artists share the name
    alternatives: list[dict[str, Any]] = []
    for h in dg_hits[:5]:
        aid = h.get("discogs_artist_id")
        if aid and aid != resolved_dg_id:
            alternatives.append({
                "source": "discogs",
                "name": h.get("title", ""),
                "description": h.get("description", "Discogs Artist"),
                "discogs_artist_id": aid,
                "musicbrainz_artist_id": None,
                "cover_url": h.get("cover_url", ""),
            })
    for h in mb_hits[:5]:
        mid = h.get("musicbrainz_artist_id")
        if mid and mid != resolved_mb_id:
            alternatives.append({
                "source": "musicbrainz",
                "name": h.get("title", ""),
                "description": h.get("description", "MusicBrainz Artist"),
                "discogs_artist_id": None,
                "musicbrainz_artist_id": mid,
                "cover_url": h.get("cover_url", ""),
            })

    # Step 2: Fetch Discogs profile + Discogs full discography + MusicBrainz full discography in parallel!
    async def _empty_dict() -> dict[str, Any]:
        return {}

    async def _safe_dg_profile(aid: int) -> dict[str, Any]:
        try:
            return await agg.discogs.get_artist_profile(aid)
        except Exception as exc:
            logger.debug("Discogs artist profile failed for %s: %s", aid, exc)
            return {}

    async def _safe_dg_discog(aid: int, aname: str) -> list[dict[str, Any]]:
        try:
            return await agg.discogs.get_artist_full_discography(aid, artist_name=aname, max_pages=3)
        except Exception as exc:
            logger.warning("Discogs full discography failed for '%s' (%s): %s", aname, aid, exc)
            return []

    async def _safe_mb_discog(mid: str, aname: str) -> list[dict[str, Any]]:
        try:
            return await agg.mb.get_artist_full_discography(mid, artist_name=aname, max_pages=2)
        except Exception as exc:
            logger.warning("MusicBrainz full discography failed for '%s' (%s): %s", aname, mid, exc)
            return []

    dg_profile, dg_items, mb_items = await asyncio.gather(
        _safe_dg_profile(resolved_dg_id) if resolved_dg_id else _empty_dict(),
        _safe_dg_discog(resolved_dg_id, resolved_name) if resolved_dg_id else agg._safe_call(asyncio.sleep(0, result=[]), "dg-empty"),
        _safe_mb_discog(resolved_mb_id, resolved_name) if resolved_mb_id else agg._safe_call(asyncio.sleep(0, result=[]), "mb-empty"),
    )

    if dg_profile.get("name"):
        resolved_name = dg_profile["name"]

    merged_items = _merge_discography_items(dg_items, mb_items)

    cover_url = (
        dg_profile.get("cover_url")
        or (best_dg.get("cover_url") if best_dg else "")
        or next((i["cover_url"] for i in merged_items if i.get("cover_url")), "")
    )

    artist_obj = {
        "name": resolved_name,
        "query": artist_name,
        "discogs_artist_id": resolved_dg_id,
        "musicbrainz_artist_id": resolved_mb_id,
        "cover_url": cover_url,
        "profile": dg_profile.get("profile") or (best_mb.get("description") if best_mb else ""),
        "genres": (best_mb.get("genres") if best_mb else [])[:8],
        "aliases": dg_profile.get("aliases") or [],
        "discogs_url": dg_profile.get("discogs_url") or (f"https://www.discogs.com/artist/{resolved_dg_id}" if resolved_dg_id else ""),
        "musicbrainz_url": f"https://musicbrainz.org/artist/{resolved_mb_id}" if resolved_mb_id else "",
    }

    base_payload = {
        "artist": artist_obj,
        "related_artists": related_artists,
        "alternatives": alternatives[:8],
        "items": merged_items,
        "sources_used": [
            s for s, ok in (("discogs", bool(resolved_dg_id)), ("musicbrainz", bool(resolved_mb_id))) if ok
        ],
        "cached": False,
    }

    # Evict oldest entry if cache is full
    if len(_DISCOGRAPHY_CACHE) >= _DISCOGRAPHY_CACHE_MAX:
        oldest_key = min(_DISCOGRAPHY_CACHE, key=lambda k: _DISCOGRAPHY_CACHE[k][0])
        _DISCOGRAPHY_CACHE.pop(oldest_key, None)
    _DISCOGRAPHY_CACHE[cache_key] = (now, base_payload)

    return _enrich_with_local_library(db, base_payload)


async def fetch_discography_release_tracks(
    db: Session,
    discogs_master_id: Optional[int] = None,
    discogs_release_id: Optional[int] = None,
    musicbrainz_release_group_id: Optional[str] = None,
    artist_name: str = "",
    release_title: str = "",
) -> dict[str, Any]:
    """Fetch tracklist for any Discography Single/EP/Remix/Album and mark tracks already in Loose Tracks."""
    agg = MetadataAggregator.from_db(db)
    details: dict[str, Any] = {}

    if discogs_master_id or discogs_release_id:
        try:
            details = await agg.discogs.get_release_tracks(
                master_id=discogs_master_id,
                release_id=discogs_release_id,
            )
        except Exception as exc:
            logger.debug("Discogs tracklist fetch failed: %s", exc)

    if not details.get("tracks") and musicbrainz_release_group_id:
        try:
            details = await agg.mb.get_release_tracks(release_group_id=musicbrainz_release_group_id)
        except Exception as exc:
            logger.debug("MusicBrainz tracklist fetch failed: %s", exc)

    raw_tracks = details.get("tracks") or []
    artist_norm = normalize_text(artist_name)
    _artist_loose, by_norm_title, all_parsed = _build_loose_lookup(db, artist_norm)
    artist_parsed = [
        tr for tr in all_parsed
        if artist_norm and (artist_norm in tr["_art_norm"] or artist_norm in tr["_ttl_norm"])
    ]

    enriched_tracks: list[dict[str, Any]] = []
    for tr in raw_tracks:
        tr_artist = (tr.get("artist") or "").strip()
        if not tr_artist or tr_artist.lower() in {"various artists", "unknown artist"}:
            tr_artist = artist_name or tr_artist
        tr_title = (tr.get("title") or "").strip()
        matches = _match_item_to_loose(
            item_title=tr_title,
            item_artist=tr_artist,
            target_artist_norm=normalize_text(tr_artist) or artist_norm,
            is_remix="remix" in tr_title.lower(),
            by_norm_title=by_norm_title,
            artist_parsed=artist_parsed,
        )
        enriched_tracks.append({
            "disc": tr.get("disc", 1),
            "number": tr.get("number", ""),
            "artist": tr_artist,
            "title": tr_title,
            "duration_ms": tr.get("duration_ms"),
            "in_loose_tracks": len(matches) > 0,
            "loose_matches": matches,
        })

    return {
        "release_title": release_title,
        "label": details.get("label", ""),
        "catalog_number": details.get("catalog_number", ""),
        "disc_count": details.get("disc_count", 1),
        "tracks": enriched_tracks,
    }


def ensure_artist_album_in_library(
    db: Session,
    artist_name: str,
    album_title: str,
    year: Optional[int] = None,
    label: str = "",
    cover_url: str = "",
    release_type: str = "Album",
    discogs_artist_id: Optional[int] = None,
    musicbrainz_artist_id: Optional[str] = None,
    discogs_master_id: Optional[int] = None,
    discogs_release_id: Optional[int] = None,
    musicbrainz_release_group_id: Optional[str] = None,
) -> dict[str, Any]:
    """
    Ensure an Artist + specific Album exists in Deckarr's Artist Albums library so the user
    can immediately run Interactive Search or Auto-Search & Download with full auto-import!
    """
    clean_artist = (artist_name or "").strip()
    clean_album = (album_title or "").strip()
    if not clean_artist or not clean_album:
        raise ValueError("Artist name and album title are required")

    artist_norm = normalize_text(clean_artist)

    # 1) Find or create the Artist Series (`entry_kind='artist'`)
    series: Optional[Series] = None
    for s in db.query(Series).filter(Series.entry_kind == "artist").all():
        if musicbrainz_artist_id and s.musicbrainz_artist_id == musicbrainz_artist_id:
            series = s
            break
        if discogs_artist_id and s.discogs_artist_id == discogs_artist_id:
            series = s
            break
        if normalize_text(s.title) == artist_norm:
            series = s
            break

    created_series = False
    if series is None:
        base_slug = slugify(clean_artist)
        slug = base_slug
        counter = 2
        while db.query(Series).filter(Series.slug == slug).first() is not None:
            slug = f"{base_slug}-{counter}"
            counter += 1

        series = Series(
            title=clean_artist,
            sort_title=sort_title(clean_artist),
            slug=slug,
            description="Added via Artist Discography Browser",
            cover_url=cover_url,
            genres="[]",
            entry_kind="artist",
            edition_mode="any",
            series_type="album",
            musicbrainz_artist_id=musicbrainz_artist_id or None,
            discogs_artist_id=discogs_artist_id,
            discogs_query=clean_artist,
            monitored=True,
            auto_search=False,  # Don't auto-grab unrelated albums without asking
            quality_profile_id=1,
            root_folder=get_setting(db, "root_folder", "./music"),
            folder_template=get_setting(db, "artist_folder_template", "{Artist}/{Year} - {Title}"),
            plex_album_artist_mode="mixer_per_disc",
        )
        db.add(series)
        db.flush()
        created_series = True
    else:
        if not series.musicbrainz_artist_id and musicbrainz_artist_id:
            series.musicbrainz_artist_id = musicbrainz_artist_id
        if not series.discogs_artist_id and discogs_artist_id:
            series.discogs_artist_id = discogs_artist_id

    # 2) Find or create the specific Album Release (safely guarding UniqueConstraint!)
    existing_rels = db.query(Release).filter(Release.series_id == series.id).all()
    matched_rel: Optional[Release] = None
    for r in existing_rels:
        if (
            (musicbrainz_release_group_id and r.musicbrainz_release_group_id == musicbrainz_release_group_id)
            or (discogs_master_id and r.discogs_master_id == discogs_master_id)
            or (discogs_release_id and r.discogs_release_id == discogs_release_id)
            or _titles_refer_to_same_release(
                title_a=r.title or "",
                mixer_a=r.mixer or "",
                vol_a=r.volume_number or "",
                title_b=clean_album,
                mixer_b=clean_artist,
                vol_b=str(year or ""),
                series_title=series.title,
            )
        ):
            matched_rel = r
            break

    created_release = False
    if matched_rel is None:
        vol_str = str(year) if year else ""
        # Guard unique slot (series_id, title, volume_number, edition)
        title_to_use = clean_album
        slot_collision = any(
            r.title == title_to_use and r.volume_number == vol_str and (r.edition or "standard") == "standard"
            for r in existing_rels
        )
        if slot_collision and year:
            title_to_use = f"{clean_album} ({year})"

        matched_rel = Release(
            series_id=series.id,
            volume_number=vol_str,
            volume_sort_order=float(year) if year else 999999.0,
            edition="standard",
            title=title_to_use,
            mixer=clean_artist,
            disc_mixers_json="{}",
            release_date=str(year) if year else "",
            year=year,
            release_type=release_type or "Album",
            label=label or "",
            catalog_number="",
            cover_url=cover_url or "",
            disc_count=1,
            track_count=0,
            tracks_json="[]",
            musicbrainz_release_group_id=musicbrainz_release_group_id or None,
            discogs_master_id=discogs_master_id,
            discogs_release_id=discogs_release_id,
            monitored=True,
            status="wanted",
        )
        db.add(matched_rel)
        db.flush()
        created_release = True
        db.add(
            HistoryEvent(
                event_type="refreshed",
                series_id=series.id,
                release_id=matched_rel.id,
                title=f"Added album via Discography Browser: {clean_artist} — {matched_rel.title}",
                details=f"Year: {year or '?'} • Label: {label or 'Unknown'}",
            )
        )
    else:
        if not matched_rel.discogs_master_id and discogs_master_id:
            matched_rel.discogs_master_id = discogs_master_id
        if not matched_rel.discogs_release_id and discogs_release_id:
            matched_rel.discogs_release_id = discogs_release_id
        if not matched_rel.musicbrainz_release_group_id and musicbrainz_release_group_id:
            matched_rel.musicbrainz_release_group_id = musicbrainz_release_group_id
        if not matched_rel.cover_url and cover_url:
            matched_rel.cover_url = cover_url

    db.commit()
    db.refresh(series)
    db.refresh(matched_rel)
    return {
        "ok": True,
        "series_id": series.id,
        "release_id": matched_rel.id,
        "artist": series.title,
        "title": matched_rel.title,
        "status": matched_rel.status,
        "created_series": created_series,
        "created_release": created_release,
    }
