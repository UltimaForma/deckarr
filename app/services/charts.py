"""Electronic Charts & Discover: genre-focused electronic charts with live local ownership matching."""

from __future__ import annotations

import logging
import time
from typing import Any

import httpx
from sqlalchemy.orm import Session

from app.services.dj_sets import build_local_ownership_index, match_track_ownership
from app.services.transition_graph import normalize_track_key
from app.utils import get_setting

logger = logging.getLogger(__name__)

# In-memory cache: genre_id -> (fetched_ts, raw_items)
_CHARTS_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_CACHE_TTL_SEC = 3600.0

ELECTRONIC_GENRES: list[dict[str, Any]] = [
    {
        "id": "trance",
        "name": "Trance",
        "icon": "✨",
        "subtitle": "Uplifting, Vocal & Pure Trance",
        "lastfm_tag": "trance",
        "discogs_style": "Trance",
        "deezer_queries": [
            "armin van buuren trance",
            "aly fila trance",
            "above beyond trance",
            "ferry corsten trance",
            "pure trance",
        ],
        "itunes_terms": ["uplifting trance", "state of trance", "anjunabeats"],
    },
    {
        "id": "progressive_house",
        "name": "Progressive House",
        "icon": "🌊",
        "subtitle": "Melodic & Club Progressive House",
        "lastfm_tag": "progressive house",
        "discogs_style": "Progressive House",
        "deezer_queries": [
            "progressive house",
            "eric prydz",
            "sasha john digweed",
            "hernan cattaneo progressive",
            "guy j progressive",
        ],
        "itunes_terms": ["progressive house", "bedrock progressive", "sudbeat"],
    },
    {
        "id": "melodic_techno",
        "name": "Melodic Techno",
        "icon": "🌌",
        "subtitle": "Afterlife, Melodic & Peak-Time",
        "lastfm_tag": "melodic techno",
        "discogs_style": "Techno",
        "deezer_queries": [
            "melodic techno",
            "tale of us afterlife",
            "anyma melodic techno",
            "artbat",
            "stephan bodzin",
        ],
        "itunes_terms": ["melodic techno", "afterlife techno", "drumcode"],
    },
    {
        "id": "deep_house",
        "name": "Deep House",
        "icon": "🌅",
        "subtitle": "Anjunadeep, Organic & Deep Club",
        "lastfm_tag": "deep house",
        "discogs_style": "Deep House",
        "deezer_queries": [
            "anjunadeep",
            "ben bohmer",
            "tinlicker deep house",
            "marsh anjunadeep",
            "lane 8",
        ],
        "itunes_terms": ["anjunadeep", "deep house", "organic house"],
    },
    {
        "id": "techno",
        "name": "Techno",
        "icon": "⚡",
        "subtitle": "Driving, Peak-Time & Hardgroove",
        "lastfm_tag": "techno",
        "discogs_style": "Techno",
        "deezer_queries": [
            "charlotte de witte",
            "amelie lens",
            "adam beyer drumcode",
            "reinier zonneveld",
            "peak time techno",
        ],
        "itunes_terms": ["drumcode techno", "hardgroove techno", "peak time techno"],
    },
    {
        "id": "psytrance",
        "name": "Psytrance",
        "icon": "🔮",
        "subtitle": "Progressive & Full-On Psytrance",
        "lastfm_tag": "psytrance",
        "discogs_style": "Psy-Trance",
        "deezer_queries": [
            "astrix psytrance",
            "vini vici",
            "infected mushroom",
            "ace ventura psytrance",
            "liquid soul psytrance",
        ],
        "itunes_terms": ["psytrance", "progressive psytrance"],
    },
]

_GENRE_MAP = {g["id"]: g for g in ELECTRONIC_GENRES}


async def _fetch_lastfm_tag_chart(client: httpx.AsyncClient, api_key: str, tag: str) -> list[dict[str, Any]]:
    if not api_key:
        return []
    out: list[dict[str, Any]] = []
    try:
        resp = await client.get(
            "https://ws.audioscrobbler.com/2.0/",
            params={
                "method": "tag.getTopTracks",
                "tag": tag,
                "api_key": api_key,
                "format": "json",
                "limit": 35,
            },
            timeout=6.0,
        )
        if resp.status_code != 200:
            return []
        tracks = resp.json().get("tracks", {}).get("track", [])
        if not isinstance(tracks, list):
            return []
        for item in tracks:
            title = (item.get("name") or "").strip()
            a_obj = item.get("artist")
            artist = (a_obj.get("name") if isinstance(a_obj, dict) else str(a_obj or "")).strip()
            if not artist or not title:
                continue
            out.append({
                "artist": artist,
                "title": title,
                "album": "",
                "year": None,
                "cover_url": "",
                "preview_url": "",
                "source": "Last.fm Chart",
            })
    except Exception as exc:
        logger.debug("Last.fm tag chart failed (%s): %s", tag, exc)
    return out


async def _fetch_deezer_genre_tracks(client: httpx.AsyncClient, queries: list[str]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for q in queries[:5]:
        try:
            resp = await client.get(
                "https://api.deezer.com/search",
                params={"q": q, "limit": 12, "order": "RANKING"},
                timeout=6.0,
            )
            if resp.status_code != 200:
                continue
            data = resp.json().get("data", [])
            if not isinstance(data, list):
                continue
            for item in data:
                title = (item.get("title") or "").strip()
                artist = (item.get("artist", {}).get("name") or "").strip()
                if not artist or not title:
                    continue
                album_obj = item.get("album") or {}
                out.append({
                    "artist": artist,
                    "title": title,
                    "album": (album_obj.get("title") or "").strip(),
                    "year": None,
                    "cover_url": (album_obj.get("cover_medium") or album_obj.get("cover") or "").strip(),
                    "preview_url": (item.get("preview") or "").strip(),
                    "source": "Deezer",
                })
        except Exception as exc:
            logger.debug("Deezer chart query '%s' failed: %s", q, exc)
    return out


async def _fetch_itunes_genre_tracks(client: httpx.AsyncClient, terms: list[str]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for term in terms[:3]:
        try:
            resp = await client.get(
                "https://itunes.apple.com/search",
                params={
                    "term": term,
                    "media": "music",
                    "entity": "song",
                    "limit": 15,
                },
                timeout=6.0,
            )
            if resp.status_code != 200:
                continue
            results = resp.json().get("results", [])
            if not isinstance(results, list):
                continue
            for item in results:
                artist = (item.get("artistName") or "").strip()
                title = (item.get("trackName") or "").strip()
                if not artist or not title:
                    continue
                rel_date = str(item.get("releaseDate") or "")
                year = int(rel_date[:4]) if len(rel_date) >= 4 and rel_date[:4].isdigit() else None
                cover = (item.get("artworkUrl100") or "").replace("100x100", "250x250")
                out.append({
                    "artist": artist,
                    "title": title,
                    "album": (item.get("collectionName") or "").strip(),
                    "year": year,
                    "cover_url": cover,
                    "preview_url": (item.get("previewUrl") or "").strip(),
                    "source": "Apple Music",
                })
        except Exception as exc:
            logger.debug("iTunes chart term '%s' failed: %s", term, exc)
    return out


async def _fetch_discogs_recent_electronic(
    client: httpx.AsyncClient, token: str, style: str
) -> list[dict[str, Any]]:
    if not token or not style:
        return []
    out: list[dict[str, Any]] = []
    try:
        resp = await client.get(
            "https://api.discogs.com/database/search",
            params={
                "type": "release",
                "genre": "Electronic",
                "style": style,
                "sort": "want",
                "sort_order": "desc",
                "per_page": 20,
            },
            headers={
                "Authorization": f"Discogs token={token}",
                "User-Agent": "Deckarr/2.18 (+https://github.com/ultimaforma/deckarr)",
            },
            timeout=6.5,
        )
        if resp.status_code != 200:
            return []
        for item in resp.json().get("results", []):
            raw_title = (item.get("title") or "").strip()
            if " - " not in raw_title:
                continue
            artist, title = raw_title.split(" - ", 1)
            artist = artist.strip()
            title = title.strip()
            if not artist or not title or artist.lower() in ("various", "various artists"):
                continue
            yr = item.get("year")
            year = int(yr) if str(yr or "").isdigit() else None
            out.append({
                "artist": artist,
                "title": title,
                "album": ", ".join((item.get("label") or [])[:1]),
                "year": year,
                "cover_url": (item.get("thumb") or item.get("cover_image") or "").strip(),
                "preview_url": "",
                "source": "Discogs Wanted",
            })
    except Exception as exc:
        logger.debug("Discogs style chart failed (%s): %s", style, exc)
    return out


async def get_electronic_chart(
    db: Session,
    genre_id: str = "trance",
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Return deduplicated top electronic tracks for `genre_id` with live local ownership badges."""
    genre = _GENRE_MAP.get((genre_id or "trance").strip().lower(), ELECTRONIC_GENRES[0])
    gid = genre["id"]

    cached = _CHARTS_CACHE.get(gid)
    now = time.time()
    raw_items: list[dict[str, Any]] = []

    if not force_refresh and cached and (now - cached[0]) < _CACHE_TTL_SEC:
        raw_items = cached[1]
    else:
        lastfm_key = get_setting(db, "lastfm_api_key", "").strip()
        discogs_token = get_setting(db, "discogs_token", "").strip()

        async with httpx.AsyncClient(follow_redirects=True) as client:
            lfm = await _fetch_lastfm_tag_chart(client, lastfm_key, genre["lastfm_tag"])
            dz = await _fetch_deezer_genre_tracks(client, genre["deezer_queries"])
            it = await _fetch_itunes_genre_tracks(client, genre["itunes_terms"])
            dg = await _fetch_discogs_recent_electronic(client, discogs_token, genre["discogs_style"])

        # Interleave sources for rich, varied electronic discovery and deduplicate by normalized artist|title
        merged: list[dict[str, Any]] = []
        buckets = [b for b in (lfm, dz, dg, it) if b]
        max_len = max((len(b) for b in buckets), default=0)
        seen_keys: set[str] = set()
        for i in range(max_len):
            for b in buckets:
                if i >= len(b):
                    continue
                item = b[i]
                k = normalize_track_key(item["artist"], item["title"])
                if not k or k in seen_keys:
                    continue
                seen_keys.add(k)
                merged.append(item)
                if len(merged) >= 48:
                    break
            if len(merged) >= 48:
                break

        raw_items = merged
        if raw_items:
            _CHARTS_CACHE[gid] = (now, raw_items)

    # Always compute fresh local ownership against current Loose Tracks & Albums
    own_idx = build_local_ownership_index(db)
    enriched: list[dict[str, Any]] = []
    owned_count = 0
    missing_count = 0

    for rank, item in enumerate(raw_items, start=1):
        m = match_track_ownership(own_idx, item["artist"], item["title"])
        ow = m["ownership"]
        if ow in ("loose", "album"):
            owned_count += 1
        else:
            missing_count += 1
        enriched.append({
            "rank": rank,
            "artist": item["artist"],
            "title": item["title"],
            "album": item.get("album") or "",
            "year": item.get("year"),
            "cover_url": item.get("cover_url") or "",
            "preview_url": item.get("preview_url") or "",
            "source": item.get("source") or "Chart",
            "ownership": ow,
            "local_track": m["local_track"],
            "album_match": m["album_match"],
        })

    return {
        "genre": {
            "id": genre["id"],
            "name": genre["name"],
            "icon": genre["icon"],
            "subtitle": genre["subtitle"],
        },
        "genres": [
            {"id": g["id"], "name": g["name"], "icon": g["icon"], "subtitle": g["subtitle"]}
            for g in ELECTRONIC_GENRES
        ],
        "total": len(enriched),
        "owned_count": owned_count,
        "missing_count": missing_count,
        "tracks": enriched,
    }
