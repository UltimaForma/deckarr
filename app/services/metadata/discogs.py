"""Discogs API v2 client for electronic compilations, DJ-mix series, artists, and per-disc DJ credits."""

import asyncio
import logging
import re
import time
from typing import Any, Optional

import httpx

from app.config import config
from app.utils import extract_year, normalize_text, parse_volume_number, title_belongs_to_series

logger = logging.getLogger(__name__)

DISCOGS_BASE_URL = "https://api.discogs.com"

ELECTRONIC_COMP_FORMATS = {"compilation", "mixed", "mixtape", "partially mixed", "dj mix"}
SINGLE_FORMATS = {"single", "7\"", "12\"", "maxi-single", "promo"}


class DiscogsClient:
    """Async Discogs client for compilation/mix series, electronic artists, and per-disc DJ extraction."""

    def __init__(self, token: Optional[str] = None, user_agent: Optional[str] = None):
        self.token = (token if token is not None else config.discogs_token).strip()
        self.user_agent = user_agent or config.musicbrainz_user_agent
        self._lock = asyncio.Lock()
        self._last_request_ts: float = 0.0

    async def _get(self, path: str, params: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        query = dict(params or {})
        headers = {
            "User-Agent": self.user_agent,
            "Accept": "application/json",
        }
        if self.token:
            headers["Authorization"] = f"Discogs token={self.token}"

        min_interval = 1.05 if self.token else 2.2
        async with self._lock:
            elapsed = time.monotonic() - self._last_request_ts
            if elapsed < min_interval:
                await asyncio.sleep(min_interval - elapsed)
            async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
                resp = await client.get(f"{DISCOGS_BASE_URL}/{path.lstrip('/')}", params=query, headers=headers)
                self._last_request_ts = time.monotonic()
                resp.raise_for_status()
                return resp.json()

    async def search_series(self, query: str, limit: int = 12, entry_kind: str = "series") -> list[dict[str, Any]]:
        """Search Discogs for compilation / mixed releases matching `query` and cluster into series."""
        q = query.strip()
        if not q:
            return []

        params = {
            "q": q,
            "type": "master",
            "format": "Compilation",
            "per_page": 30,
        }
        data = await self._get("database/search", params)
        raw_results = data.get("results", [])

        if len(raw_results) < 3:
            mixed_data = await self._get(
                "database/search",
                {"q": q, "type": "master", "format": "Mixed", "per_page": 25},
            )
            seen_ids = {r.get("id") for r in raw_results}
            for item in mixed_data.get("results", []):
                if item.get("id") not in seen_ids:
                    raw_results.append(item)

        if not raw_results:
            return []

        clusters: dict[str, dict[str, Any]] = {}
        for item in raw_results:
            raw_title = item.get("title", "")
            _artist_part, album_part = _split_discogs_title(raw_title)
            base_name = _infer_series_base_name(album_part, q)
            key = normalize_text(base_name)
            if not key:
                continue

            entry = clusters.get(key)
            styles = list(item.get("style") or []) + list(item.get("genre") or [])
            cover = item.get("cover_image") or item.get("thumb") or ""
            if cover.endswith("spacer.gif"):
                cover = ""

            if entry is None:
                clusters[key] = {
                    "source": "discogs",
                    "entry_kind": entry_kind,
                    "title": base_name,
                    "description": f"Discogs Compilation / Mix Series ({', '.join(styles[:3]) or 'Electronic'})",
                    "cover_url": cover,
                    "genres": list(dict.fromkeys(styles))[:6],
                    "musicbrainz_series_id": None,
                    "musicbrainz_artist_id": None,
                    "discogs_query": base_name,
                    "series_type": "dj_mix" if any("mixed" in f.lower() for f in item.get("format", [])) else "compilation",
                    "estimated_releases": 1,
                    "sample_titles": [album_part or raw_title],
                }
            else:
                entry["estimated_releases"] += 1
                if not entry["cover_url"] and cover:
                    entry["cover_url"] = cover
                if len(entry["sample_titles"]) < 4:
                    entry["sample_titles"].append(album_part or raw_title)
                for s in styles:
                    if s not in entry["genres"] and len(entry["genres"]) < 6:
                        entry["genres"].append(s)

        ranked = sorted(
            clusters.values(),
            key=lambda c: (
                normalize_text(q) in normalize_text(c["title"]),
                c["estimated_releases"],
            ),
            reverse=True,
        )
        return ranked[:limit]

    async def search_artists(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        """Search Discogs Artists for studio albums."""
        q = query.strip()
        if not q:
            return []
        data = await self._get("database/search", {"q": q, "type": "artist", "per_page": limit})
        results = []
        for item in data.get("results", []):
            cover = item.get("cover_image") or item.get("thumb") or ""
            if cover.endswith("spacer.gif"):
                cover = ""
            name = _clean_discogs_artist(item.get("title", ""))
            if not name:
                continue
            results.append({
                "source": "discogs",
                "entry_kind": "artist",
                "title": name,
                "description": "Discogs Artist (Studio Albums)",
                "cover_url": cover,
                "genres": [],
                "musicbrainz_series_id": None,
                "musicbrainz_artist_id": None,
                "discogs_query": name,
                "discogs_artist_id": item.get("id"),
                "series_type": "album",
                "estimated_releases": 0,
                "sample_titles": [],
            })
        return results

    async def get_artist_studio_albums(self, artist_id: Optional[int], artist_name: str) -> list[dict[str, Any]]:
        """Retrieve studio albums for an electronic artist from Discogs (excluding compilations/singles)."""
        if not artist_id:
            # Resolve artist_id via search
            found = await self.search_artists(artist_name, limit=3)
            if not found:
                return []
            artist_id = found[0].get("discogs_artist_id")
            if not artist_id:
                return []

        data = await self._get(
            f"artists/{artist_id}/releases",
            {"sort": "year", "sort_order": "asc", "per_page": 100},
        )
        albums: list[dict[str, Any]] = []
        seen_titles: set[str] = set()

        for item in data.get("releases", []):
            if item.get("role", "").lower() != "main":
                continue
            if item.get("type") != "master":
                continue
            fmt = (item.get("format") or "").lower()
            if any(bad in fmt for bad in ("single", "ep", "compilation", "mixed", "mixtape", "promo", "12\"", "7\"")):
                continue
            title = (item.get("title") or "").strip()
            norm_t = normalize_text(title)
            if not norm_t or norm_t in seen_titles:
                continue
            seen_titles.add(norm_t)

            year = extract_year(str(item.get("year") or ""))
            cover = item.get("thumb") or ""
            if cover.endswith("spacer.gif"):
                cover = ""

            albums.append({
                "title": title,
                "volume_number": str(year) if year else "",
                "volume_sort_order": float(year) if year else 999999.0,
                "mixer": artist_name,
                "disc_mixers": {},
                "release_date": str(year) if year else "",
                "year": year,
                "release_type": "Album",
                "label": item.get("label") or "",
                "catalog_number": "",
                "cover_url": cover,
                "discogs_master_id": item.get("id"),
                "discogs_release_id": item.get("main_release"),
                "disc_count": 1,
                "track_count": 0,
                "tracks": [],
            })

        albums.sort(key=lambda r: (r["year"] or 9999, r["title"]))
        return albums

    async def get_artist_profile(self, artist_id: int) -> dict[str, Any]:
        """Fetch Discogs artist details (bio snippet, high-res photo, aliases)."""
        data = await self._get(f"artists/{artist_id}")
        images = data.get("images") or []
        cover = ""
        for img in images:
            if img.get("type") == "primary" and img.get("uri"):
                cover = img["uri"]
                break
        if not cover and images:
            cover = images[0].get("uri") or images[0].get("uri150") or ""
        if cover.endswith("spacer.gif"):
            cover = ""
        aliases = [
            {"id": a.get("id"), "name": _clean_discogs_artist(a.get("name", ""))}
            for a in (data.get("aliases") or [])
            if a.get("name")
        ]
        profile_raw = (data.get("profile") or "").strip()
        # Strip Discogs BBCode markup like [a=...] [l=...] [b]...[/b]
        profile_clean = re.sub(r"\[/?[a-z]+(?:=[^\]]*)?\]", "", profile_raw, flags=re.IGNORECASE)
        profile_clean = re.sub(r"\s+", " ", profile_clean).strip()
        return {
            "id": data.get("id") or artist_id,
            "name": _clean_discogs_artist(data.get("name") or ""),
            "cover_url": cover,
            "profile": profile_clean[:420],
            "aliases": aliases[:12],
            "discogs_url": data.get("uri") or "",
        }

    async def get_artist_full_discography(
        self,
        artist_id: int,
        artist_name: str = "",
        max_pages: int = 3,
    ) -> list[dict[str, Any]]:
        """
        Retrieve an artist's full Discogs discography: Studio Albums, Singles & EPs,
        Remixes (role='Remix'), and Compilations/Mixes.
        """
        by_key: dict[tuple[str, str, str], dict[str, Any]] = {}

        for page in range(1, max_pages + 1):
            data = await self._get(
                f"artists/{artist_id}/releases",
                {"sort": "year", "sort_order": "desc", "per_page": 100, "page": page},
            )
            releases = data.get("releases") or []
            if not releases:
                break

            for item in releases:
                role_raw = (item.get("role") or "").strip()
                role_low = role_raw.lower()
                if role_low not in ("main", "remix"):
                    continue

                item_type = (item.get("type") or "").lower()
                fmt = (item.get("format") or "").strip()
                fmt_low = fmt.lower()
                title = (item.get("title") or "").strip()
                if not title:
                    continue

                rel_artist = _clean_discogs_artist(item.get("artist") or artist_name)
                year = extract_year(str(item.get("year") or ""))
                thumb = item.get("thumb") or ""
                if thumb.endswith("spacer.gif"):
                    thumb = ""

                if role_low == "remix":
                    category = "remix"
                    rel_type = "Remix"
                elif any(k in fmt_low for k in ("compilation", "mixed", "mixtape", "dj mix")):
                    category = "compilation"
                    rel_type = "DJ-mix" if "mixed" in fmt_low else "Compilation"
                elif any(k in fmt_low for k in ("single", "ep", "12\"", "7\"", "10\"", "maxi", "promo")):
                    category = "single_ep"
                    rel_type = "EP" if re.search(r"\bep\b", fmt_low) or re.search(r"\bep\b", title.lower()) else "Single"
                elif "album" in fmt_low or ("lp" in fmt_low.split(",") or re.search(r"\blp\b", fmt_low)):
                    category = "album"
                    rel_type = "Album"
                elif item_type == "master" and not fmt_low:
                    # Masters without format info in list view: infer EP/Single vs Album cautiously
                    if re.search(r"\bep\b", title.lower()):
                        category = "single_ep"
                        rel_type = "EP"
                    elif re.search(r"\b(?:remix|remixes|mix|edit|dub|single)\b", title.lower()):
                        category = "single_ep"
                        rel_type = "Single"
                    else:
                        category = "single_ep"
                        rel_type = "Single / Release"
                else:
                    category = "single_ep"
                    rel_type = "EP" if re.search(r"\bep\b", title.lower()) else "Single"

                norm_title = normalize_text(title)
                norm_art = normalize_text(rel_artist) if category == "remix" else ""
                dedup_key = (category, norm_title, norm_art)

                master_id = item.get("id") if item_type == "master" else (item.get("master_id") or None)
                if master_id == 0:
                    master_id = None
                release_id = item.get("main_release") if item_type == "master" else item.get("id")

                existing = by_key.get(dedup_key)
                if existing is not None:
                    # Prefer master record, earliest year, non-empty cover/label
                    if item_type == "master" and not existing.get("discogs_master_id"):
                        existing["discogs_master_id"] = master_id
                    if not existing.get("discogs_release_id") and release_id:
                        existing["discogs_release_id"] = release_id
                    if not existing.get("cover_url") and thumb:
                        existing["cover_url"] = thumb
                    if not existing.get("label") and item.get("label"):
                        existing["label"] = item.get("label") or ""
                    if year and (not existing.get("year") or year < existing["year"]):
                        existing["year"] = year
                    if fmt and not existing.get("format"):
                        existing["format"] = fmt
                    continue

                by_key[dedup_key] = {
                    "category": category,
                    "release_type": rel_type,
                    "title": title,
                    "artist": rel_artist or artist_name,
                    "role": role_raw or "Main",
                    "year": year,
                    "release_date": str(year) if year else "",
                    "label": item.get("label") or "",
                    "format": fmt,
                    "cover_url": thumb,
                    "discogs_master_id": master_id,
                    "discogs_release_id": release_id,
                    "musicbrainz_release_group_id": None,
                    "sources": ["discogs"],
                }

            pagination = data.get("pagination") or {}
            if page >= int(pagination.get("pages") or 1):
                break

        items = list(by_key.values())
        items.sort(key=lambda r: (r["year"] or 0, r["title"].lower()), reverse=True)
        return items

    async def get_series_releases(
        self,
        query: str,
        series_title: str = "",
        max_pages: int = 2,
    ) -> list[dict[str, Any]]:
        """
        Retrieve compilation & DJ-mix releases belonging to a series from Discogs.
        Searches BOTH `master` AND standalone `release` records (crucial for modern digital
        mix series like '20 Years of Anjunabeats' or '25 Years of Anjuna' that have no master ID)
        and supports comma-separated queries (e.g. '25 Years of Anjuna, Anjuna25').
        """
        raw_query = (query or series_title).strip()
        if not raw_query:
            return []

        sub_queries = [part.strip() for part in raw_query.split(",") if part.strip()]
        if not sub_queries:
            return []

        collected: list[dict[str, Any]] = []
        by_dedup_key: dict[str, dict[str, Any]] = {}
        seen_master_ids: set[int] = set()
        seen_release_ids: set[int] = set()

        _UNMIXED_TITLE_RE = re.compile(
            r"\b(?:unmixed|full[\s\-]*length|extended\s+(?:mixes|versions?|edition)|dj\s+edition|club\s+mixes|un[\s\-]*mixed)\b",
            re.IGNORECASE,
        )
        _MIXED_TITLE_RE = re.compile(
            r"\b(?:mixed|continuous\s+(?:dj\s+)?mix|dj\s+mix)\b",
            re.IGNORECASE,
        )
        _EDITION_STRIP_RE = re.compile(
            r"[\(\[\{]\s*(?:un[\s\-]*mixed|mixed|continuous\s+mix|dj\s+mix|dj\s+edition|extended\s+(?:mixes|versions?|edition)|full[\s\-]*length(?:\s+unmixed)?|deluxe|special\s+edition|cd\d*|2cd|3cd)[^\)\]\}]*[\)\]\}]"
            r"|\b(?:un[\s\-]*mixed(?:\s+tracks|\s+edition|\s+version|\s+mixes)?|mixed(?:\s+tracks|\s+edition)?)\b",
            re.IGNORECASE,
        )

        def _accept_item(item: dict[str, Any], active_q: str, allow_loose_format: bool = False) -> None:
            item_type = item.get("type") or ""
            item_id = item.get("id")
            master_id = item.get("master_id") or (item_id if item_type == "master" else None)
            if master_id == 0:
                master_id = None
            release_id = item_id if item_type == "release" else None

            if master_id and master_id in seen_master_ids and release_id is None:
                return
            if release_id and release_id in seen_release_ids:
                return

            formats_lower = {f.lower() for f in item.get("format", [])}
            if formats_lower & SINGLE_FORMATS:
                return
            if not allow_loose_format and formats_lower and not (formats_lower & ELECTRONIC_COMP_FORMATS):
                # Allow digital/album releases if they aren't singles/EPs
                if "ep" in formats_lower or "promo" in formats_lower:
                    return

            raw_title = item.get("title", "")
            artist_part, album_part = _split_discogs_title(raw_title)
            norm_album = normalize_text(album_part)
            norm_full = normalize_text(raw_title)
            if not norm_album:
                return

            # Match against either the active query OR the series title (whichever fits better)
            candidate_refs = [normalize_text(active_q)]
            if series_title:
                norm_st = normalize_text(series_title)
                if norm_st and norm_st not in candidate_refs:
                    candidate_refs.append(norm_st)

            matched_ref = False
            for ref in candidate_refs:
                tokens = [t for t in ref.split() if len(t) > 1]
                if not tokens:
                    matched_ref = True
                    break
                # Strict defining-number check: if series name has a number (e.g. "20" in "20 Years of Anjuna"),
                # reject wrong-number hits like "10 Years Of Anjunabeats"!
                ref_nums = [t for t in tokens if t.isdigit()]
                if ref_nums:
                    cand_nums = set(re.findall(r"\b\d+\b", norm_full))
                    if not all(rn in cand_nums for rn in ref_nums):
                        continue
                hits = sum(1 for tok in tokens if tok in norm_album or tok in norm_full)
                if hits / len(tokens) >= 0.72:
                    matched_ref = True
                    break
            if not matched_ref:
                return

            # Strict spin-off & label-sampler filter (blocks e.g. 'Anjunadeep Explorations 22',
            # 'Anjunadeep The Yearbook', 'United Colours Of Anjunabeats', 'Anjunabeats Sampler')
            check_ref = series_title or active_q
            if check_ref and not title_belongs_to_series(album_part or raw_title, check_ref):
                return

            # Detect whether this specific Discogs record represents an Unmixed vs Mixed edition
            is_unmixed_hit = bool(_UNMIXED_TITLE_RE.search(raw_title))
            is_mixed_hit = bool(
                "mixed" in formats_lower
                or "partially mixed" in formats_lower
                or (_MIXED_TITLE_RE.search(raw_title) and not is_unmixed_hit)
            )

            clean_album_title = re.sub(r"\s{2,}", " ", _EDITION_STRIP_RE.sub(" ", album_part)).strip(" -–—:") or album_part
            dedup_key = normalize_text(clean_album_title) or norm_album

            if master_id:
                seen_master_ids.add(master_id)
            if release_id:
                seen_release_ids.add(release_id)

            # Merge edition flags if we already saw this same volume (e.g. Mixed CD + Unmixed Digital)
            if dedup_key in by_dedup_key:
                existing = by_dedup_key[dedup_key]
                if is_unmixed_hit:
                    existing["has_unmixed_edition"] = True
                if is_mixed_hit:
                    existing["has_mixed_edition"] = True
                if not existing.get("discogs_master_id") and master_id:
                    existing["discogs_master_id"] = master_id
                if not existing.get("discogs_release_id") and release_id:
                    existing["discogs_release_id"] = release_id
                return

            year = extract_year(str(item.get("year") or "")) or extract_year(album_part)
            vol_str, vol_sort = parse_volume_number(
                title=clean_album_title,
                series_title=active_q or series_title,
                year=year,
            )

            cover = item.get("cover_image") or item.get("thumb") or ""
            if cover.endswith("spacer.gif"):
                cover = ""

            label_list = item.get("label") or []
            label = label_list[0] if label_list else ""
            catno = item.get("catno", "") or ""
            mixer = artist_part if artist_part and artist_part.lower() != "various" else "Various Artists"
            rel_type = "DJ-mix" if is_mixed_hit else "Compilation"

            entry = {
                "title": clean_album_title or album_part or raw_title,
                "volume_number": vol_str,
                "volume_sort_order": vol_sort,
                "mixer": _clean_discogs_artist(mixer),
                "disc_mixers": {},
                "release_date": str(year) if year else "",
                "year": year,
                "release_type": rel_type,
                "label": label,
                "catalog_number": catno,
                "cover_url": cover,
                "discogs_master_id": master_id,
                "discogs_release_id": release_id,
                "disc_count": 1,
                "track_count": 0,
                "tracks": [],
                "has_mixed_edition": is_mixed_hit or not is_unmixed_hit,
                "has_unmixed_edition": is_unmixed_hit,
            }
            by_dedup_key[dedup_key] = entry
            collected.append(entry)

        for q in sub_queries:
            before_count = len(collected)

            # 1) Masters (Compilation + Mixed)
            for fmt in ("Compilation", "Mixed"):
                for page in range(1, max_pages + 1):
                    data = await self._get(
                        "database/search",
                        {"q": q, "type": "master", "format": fmt, "per_page": 50, "page": page},
                    )
                    for item in data.get("results", []):
                        _accept_item(item, q)
                    pagination = data.get("pagination") or {}
                    if page >= pagination.get("pages", 1):
                        break

            # 2) Standalone Releases (Compilation + Mixed) — catches digital mixes with no master_id!
            for fmt in ("Compilation", "Mixed"):
                for page in range(1, max_pages + 1):
                    data = await self._get(
                        "database/search",
                        {"q": q, "type": "release", "format": fmt, "per_page": 50, "page": page},
                    )
                    for item in data.get("results", []):
                        _accept_item(item, q)
                    pagination = data.get("pagination") or {}
                    if page >= pagination.get("pages", 1):
                        break

            # 3) Fallback general release search if still sparse (e.g. digital Album/File mixes without Compilation tag)
            if len(collected) - before_count < 8:
                data = await self._get(
                    "database/search",
                    {"q": q, "type": "release", "per_page": 50, "page": 1},
                )
                for item in data.get("results", []):
                    _accept_item(item, q, allow_loose_format=True)

        collected.sort(key=lambda r: (r["volume_sort_order"], r["year"] or 9999, r["title"]))
        return collected

    async def get_release_tracks(
        self,
        master_id: Optional[int] = None,
        release_id: Optional[int] = None,
    ) -> dict[str, Any]:
        """Fetch full tracklist AND per-disc DJ-mix credits from Discogs master/release."""
        data: dict[str, Any] = {}
        if master_id:
            data = await self._get(f"masters/{master_id}")
            main_rel = data.get("main_release")
            if main_rel:
                try:
                    rel_data = await self._get(f"releases/{main_rel}")
                    data = rel_data
                except Exception as exc:
                    logger.debug("Discogs main_release lookup failed, using master: %s", exc)
        elif release_id:
            data = await self._get(f"releases/{release_id}")

        if not data:
            return {"tracks": [], "disc_count": 1, "mixer": "", "disc_mixers": {}, "label": "", "catalog_number": ""}

        # Extract overall and per-disc DJ/Mixer credits from extraartists
        mixers: list[str] = []
        disc_mixers: dict[str, str] = {}
        for ea in data.get("extraartists", []):
            role = (ea.get("role") or "").lower()
            if any(k in role for k in ("dj mix", "mixed by", "compiled by", "mixed")):
                name = _clean_discogs_artist(ea.get("name", ""))
                if not name:
                    continue
                if name not in mixers:
                    mixers.append(name)
                track_scope = (ea.get("tracks") or "").strip()
                if track_scope:
                    for disc_num in _extract_disc_numbers_from_scope(track_scope):
                        disc_mixers[str(disc_num)] = name

        if not mixers:
            for a in data.get("artists", []):
                name = _clean_discogs_artist(a.get("name", ""))
                if name and name.lower() != "various":
                    mixers.append(name)

        tracks = []
        current_disc = 1
        max_disc = 1
        for tr in data.get("tracklist", []):
            tr_type = tr.get("type_", "track")
            if tr_type == "heading":
                heading_text = (tr.get("title") or "").strip()
                heading_match = re.search(r"(?:cd|disc)\s*(\d+)", heading_text, re.IGNORECASE)
                if heading_match:
                    current_disc = int(heading_match.group(1))
                    max_disc = max(max_disc, current_disc)
                    # Check if heading names the DJ for this disc, e.g. "CD1 - Mixed By Markus Schulz"
                    dj_in_heading = re.search(
                        r"(?:mixed\s+by|dj\s*mix\s*by|compiled\s+by)\s+(.+)$",
                        heading_text,
                        re.IGNORECASE,
                    )
                    if dj_in_heading and str(current_disc) not in disc_mixers:
                        disc_mixers[str(current_disc)] = dj_in_heading.group(1).strip(" :-–—")
                continue
            if tr_type != "track":
                continue

            pos = tr.get("position", "")
            pos_disc = re.match(r"^(?:CD)?(\d+)[\-\.](\d+)", pos, re.IGNORECASE)
            if pos_disc:
                current_disc = int(pos_disc.group(1))
                max_disc = max(max_disc, current_disc)
                track_num = pos_disc.group(2)
            else:
                track_num = pos

            artists = [_clean_discogs_artist(a.get("name", "")) for a in tr.get("artists", []) if a.get("name")]
            duration_ms = _parse_discogs_duration(tr.get("duration", ""))
            tracks.append({
                "disc": current_disc,
                "number": str(track_num),
                "artist": ", ".join(artists) if artists else "Various Artists",
                "title": tr.get("title", ""),
                "duration_ms": duration_ms,
            })

        # Fallback: if multiple discs & same number of credited DJs, pair 1-to-1
        if not disc_mixers and max_disc > 1 and len(mixers) == max_disc:
            for idx, dj in enumerate(mixers, start=1):
                disc_mixers[str(idx)] = dj

        labels = data.get("labels") or []
        label = labels[0].get("name", "") if labels else ""
        catno = labels[0].get("catno", "") if labels else ""

        return {
            "discogs_release_id": data.get("id"),
            "mixer": ", ".join(mixers) if mixers else "Various Artists",
            "disc_mixers": disc_mixers,
            "label": label,
            "catalog_number": catno,
            "disc_count": max_disc,
            "tracks": tracks,
        }


def _extract_disc_numbers_from_scope(scope: str) -> list[int]:
    """Parse Discogs extraartist `tracks` strings like '1-1 to 1-16', 'CD2', 'Disc 1, Disc 2'."""
    discs: list[int] = []
    for m in re.finditer(r"(?:cd|disc)\s*(\d+)", scope, re.IGNORECASE):
        d = int(m.group(1))
        if d not in discs:
            discs.append(d)
    if not discs:
        for m in re.finditer(r"\b(\d+)[\-\.]\d+\b", scope):
            d = int(m.group(1))
            if 1 <= d <= 12 and d not in discs:
                discs.append(d)
    return discs


def _split_discogs_title(raw_title: str) -> tuple[str, str]:
    if " - " in raw_title:
        artist, album = raw_title.split(" - ", 1)
        return artist.strip(), album.strip()
    return "", raw_title.strip()


def _clean_discogs_artist(name: str) -> str:
    return re.sub(r"\s*\(\d+\)\s*$", "", (name or "").strip())


def _infer_series_base_name(album_title: str, fallback_query: str) -> str:
    cleaned = re.sub(
        r"\s*[:\-–—]?\s*(?:vol(?:ume)?\.?|pt\.?|part|#|no\.?|edition|episode)?\s*(?:\d+(?:\.\d+)?|[IVX]+)(?:\s*[:\-–—].*)?$",
        "",
        album_title,
        flags=re.IGNORECASE,
    ).strip(" :-–—")
    cleaned = re.sub(r"\s+(?:19[7-9]\d|20[0-3]\d)(?:\s*[:\-–—].*)?$", "", cleaned).strip(" :-–—")
    if len(cleaned) < 3:
        return fallback_query.strip()
    return cleaned


def _parse_discogs_duration(dur: str) -> Optional[int]:
    if not dur or ":" not in dur:
        return None
    parts = dur.split(":")
    try:
        if len(parts) == 2:
            return (int(parts[0]) * 60 + int(parts[1])) * 1000
        if len(parts) == 3:
            return (int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])) * 1000
    except ValueError:
        return None
    return None
