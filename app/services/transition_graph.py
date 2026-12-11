"""DJ Transition Graph: learns real DJ track-to-track transitions from local Mix-Series, .cue sheets, pasted tracklists, and optional Last.fm."""

import json
import logging
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Optional

import httpx
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.models import DjTransitionEdge, LooseTrackCache, Release, Series
from app.services.cue_parser import parse_cue_file
from app.services.importer import AUDIO_EXTENSIONS
from app.utils import get_setting, normalize_text

logger = logging.getLogger(__name__)

# Edition suffixes to strip when matching tracks across Mix-CDs, .cue sheets, pasted tracklists, and Loose Tracks
# (keeps remixer names intact, e.g. "(Tiesto Remix)" stays distinct from original!)
_GENERIC_MIX_SUFFIX_RE = re.compile(
    r"[\(\[\{]\s*(?:original|extended|club|radio|album|intro|outro|full|short|single|official|master|continuous|dj|bonus|edit|vocal|instrumental|dub|mixed|unmixed|re-?master(?:ed)?)"
    r"(?:\s+(?:mix|version|edit|cut|radio\s+edit|club\s+mix|extended\s+mix))*\s*[\)\]\}]",
    re.IGNORECASE,
)
_LABEL_BRACKET_RE = re.compile(r"\s*\[[^\]]{2,60}\]\s*$")
_LEADING_TIMESTAMP_RE = re.compile(r"^\s*[\[\(]?\d{1,2}:\d{2}(?::\d{2})?[\]\)]?\s*[\-\.\)\|]*\s*")
_LEADING_TRACKNUM_RE = re.compile(r"^\s*(?:cd\s*\d+\s*[\-\.]?\s*)?\d{1,3}\s*[\.\)\-]\s+", re.IGNORECASE)
_DISC_HEADER_RE = re.compile(r"^\s*(?:cd|disc|disk|part|set)\s*\d+\b", re.IGNORECASE)
_AUDIO_FILENAME_SPLIT_RE = re.compile(r"^(?:\d{1,3}\s*[\.\-\)]\s*)+")

# In-memory cache for optional Last.fm track.getSimilar responses: key -> list[(norm_key, score)]
_LASTFM_CACHE: dict[str, list[tuple[str, float]]] = {}


def normalize_track_key(artist: str, title: str) -> str:
    """Build a canonical matching key 'artist|title' ignoring generic (Extended/Original/Club Mix) wrappers."""
    a = (artist or "").strip()
    t = (title or "").strip()
    if not a and " - " in t:
        parts = t.split(" - ", 1)
        a, t = parts[0].strip(), parts[1].strip()
    # Strip feat./ft. variations from artist for wider cross-release matching
    a_clean = re.sub(r"\b(?:feat\.?|ft\.?|featuring|pres\.?|presents)\b.*$", "", a, flags=re.IGNORECASE).strip()
    if not a_clean:
        a_clean = a
    # Strip generic edition suffixes & trailing [Label] tags from title
    t_clean = _LABEL_BRACKET_RE.sub("", t).strip()
    t_clean = _GENERIC_MIX_SUFFIX_RE.sub(" ", t_clean)
    t_clean = re.sub(r"\s+", " ", t_clean).strip()
    na = normalize_text(a_clean)
    nt = normalize_text(t_clean)
    if not nt:
        return ""
    if na in ("", "unknown", "unknown artist", "various", "various artists", "va", "id"):
        return f"|{nt}"
    if nt == "id":
        return ""
    return f"{na}|{nt}"


def _title_only_key(key: str) -> str:
    """Extract '|title' fallback key for fuzzy matching when artist formatting varies."""
    if "|" in key:
        return "|" + key.split("|", 1)[1]
    return f"|{key}"


def _parse_artist_title_from_filename(stem: str) -> tuple[str, str]:
    cleaned = _AUDIO_FILENAME_SPLIT_RE.sub("", (stem or "").strip())
    for sep in (" - ", " – ", " — "):
        if sep in cleaned:
            a, t = cleaned.split(sep, 1)
            return a.strip(), t.strip()
    return "", cleaned


def parse_pasted_tracklist(raw_text: str) -> list[list[tuple[str, str, str]]]:
    """
    Parse a pasted DJ tracklist (1001Tracklists, YouTube timestamps, SoundCloud, numbered lists)
    into disc/section lists of (norm_key, artist, title).
    """
    discs: list[list[tuple[str, str, str]]] = [[]]
    for raw_line in (raw_text or "").splitlines():
        line = raw_line.strip()
        if not line or len(line) < 5:
            continue
        if line.startswith(("http://", "https://", "#", "//")):
            continue
        # Start a new disc block on headers like "CD2", "Disc 2:", "Part 2"
        if _DISC_HEADER_RE.match(line) and " - " not in line and " – " not in line:
            if discs[-1]:
                discs.append([])
            continue

        # Strip timestamps & track numbers (may appear in either order: "01. [04:12] Artist - Title")
        for _ in range(2):
            line = _LEADING_TIMESTAMP_RE.sub("", line).strip()
            line = _LEADING_TRACKNUM_RE.sub("", line).strip()
        line = _LABEL_BRACKET_RE.sub("", line).strip()

        artist = ""
        title = ""
        for sep in (" - ", " – ", " — "):
            if sep in line:
                artist, title = line.split(sep, 1)
                break
        if not title:
            continue
        artist = artist.strip()
        title = title.strip()
        if artist.upper() == "ID" and title.upper() == "ID":
            continue
        key = normalize_track_key(artist, title)
        if not key or key.endswith("|id"):
            continue
        discs[-1].append((key, artist, title))

    return [d for d in discs if len(d) >= 2]


def _accumulate_sequence(
    edge_map: dict[tuple[str, str], dict[str, Any]],
    tracks: list[tuple[str, str, str]],
    source_label: str,
    direct_weight: float = 3.0,
    cooccur_weight: float = 0.75,
    window: int = 3,
) -> int:
    """Add weighted directed edges A->B (direct) and nearby co-occurrence edges within `window` slots."""
    added_pairs = 0
    n = len(tracks)
    for i in range(n):
        k_a, art_a, tit_a = tracks[i]
        disp_a = f"{art_a} - {tit_a}" if art_a else tit_a
        for step in range(1, min(window + 1, n - i)):
            k_b, art_b, tit_b = tracks[i + step]
            if not k_a or not k_b or k_a == k_b:
                continue
            disp_b = f"{art_b} - {tit_b}" if art_b else tit_b
            is_direct = step == 1
            w_inc = direct_weight if is_direct else (cooccur_weight / step)

            # Directed A -> B edge
            pair = (k_a, k_b)
            entry = edge_map.get(pair)
            if entry is None:
                entry = {
                    "from_display": disp_a[:500],
                    "to_display": disp_b[:500],
                    "weight": 0.0,
                    "direct_count": 0,
                    "cooccur_count": 0,
                    "sources": [],
                }
                edge_map[pair] = entry
                added_pairs += 1
            entry["weight"] += w_inc
            if is_direct:
                entry["direct_count"] += 1
            else:
                entry["cooccur_count"] += 1
            if source_label and source_label not in entry["sources"] and len(entry["sources"]) < 8:
                entry["sources"].append(source_label[:120])

            # Mild reverse affinity for co-occurring tracks on the same Mix-CD so transitions work both ways
            if is_direct or step == 2:
                rev_pair = (k_b, k_a)
                rev = edge_map.get(rev_pair)
                if rev is None:
                    rev = {
                        "from_display": disp_b[:500],
                        "to_display": disp_a[:500],
                        "weight": 0.0,
                        "direct_count": 0,
                        "cooccur_count": 0,
                        "sources": [],
                    }
                    edge_map[rev_pair] = rev
                rev["weight"] += cooccur_weight * 0.65
                rev["cooccur_count"] += 1
                if source_label and source_label not in rev["sources"] and len(rev["sources"]) < 8:
                    rev["sources"].append(source_label[:120])
    return added_pairs


def rebuild_library_transition_graph(db: Session) -> dict[str, Any]:
    """
    Index all Mix Series (Mixed/Unmixed), Compilations, and local .cue sheets into the DJ Transition Graph.
    Preserves all manually pasted DJ sets (source_kind='pasted').
    """
    releases = (
        db.query(Release)
        .join(Series)
        .filter(Series.entry_kind.in_(["series", "compilation"]))
        .all()
    )

    edge_map: dict[tuple[str, str], dict[str, Any]] = {}
    sets_indexed = 0
    tracks_seen: set[str] = set()

    for rel in releases:
        series_name = rel.series.title if rel.series else ""
        label_base = rel.title or series_name or f"Release #{rel.id}"
        parsed_any = False

        # 1) Official tracklist stored in tracks_json (grouped per disc!)
        if rel.tracks_json and rel.tracks_json != "[]":
            try:
                raw_tracks = json.loads(rel.tracks_json)
            except Exception:
                raw_tracks = []
            if isinstance(raw_tracks, list) and len(raw_tracks) >= 2:
                by_disc: dict[str, list[tuple[str, str, str]]] = defaultdict(list)
                for tr in raw_tracks:
                    if not isinstance(tr, dict):
                        continue
                    art = (tr.get("artist") or "").strip()
                    tit = (tr.get("title") or "").strip()
                    key = normalize_track_key(art, tit)
                    if not key:
                        continue
                    disc_id = str(tr.get("disc") or tr.get("disc_number") or "1")
                    by_disc[disc_id].append((key, art, tit))
                    tracks_seen.add(key)
                for disc_id, seq in by_disc.items():
                    if len(seq) >= 2:
                        src_lbl = f"{label_base} (CD{disc_id})" if len(by_disc) > 1 else label_base
                        # Continuous DJ-mixes get slightly higher direct transition weight than unmixed compilations
                        dw = 3.5 if (rel.edition == "mixed" or (rel.release_type or "").lower() == "dj-mix") else 2.5
                        _accumulate_sequence(edge_map, seq, src_lbl, direct_weight=dw, cooccur_weight=0.75)
                        sets_indexed += 1
                        parsed_any = True

        # 2) Local .cue sheets inside the imported album folder (exact continuous DJ-mix track order!)
        if not parsed_any and rel.local_path:
            folder = Path(rel.local_path)
            if folder.exists() and folder.is_dir():
                cue_files = sorted(folder.rglob("*.cue"))
                for cue_f in cue_files:
                    try:
                        cue_data = parse_cue_file(cue_f)
                        seq = []
                        for ch in cue_data.get("tracks", []):
                            art = (ch.get("artist") or "").strip()
                            tit = (ch.get("title") or "").strip()
                            key = normalize_track_key(art, tit)
                            if key:
                                seq.append((key, art, tit))
                                tracks_seen.add(key)
                        if len(seq) >= 2:
                            src_lbl = f"{label_base} ({cue_f.stem})" if len(cue_files) > 1 else label_base
                            _accumulate_sequence(edge_map, seq, src_lbl, direct_weight=3.8, cooccur_weight=0.8)
                            sets_indexed += 1
                            parsed_any = True
                    except Exception:
                        continue

                # 3) Fallback: numbered multi-track local files inside the mix folder (fast filename parse)
                if not parsed_any:
                    try:
                        subdirs = [d for d in sorted(folder.iterdir()) if d.is_dir()]
                        buckets = subdirs if subdirs else [folder]
                        for b_idx, bucket in enumerate(buckets, start=1):
                            files = sorted(
                                f for f in bucket.iterdir()
                                if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS
                            )
                            if len(files) < 3:
                                continue
                            seq = []
                            for f in files:
                                art, tit = _parse_artist_title_from_filename(f.stem)
                                key = normalize_track_key(art, tit)
                                if key:
                                    seq.append((key, art, tit))
                                    tracks_seen.add(key)
                            if len(seq) >= 3:
                                src_lbl = f"{label_base} (CD{b_idx})" if len(buckets) > 1 else label_base
                                _accumulate_sequence(edge_map, seq, src_lbl, direct_weight=2.8, cooccur_weight=0.65)
                                sets_indexed += 1
                    except Exception:
                        pass

    # Replace only library-derived edges; keep all manually pasted DJ sets intact!
    db.query(DjTransitionEdge).filter(DjTransitionEdge.source_kind == "library").delete(synchronize_session=False)

    new_rows = [
        DjTransitionEdge(
            from_key=k_from,
            to_key=k_to,
            from_display=info["from_display"],
            to_display=info["to_display"],
            source_kind="library",
            weight=round(info["weight"], 2),
            direct_count=info["direct_count"],
            cooccur_count=info["cooccur_count"],
            sources_json=json.dumps(info["sources"]),
        )
        for (k_from, k_to), info in edge_map.items()
    ]
    if new_rows:
        db.bulk_save_objects(new_rows)
    db.commit()

    pasted_count = db.query(func.count(DjTransitionEdge.id)).filter(DjTransitionEdge.source_kind == "pasted").scalar() or 0
    logger.info(
        "DJ Transition Graph rebuilt: %d library edges from %d mix discs (%d unique tracks, %d pasted edges kept).",
        len(new_rows),
        sets_indexed,
        len(tracks_seen),
        pasted_count,
    )
    return {
        "ok": True,
        "sets_indexed": sets_indexed,
        "unique_tracks": len(tracks_seen),
        "library_edges": len(new_rows),
        "pasted_edges": pasted_count,
        "total_edges": len(new_rows) + pasted_count,
    }


def ingest_pasted_tracklist(db: Session, set_name: str, raw_text: str) -> dict[str, Any]:
    """Learn weighted DJ transitions from a pasted tracklist (1001Tracklists, YouTube, SoundCloud, etc.)."""
    discs = parse_pasted_tracklist(raw_text)
    if not discs:
        raise ValueError("Could not parse at least 2 'Artist - Title' lines from the pasted tracklist.")

    clean_set_name = (set_name or "Custom DJ Set").strip()[:100]
    edge_map: dict[tuple[str, str], dict[str, Any]] = {}
    parsed_tracks: list[tuple[str, str, str]] = []
    for d_idx, seq in enumerate(discs, start=1):
        lbl = f"{clean_set_name} (CD{d_idx})" if len(discs) > 1 else clean_set_name
        _accumulate_sequence(edge_map, seq, lbl, direct_weight=4.2, cooccur_weight=0.9)
        parsed_tracks.extend(seq)

    # Upsert into source_kind='pasted'
    created = 0
    updated = 0
    for (k_from, k_to), info in edge_map.items():
        existing = (
            db.query(DjTransitionEdge)
            .filter(
                DjTransitionEdge.from_key == k_from,
                DjTransitionEdge.to_key == k_to,
                DjTransitionEdge.source_kind == "pasted",
            )
            .first()
        )
        if existing is None:
            db.add(
                DjTransitionEdge(
                    from_key=k_from,
                    to_key=k_to,
                    from_display=info["from_display"],
                    to_display=info["to_display"],
                    source_kind="pasted",
                    weight=round(info["weight"], 2),
                    direct_count=info["direct_count"],
                    cooccur_count=info["cooccur_count"],
                    sources_json=json.dumps(info["sources"]),
                )
            )
            created += 1
        else:
            existing.weight = round((existing.weight or 0.0) + info["weight"], 2)
            existing.direct_count = (existing.direct_count or 0) + info["direct_count"]
            existing.cooccur_count = (existing.cooccur_count or 0) + info["cooccur_count"]
            try:
                old_srcs = json.loads(existing.sources_json or "[]")
            except Exception:
                old_srcs = []
            for s in info["sources"]:
                if s not in old_srcs and len(old_srcs) < 10:
                    old_srcs.append(s)
            existing.sources_json = json.dumps(old_srcs)
            updated += 1
    db.commit()

    # Check how many pasted tracks are already owned in Loose Tracks so user gets instant feedback!
    owned_keys = set()
    for lt in db.query(LooseTrackCache.artist, LooseTrackCache.title).all():
        k = normalize_track_key(lt[0] or "", lt[1] or "")
        if k:
            owned_keys.add(k)
    matched_in_library = sum(1 for k, _, _ in parsed_tracks if k in owned_keys)

    return {
        "ok": True,
        "set_name": clean_set_name,
        "tracks_parsed": len(parsed_tracks),
        "matched_in_library": matched_in_library,
        "edges_created": created,
        "edges_updated": updated,
    }


def get_transition_graph_stats(db: Session) -> dict[str, Any]:
    """Return summary stats + top DJ transition pairs for the Audio Engine UI."""
    lib_edges = db.query(func.count(DjTransitionEdge.id)).filter(DjTransitionEdge.source_kind == "library").scalar() or 0
    pasted_edges = db.query(func.count(DjTransitionEdge.id)).filter(DjTransitionEdge.source_kind == "pasted").scalar() or 0
    direct_edges = db.query(func.count(DjTransitionEdge.id)).filter(DjTransitionEdge.direct_count > 0).scalar() or 0

    top_rows = (
        db.query(DjTransitionEdge)
        .filter(DjTransitionEdge.direct_count > 0)
        .order_by(DjTransitionEdge.weight.desc(), DjTransitionEdge.direct_count.desc())
        .limit(8)
        .all()
    )
    top_pairs = []
    for r in top_rows:
        try:
            srcs = json.loads(r.sources_json or "[]")
        except Exception:
            srcs = []
        top_pairs.append({
            "from": r.from_display,
            "to": r.to_display,
            "direct_count": r.direct_count,
            "weight": r.weight,
            "sources": srcs[:3],
            "source_kind": r.source_kind,
        })

    lastfm_configured = bool(get_setting(db, "lastfm_api_key", "").strip())
    return {
        "total_edges": lib_edges + pasted_edges,
        "library_edges": lib_edges,
        "pasted_edges": pasted_edges,
        "direct_transitions": direct_edges,
        "lastfm_configured": lastfm_configured,
        "top_pairs": top_pairs,
    }


def _fetch_lastfm_similar_sync(api_key: str, artist: str, title: str) -> list[tuple[str, float]]:
    """Optional Last.fm track.getSimilar lookup with tight 2.5s timeout and in-memory caching."""
    if not api_key or not artist or not title:
        return []
    cache_key = normalize_track_key(artist, title)
    if not cache_key:
        return []
    if cache_key in _LASTFM_CACHE:
        return _LASTFM_CACHE[cache_key]

    results: list[tuple[str, float]] = []
    try:
        resp = httpx.get(
            "https://ws.audioscrobbler.com/2.0/",
            params={
                "method": "track.getSimilar",
                "artist": artist,
                "track": title,
                "api_key": api_key,
                "format": "json",
                "limit": 40,
            },
            timeout=2.5,
        )
        if resp.status_code == 200:
            data = resp.json()
            tracks = data.get("similartracks", {}).get("track", [])
            if isinstance(tracks, list):
                for item in tracks:
                    t_name = (item.get("name") or "").strip()
                    a_obj = item.get("artist")
                    a_name = (a_obj.get("name") if isinstance(a_obj, dict) else str(a_obj or "")).strip()
                    try:
                        match_val = float(item.get("match") or 0.0)
                    except (TypeError, ValueError):
                        match_val = 0.0
                    nk = normalize_track_key(a_name, t_name)
                    if nk:
                        results.append((nk, match_val))
    except Exception:
        pass

    if len(_LASTFM_CACHE) > 500:
        _LASTFM_CACHE.clear()
    _LASTFM_CACHE[cache_key] = results
    return results


def lookup_transition_bonuses(
    db: Session,
    current_artist: str,
    current_title: str,
) -> dict[str, tuple[float, str]]:
    """
    Look up all learned DJ transitions & optional Last.fm similar tracks leaving the currently playing track.
    Returns { normalized_to_key: (bonus_points, short_reason_badge) }.
    """
    cur_key = normalize_track_key(current_artist, current_title)
    if not cur_key:
        return {}

    bonuses: dict[str, tuple[float, str]] = {}

    # 1) Local DJ Transition Graph (Mix-Series + .cue sheets + pasted DJ sets)
    rows = db.query(DjTransitionEdge).filter(DjTransitionEdge.from_key == cur_key).all()
    if not rows and "|" in cur_key:
        # Fallback: match title-only key if artist tag was missing
        t_only = _title_only_key(cur_key)
        if len(t_only) > 4:
            rows = db.query(DjTransitionEdge).filter(DjTransitionEdge.from_key == t_only).all()

    agg: dict[str, dict[str, Any]] = {}
    for r in rows:
        ent = agg.get(r.to_key)
        try:
            srcs = json.loads(r.sources_json or "[]")
        except Exception:
            srcs = []
        if ent is None:
            ent = {"weight": 0.0, "direct": 0, "cooccur": 0, "sources": []}
            agg[r.to_key] = ent
        ent["weight"] += float(r.weight or 0.0)
        ent["direct"] += int(r.direct_count or 0)
        ent["cooccur"] += int(r.cooccur_count or 0)
        for s in srcs:
            if s not in ent["sources"] and len(ent["sources"]) < 3:
                ent["sources"].append(s)

    for to_key, info in agg.items():
        if info["direct"] > 0:
            # Strong boost for proven back-to-back DJ transitions, scaling with how many DJs mixed them!
            pts = min(48.0, 22.0 + info["direct"] * 7.5 + info["cooccur"] * 1.5)
            src_hint = f" ({info['sources'][0]})" if info["sources"] else ""
            lbl = (
                f"🔥 Mixed by {info['direct']} DJs{src_hint}"
                if info["direct"] > 1
                else f"🔥 DJ Transition{src_hint}"
            )
            bonuses[to_key] = (pts, lbl)
        elif info["cooccur"] > 0:
            pts = min(20.0, 8.0 + info["cooccur"] * 3.0)
            src_hint = f" ({info['sources'][0]})" if info["sources"] else ""
            bonuses[to_key] = (pts, f"💿 Same Mix CD{src_hint}")

    # 2) Optional Last.fm API track.getSimilar bonus (cached, zero overhead if no API key set)
    lfm_key = get_setting(db, "lastfm_api_key", "").strip()
    if lfm_key:
        for sim_key, sim_val in _fetch_lastfm_similar_sync(lfm_key, current_artist, current_title):
            lfm_pts = round(8.0 + min(1.0, max(0.0, sim_val)) * 10.0, 1)
            if sim_key in bonuses:
                old_pts, old_lbl = bonuses[sim_key]
                bonuses[sim_key] = (min(56.0, old_pts + lfm_pts * 0.5), old_lbl)
            else:
                bonuses[sim_key] = (lfm_pts, "🎵 Last.fm Match")

    return bonuses
