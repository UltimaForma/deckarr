"""MusicBrainz API client for Series, Compilations, DJ-mixes, and Electronic Artists."""

import asyncio
import logging
import re
import time
from typing import Any, Optional

import httpx

from app.config import config
from app.utils import extract_year, parse_volume_number, title_belongs_to_series

logger = logging.getLogger(__name__)

MB_BASE_URL = "https://musicbrainz.org/ws/2"
CAA_BASE_URL = "https://coverartarchive.org"

COMPILATION_SECONDARY_TYPES = {"compilation", "dj-mix", "mixtape/street", "remix"}
STUDIO_ALBUM_EXCLUDED_TYPES = {"compilation", "dj-mix", "mixtape/street", "live", "remix", "interview", "spokenword"}


class MusicBrainzClient:
    """Async MusicBrainz client with built-in 1 req/sec rate limiting."""

    def __init__(self, user_agent: Optional[str] = None):
        self.user_agent = user_agent or config.musicbrainz_user_agent
        self._lock = asyncio.Lock()
        self._last_request_ts: float = 0.0

    async def _get(self, path: str, params: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        query = dict(params or {})
        query["fmt"] = "json"
        headers = {
            "User-Agent": self.user_agent,
            "Accept": "application/json",
        }
        async with self._lock:
            elapsed = time.monotonic() - self._last_request_ts
            if elapsed < 1.05:
                await asyncio.sleep(1.05 - elapsed)
            async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
                resp = await client.get(f"{MB_BASE_URL}/{path.lstrip('/')}", params=query, headers=headers)
                self._last_request_ts = time.monotonic()
                resp.raise_for_status()
                return resp.json()

    async def search_series(self, query: str, limit: int = 15, entry_kind: str = "series") -> list[dict[str, Any]]:
        """Search MusicBrainz Series (release group series & release series)."""
        if not query.strip():
            return []
        data = await self._get("series", {"query": query.strip(), "limit": limit})
        results = []
        for item in data.get("series", []):
            stype = (item.get("type") or "").lower()
            if stype and "release" not in stype:
                continue
            tags = [t.get("name", "") for t in item.get("tags", []) if t.get("name")]
            results.append({
                "source": "musicbrainz",
                "entry_kind": entry_kind,
                "title": item.get("name", "").strip(),
                "description": item.get("disambiguation", "") or f"MusicBrainz {item.get('type', 'Series')}",
                "cover_url": "",
                "genres": tags[:6],
                "musicbrainz_series_id": item.get("id"),
                "musicbrainz_artist_id": None,
                "discogs_query": item.get("name", "").strip(),
                "series_type": "both",
                "estimated_releases": 0,
                "sample_titles": [],
            })
        return results

    async def search_artists(self, query: str, limit: int = 12) -> list[dict[str, Any]]:
        """Search MusicBrainz Artists for electronic / trance artist studio albums."""
        if not query.strip():
            return []
        data = await self._get("artist", {"query": query.strip(), "limit": limit})
        results = []
        for item in data.get("artists", []):
            tags = [t.get("name", "") for t in item.get("tags", []) if t.get("name")]
            disamb = item.get("disambiguation", "")
            country = item.get("country", "")
            desc_parts = [p for p in (item.get("type", "Artist"), country, disamb) if p]
            results.append({
                "source": "musicbrainz",
                "entry_kind": "artist",
                "title": item.get("name", "").strip(),
                "description": " • ".join(desc_parts) or "MusicBrainz Artist",
                "cover_url": "",
                "genres": tags[:6],
                "musicbrainz_series_id": None,
                "musicbrainz_artist_id": item.get("id"),
                "discogs_query": item.get("name", "").strip(),
                "series_type": "album",
                "estimated_releases": 0,
                "sample_titles": [],
            })
        return results

    async def get_artist_studio_albums(self, artist_mbid: str, artist_name: str = "") -> dict[str, Any]:
        """Fetch studio albums (excluding compilations/DJ-mixes/live/remix) for an artist."""
        data = await self._get(
            "release-group",
            {"artist": artist_mbid, "type": "album", "limit": 100},
        )
        releases_out: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        for rg in data.get("release-groups", []):
            rg_id = rg.get("id")
            if not rg_id or rg_id in seen_ids:
                continue
            primary = (rg.get("primary-type") or "").lower()
            if primary != "album":
                continue
            secondary = {t.lower() for t in rg.get("secondary-types", [])}
            if secondary & STUDIO_ALBUM_EXCLUDED_TYPES:
                continue

            seen_ids.add(rg_id)
            title = rg.get("title", "").strip()
            first_date = rg.get("first-release-date", "") or ""
            year = extract_year(first_date) or extract_year(title)
            releases_out.append({
                "title": title,
                "volume_number": str(year) if year else "",
                "volume_sort_order": float(year) if year else 999999.0,
                "mixer": artist_name or "Unknown Artist",
                "disc_mixers": {},
                "release_date": first_date,
                "year": year,
                "release_type": "Album",
                "label": "",
                "catalog_number": "",
                "cover_url": f"{CAA_BASE_URL}/release-group/{rg_id}/front-500",
                "musicbrainz_release_group_id": rg_id,
                "musicbrainz_release_id": None,
                "disc_count": 1,
                "track_count": 0,
                "tracks": [],
            })

        releases_out.sort(key=lambda r: (r["year"] or 9999, r["title"]))
        return {
            "title": artist_name,
            "description": "",
            "genres": [],
            "cover_url": releases_out[-1]["cover_url"] if releases_out else "",
            "releases": releases_out,
        }

    async def get_artist_full_discography(
        self,
        artist_mbid: str,
        artist_name: str = "",
        max_pages: int = 2,
    ) -> list[dict[str, Any]]:
        """
        Retrieve an artist's full MusicBrainz discography across Albums, Singles, EPs,
        Remixes, and Compilations / DJ-mixes.
        """
        items: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        for page in range(max_pages):
            data = await self._get(
                "release-group",
                {"artist": artist_mbid, "limit": 100, "offset": page * 100},
            )
            rgs = data.get("release-groups") or []
            if not rgs:
                break

            for rg in rgs:
                rg_id = rg.get("id")
                if not rg_id or rg_id in seen_ids:
                    continue
                seen_ids.add(rg_id)

                title = (rg.get("title") or "").strip()
                if not title:
                    continue

                primary = (rg.get("primary-type") or "").strip()
                primary_low = primary.lower()
                secondary = {t.lower() for t in (rg.get("secondary-types") or [])}

                if secondary & {"interview", "spokenword", "audiobook"}:
                    continue

                if secondary & {"compilation", "dj-mix", "mixtape/street"}:
                    category = "compilation"
                    rel_type = "DJ-mix" if "dj-mix" in secondary else "Compilation"
                elif "remix" in secondary:
                    category = "remix"
                    rel_type = "Remix"
                elif primary_low == "album" and "live" not in secondary:
                    category = "album"
                    rel_type = "Album"
                elif primary_low in {"single", "ep"}:
                    category = "single_ep"
                    rel_type = "EP" if primary_low == "ep" else "Single"
                elif primary_low == "album":
                    category = "compilation"
                    rel_type = "Live Album"
                else:
                    category = "single_ep"
                    rel_type = primary or "Single"

                first_date = rg.get("first-release-date") or ""
                year = extract_year(first_date) or extract_year(title)
                credit = _extract_artist_credit(rg.get("artist-credit")) or artist_name

                items.append({
                    "category": category,
                    "release_type": rel_type,
                    "title": title,
                    "artist": credit or artist_name,
                    "role": "Main",
                    "year": year,
                    "release_date": first_date,
                    "label": "",
                    "format": "",
                    "cover_url": f"{CAA_BASE_URL}/release-group/{rg_id}/front-250",
                    "discogs_master_id": None,
                    "discogs_release_id": None,
                    "musicbrainz_release_group_id": rg_id,
                    "sources": ["musicbrainz"],
                })

            total_count = int(data.get("release-group-count") or 0)
            if (page + 1) * 100 >= total_count or len(rgs) < 100:
                break

        items.sort(key=lambda r: (r["year"] or 0, r["title"].lower()), reverse=True)
        return items

    async def get_series_with_releases(
        self,
        series_mbid: str,
        series_title: str = "",
        only_compilations_and_mixes: bool = True,
    ) -> dict[str, Any]:
        """
        Fetch a MusicBrainz Series and all its linked release-groups / releases
        with official series numbering (`attribute-values.number`).
        """
        data = await self._get(
            f"series/{series_mbid}",
            {"inc": "release-group-rels+release-rels+tags+annotation"},
        )
        title = series_title or data.get("name", "")
        tags = [t.get("name", "") for t in data.get("tags", []) if t.get("name")]
        description = data.get("disambiguation") or data.get("annotation") or ""

        relations = data.get("relations", [])
        releases_out: list[dict[str, Any]] = []
        seen_rg_ids: set[str] = set()
        seen_rel_ids: set[str] = set()

        for rel in relations:
            if rel.get("type", "") != "part of":
                continue

            attr_vals = rel.get("attribute-values") or {}
            explicit_num = str(attr_vals.get("number") or "").strip()

            rg = rel.get("release_group")
            release_obj = rel.get("release")

            if rg:
                rg_id = rg.get("id")
                if not rg_id or rg_id in seen_rg_ids:
                    continue
                seen_rg_ids.add(rg_id)

                secondary_types = [t.lower() for t in rg.get("secondary-types", [])]
                primary_type = (rg.get("primary-type") or "Album").lower()

                if only_compilations_and_mixes and primary_type in {"single", "ep"}:
                    if not any(st in COMPILATION_SECONDARY_TYPES for st in secondary_types):
                        continue

                rel_title = rg.get("title", "").strip()
                first_date = rg.get("first-release-date", "") or ""
                year = extract_year(first_date) or extract_year(rel_title)
                vol_str, vol_sort = parse_volume_number(
                    explicit_number=explicit_num,
                    title=rel_title,
                    series_title=title,
                    year=year,
                )

                if "dj-mix" in secondary_types:
                    kind = "DJ-mix"
                elif "mixtape/street" in secondary_types:
                    kind = "Mixtape"
                else:
                    kind = "Compilation"

                mixer = _extract_artist_credit(rg.get("artist-credit"))
                releases_out.append({
                    "title": rel_title,
                    "volume_number": vol_str,
                    "volume_sort_order": vol_sort,
                    "mixer": mixer or "Various Artists",
                    "disc_mixers": {},
                    "release_date": first_date,
                    "year": year,
                    "release_type": kind,
                    "label": "",
                    "catalog_number": "",
                    "cover_url": f"{CAA_BASE_URL}/release-group/{rg_id}/front-500",
                    "musicbrainz_release_group_id": rg_id,
                    "musicbrainz_release_id": None,
                    "disc_count": 1,
                    "track_count": 0,
                    "tracks": [],
                })

            elif release_obj:
                rel_id = release_obj.get("id")
                if not rel_id or rel_id in seen_rel_ids:
                    continue
                seen_rel_ids.add(rel_id)

                rel_title = release_obj.get("title", "").strip()
                rel_date = release_obj.get("date", "") or ""
                year = extract_year(rel_date) or extract_year(rel_title)
                vol_str, vol_sort = parse_volume_number(
                    explicit_number=explicit_num,
                    title=rel_title,
                    series_title=title,
                    year=year,
                )
                mixer = _extract_artist_credit(release_obj.get("artist-credit"))
                releases_out.append({
                    "title": rel_title,
                    "volume_number": vol_str,
                    "volume_sort_order": vol_sort,
                    "mixer": mixer or "Various Artists",
                    "disc_mixers": {},
                    "release_date": rel_date,
                    "year": year,
                    "release_type": "Compilation",
                    "label": "",
                    "catalog_number": "",
                    "cover_url": f"{CAA_BASE_URL}/release/{rel_id}/front-500",
                    "musicbrainz_release_group_id": None,
                    "musicbrainz_release_id": rel_id,
                    "disc_count": 1,
                    "track_count": 0,
                    "tracks": [],
                })

        releases_out.sort(key=lambda r: (r["volume_sort_order"], r["year"] or 9999, r["title"]))
        return {
            "title": title,
            "description": description,
            "genres": tags[:8],
            "cover_url": releases_out[-1]["cover_url"] if releases_out else "",
            "releases": releases_out,
        }

    async def search_series_release_groups(
        self,
        query: str,
        series_title: str = "",
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        """
        Fallback release-group search for series that do not have a formal MusicBrainz Series
        entity (e.g. '20 Years of Anjunabeats' or '25 Years of Anjuna') or were imported from disk.
        """
        raw_query = (query or series_title).strip()
        if not raw_query:
            return []

        from app.utils import normalize_text

        sub_queries = [part.strip() for part in raw_query.split(",") if part.strip()]
        releases_out: list[dict[str, Any]] = []
        seen_rg_ids: set[str] = set()
        seen_norm_titles: set[str] = set()

        for q in sub_queries:
            data = await self._get("release-group", {"query": f'releasegroup:"{q}"', "limit": limit})
            items = data.get("release-groups", [])
            if len(items) < 3:
                broad = await self._get("release-group", {"query": q, "limit": limit})
                items = items + [x for x in broad.get("release-groups", []) if x.get("id") not in {r.get("id") for r in items}]

            ref_tokens = [t for t in normalize_text(q).split() if len(t) > 1]
            for rg in items:
                rg_id = rg.get("id")
                if not rg_id or rg_id in seen_rg_ids:
                    continue
                primary = (rg.get("primary-type") or "Album").lower()
                secondary = [t.lower() for t in rg.get("secondary-types", [])]
                if primary in {"single", "ep"} and not any(st in COMPILATION_SECONDARY_TYPES for st in secondary):
                    continue

                rel_title = (rg.get("title") or "").strip()
                norm_title = normalize_text(rel_title)
                if not norm_title or norm_title in seen_norm_titles:
                    continue
                if ref_tokens:
                    import re as _re
                    ref_nums = [t for t in ref_tokens if t.isdigit()]
                    if ref_nums:
                        cand_nums = set(_re.findall(r"\b\d+\b", norm_title))
                        if not all(rn in cand_nums for rn in ref_nums):
                            continue
                    hits = sum(1 for tok in ref_tokens if tok in norm_title)
                    if hits / len(ref_tokens) < 0.72:
                        continue
                check_ref = series_title or q
                if check_ref and not title_belongs_to_series(rel_title, check_ref):
                    continue

                seen_rg_ids.add(rg_id)
                seen_norm_titles.add(norm_title)
                first_date = rg.get("first-release-date", "") or ""
                year = extract_year(first_date) or extract_year(rel_title)
                vol_str, vol_sort = parse_volume_number(
                    title=rel_title,
                    series_title=q or series_title,
                    year=year,
                )
                if "dj-mix" in secondary:
                    kind = "DJ-mix"
                elif "mixtape/street" in secondary:
                    kind = "Mixtape"
                else:
                    kind = "Compilation"
                mixer = _extract_artist_credit(rg.get("artist-credit"))
                low_t = rel_title.lower()
                is_unmixed = any(w in low_t for w in ("unmixed", "extended mixes", "full length", "dj edition"))
                releases_out.append({
                    "title": rel_title,
                    "volume_number": vol_str,
                    "volume_sort_order": vol_sort,
                    "mixer": mixer or "Various Artists",
                    "disc_mixers": {},
                    "release_date": first_date,
                    "year": year,
                    "release_type": kind,
                    "label": "",
                    "catalog_number": "",
                    "cover_url": f"{CAA_BASE_URL}/release-group/{rg_id}/front-500",
                    "musicbrainz_release_group_id": rg_id,
                    "musicbrainz_release_id": None,
                    "disc_count": 1,
                    "track_count": 0,
                    "tracks": [],
                    "has_mixed_edition": not is_unmixed,
                    "has_unmixed_edition": is_unmixed,
                })

        releases_out.sort(key=lambda r: (r["volume_sort_order"], r["year"] or 9999, r["title"]))
        return releases_out

    async def get_release_tracks(
        self,
        release_group_id: Optional[str] = None,
        release_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Fetch full tracklist, per-disc DJ-mix credits, and label info for a single release."""
        target_release_id = release_id
        if not target_release_id and release_group_id:
            rg_data = await self._get(
                f"release-group/{release_group_id}",
                {"inc": "releases+artist-credits"},
            )
            releases = rg_data.get("releases", [])
            if releases:
                official = [r for r in releases if (r.get("status") or "").lower() == "official"]
                chosen = official[0] if official else releases[0]
                target_release_id = chosen.get("id")

        if not target_release_id:
            return {"tracks": [], "disc_count": 1, "mixer": "", "disc_mixers": {}, "label": "", "catalog_number": ""}

        data = await self._get(
            f"release/{target_release_id}",
            {"inc": "recordings+artist-credits+labels+artist-rels"},
        )

        mixers: list[str] = []
        for rel in data.get("relations", []):
            if rel.get("type") in {"mix-DJ", "compiled", "DJ-mix"} and rel.get("artist"):
                name = (rel["artist"].get("name") or "").strip()
                if name and name not in mixers:
                    mixers.append(name)
        if not mixers:
            credit = _extract_artist_credit(data.get("artist-credit"))
            if credit and credit.lower() != "various artists":
                mixers = [credit]

        label = ""
        catno = ""
        label_info = data.get("label-info") or []
        if label_info:
            first_li = label_info[0]
            if first_li.get("label"):
                label = first_li["label"].get("name", "")
            catno = first_li.get("catalog-number", "") or ""

        tracks = []
        disc_mixers: dict[str, str] = {}
        media_list = data.get("media", [])
        for disc_idx, medium in enumerate(media_list, start=1):
            med_title = (medium.get("title") or "").strip()
            dj_match = re.search(r"(?:mixed\s+by|dj\s*mix\s*by|compiled\s+by)\s+(.+)$", med_title, re.IGNORECASE)
            if dj_match:
                disc_mixers[str(disc_idx)] = dj_match.group(1).strip(" :-–—")

            for tr in medium.get("tracks", []):
                recording = tr.get("recording") or {}
                artist = _extract_artist_credit(tr.get("artist-credit") or recording.get("artist-credit"))
                tracks.append({
                    "disc": disc_idx,
                    "number": str(tr.get("number") or tr.get("position") or ""),
                    "artist": artist or "Unknown Artist",
                    "title": tr.get("title") or recording.get("title") or "",
                    "duration_ms": tr.get("length") or recording.get("length"),
                })

        # Smart 1-to-1 fallback: e.g. 2 discs and 2 credited mix-DJs -> Disc 1 = DJ 1, Disc 2 = DJ 2
        if not disc_mixers and len(media_list) > 1 and len(mixers) == len(media_list):
            for idx, dj in enumerate(mixers, start=1):
                disc_mixers[str(idx)] = dj

        return {
            "musicbrainz_release_id": target_release_id,
            "mixer": ", ".join(mixers) if mixers else "Various Artists",
            "disc_mixers": disc_mixers,
            "label": label,
            "catalog_number": catno,
            "disc_count": max(1, len(media_list)),
            "tracks": tracks,
        }


def _extract_artist_credit(credits: Optional[list[dict[str, Any]]]) -> str:
    if not credits:
        return ""
    parts = []
    for item in credits:
        name = item.get("name") or (item.get("artist") or {}).get("name") or ""
        joinphrase = item.get("joinphrase", "")
        parts.append(f"{name}{joinphrase}")
    return "".join(parts).strip()
