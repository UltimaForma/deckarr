"""Metadata aggregator for MusicBrainz & Discogs supporting Mix Series (Mixed+Unmixed), Compilations, and Artists."""

import asyncio
import json
import logging
from datetime import datetime, timezone
from typing import Any

from sqlalchemy.orm import Session

from app.models import HistoryEvent, Release, Series
from app.services.metadata.discogs import DiscogsClient
from app.services.metadata.musicbrainz import MusicBrainzClient
from app.utils import get_setting, normalize_text

logger = logging.getLogger(__name__)


class MetadataAggregator:
    """Coordinates MusicBrainz and Discogs lookups & syncing for Series, Compilations, and Artists."""

    def __init__(self, discogs_token: str = ""):
        self.mb = MusicBrainzClient()
        self.discogs = DiscogsClient(token=discogs_token)

    @classmethod
    def from_db(cls, db: Session) -> "MetadataAggregator":
        token = get_setting(db, "discogs_token", "")
        return cls(discogs_token=token)

    async def search_series(
        self,
        query: str,
        sources: str = "both",
        entry_kind: str = "series",
    ) -> list[dict[str, Any]]:
        """Search MusicBrainz & Discogs for a Mix Series, Compilation Series, or Artist."""
        tasks = []
        if entry_kind == "artist":
            if sources in ("both", "musicbrainz"):
                tasks.append(self._safe_call(self.mb.search_artists(query), "musicbrainz-artist"))
            if sources in ("both", "discogs"):
                tasks.append(self._safe_call(self.discogs.search_artists(query), "discogs-artist"))
        else:
            if sources in ("both", "musicbrainz"):
                tasks.append(self._safe_call(self.mb.search_series(query, entry_kind=entry_kind), "musicbrainz"))
            if sources in ("both", "discogs"):
                tasks.append(self._safe_call(self.discogs.search_series(query, entry_kind=entry_kind), "discogs"))

        batches = await asyncio.gather(*tasks)
        combined: list[dict[str, Any]] = []
        for batch in batches:
            combined.extend(batch)
        return combined

    async def refresh_series(
        self,
        db: Session,
        series: Series,
        monitor_mode: str = "all",
    ) -> dict[str, int]:
        """
        Pull latest releases for a Mix Series, Compilation, or Artist from MusicBrainz & Discogs.
        - `edition_mode='mixed'`: tracks Mixed only.
        - `edition_mode='unmixed'`: tracks Unmixed only.
        - `edition_mode='both'`: Smart Both — tracks Mixed, and adds Unmixed ONLY when an Unmixed
          edition is actually detected (or when the series already has imported Unmixed volumes).
        - `edition_mode='both_force'`: Forces both Mixed + Unmixed for every volume.
        - `monitor_mode`: 'all' | 'future' | 'none' (controls whether newly discovered items start monitored).
        """
        mb_releases: list[dict[str, Any]] = []
        discogs_releases: list[dict[str, Any]] = []

        if series.entry_kind == "artist":
            if series.musicbrainz_artist_id:
                try:
                    mb_data = await self.mb.get_artist_studio_albums(
                        series.musicbrainz_artist_id,
                        artist_name=series.title,
                    )
                    mb_releases = mb_data.get("releases", [])
                    if not series.cover_url and mb_data.get("cover_url"):
                        series.cover_url = mb_data["cover_url"]
                except Exception as exc:
                    logger.warning("MusicBrainz artist refresh failed for '%s': %s", series.title, exc)

            try:
                discogs_releases = await self.discogs.get_artist_studio_albums(
                    artist_id=series.discogs_artist_id,
                    artist_name=series.discogs_query or series.title,
                )
            except Exception as exc:
                logger.warning("Discogs artist refresh failed for '%s': %s", series.title, exc)
        else:
            existing_local = db.query(Release).filter(Release.series_id == series.id).all()
            effective_query = _expand_series_query_from_local(
                base_query=(series.discogs_query or series.title or "").strip(),
                series_title=series.title,
                existing_releases=existing_local,
            )

            if series.musicbrainz_series_id:
                try:
                    mb_data = await self.mb.get_series_with_releases(
                        series.musicbrainz_series_id,
                        series_title=series.title,
                        only_compilations_and_mixes=True,
                    )
                    mb_releases = mb_data.get("releases", [])
                    if not series.description and mb_data.get("description"):
                        series.description = mb_data["description"]
                    if not series.cover_url and mb_data.get("cover_url"):
                        series.cover_url = mb_data["cover_url"]
                    existing_genres = json.loads(series.genres or "[]")
                    merged_genres = list(dict.fromkeys(existing_genres + mb_data.get("genres", [])))[:8]
                    series.genres = json.dumps(merged_genres)
                except Exception as exc:
                    logger.warning("MusicBrainz refresh failed for '%s': %s", series.title, exc)
            elif effective_query:
                # Fallback for disk-imported series & series without a formal MB Series entity
                try:
                    mb_releases = await self.mb.search_series_release_groups(
                        query=effective_query,
                        series_title=series.title,
                    )
                except Exception as exc:
                    logger.warning("MusicBrainz release-group fallback failed for '%s': %s", series.title, exc)

            if effective_query:
                try:
                    discogs_releases = await self.discogs.get_series_releases(
                        query=effective_query,
                        series_title=series.title,
                        max_pages=2,
                    )
                except Exception as exc:
                    logger.warning("Discogs refresh failed for '%s': %s", series.title, exc)

        if series.musicbrainz_series_id and mb_releases:
            # Authoritative Official MusicBrainz Series mode:
            # NEVER pollute a curated official series with unrelated Discogs keyword hits!
            # Use Discogs ONLY to enrich the official MusicBrainz volumes (covers, labels, cat#, unmixed flags).
            merged_items = _enrich_authoritative_mb_with_discogs(mb_releases, discogs_releases, series_title=series.title)
        else:
            merged_items = _merge_release_lists(mb_releases, discogs_releases)

        existing_releases = db.query(Release).filter(Release.series_id == series.id).all()
        has_local_unmixed = any(
            (r.edition or "") == "unmixed" and r.status in ("imported", "curated")
            for r in existing_releases
        )
        current_year = datetime.now(timezone.utc).year

        # Determine which editions to track per volume
        ed_mode = (series.edition_mode or "mixed").lower() if series.entry_kind == "series" else "standard"

        added = 0
        updated = 0

        for item in merged_items:
            if series.entry_kind == "series":
                if ed_mode == "mixed":
                    editions_for_item = ["mixed"]
                elif ed_mode == "unmixed":
                    editions_for_item = ["unmixed"]
                elif ed_mode == "both_force":
                    editions_for_item = ["mixed", "unmixed"]
                elif ed_mode == "both":
                    editions_for_item = ["mixed"]
                    if item.get("has_unmixed_edition") or has_local_unmixed:
                        editions_for_item.append("unmixed")
                else:
                    editions_for_item = ["standard"]
            else:
                editions_for_item = ["standard"]

            item_year = item.get("year")
            if monitor_mode == "none" or not series.monitored:
                should_monitor = False
            elif monitor_mode == "future":
                should_monitor = bool(item_year and int(item_year) >= current_year)
            else:
                should_monitor = bool(series.monitored)

            for edition in editions_for_item:
                match = _find_existing_release(existing_releases, item, edition, series_title=series.title)
                if match is None:
                    rel = Release(
                        series_id=series.id,
                        volume_number=item.get("volume_number", ""),
                        volume_sort_order=item.get("volume_sort_order", 999999.0),
                        edition=edition,
                        title=item["title"],
                        mixer=item.get("mixer") or ("Various Artists" if series.entry_kind != "artist" else series.title),
                        disc_mixers_json=json.dumps(item.get("disc_mixers") or {}),
                        release_date=item.get("release_date", ""),
                        year=item.get("year"),
                        release_type=item.get("release_type", "Album" if series.entry_kind == "artist" else "Compilation"),
                        label=item.get("label", ""),
                        catalog_number=item.get("catalog_number", ""),
                        cover_url=item.get("cover_url", ""),
                        disc_count=item.get("disc_count", 1),
                        track_count=len(item.get("tracks", [])),
                        tracks_json=json.dumps(item.get("tracks", [])),
                        musicbrainz_release_group_id=item.get("musicbrainz_release_group_id"),
                        musicbrainz_release_id=item.get("musicbrainz_release_id"),
                        discogs_master_id=item.get("discogs_master_id"),
                        discogs_release_id=item.get("discogs_release_id"),
                        monitored=should_monitor,
                        status="wanted" if should_monitor else "unmonitored",
                    )
                    db.add(rel)
                    existing_releases.append(rel)
                    added += 1
                else:
                    changed = False
                    item_title_clean = (item.get("title") or "").strip()
                    cur_title_lower = (match.title or "").lower()
                    has_wrong_unmixed_label = (edition == "mixed") and ("unmixed" in cur_title_lower)
                    # Repair wrong "(Unmixed Tracks)" titles on Mixed editions (or align title to official MB Series)
                    if item_title_clean and (
                        has_wrong_unmixed_label
                        or (series.musicbrainz_series_id and "unmixed" not in item_title_clean.lower() and match.title != item_title_clean)
                    ):
                        slot_taken = any(
                            r.id != match.id
                            and r.edition == match.edition
                            and r.volume_number == match.volume_number
                            and r.title == item_title_clean
                            for r in existing_releases
                        )
                        if not slot_taken:
                            match.title = item_title_clean
                            changed = True
                    if not match.cover_url and item.get("cover_url"):
                        match.cover_url = item["cover_url"]
                        changed = True
                    cur_mixer_norm = (match.mixer or "").strip().lower()
                    new_mixer = (item.get("mixer") or "").strip()
                    if (
                        cur_mixer_norm in ("", "va", "v.a.", "various", "various artists")
                        and new_mixer
                        and new_mixer.lower() not in ("va", "v.a.", "various", "various artists")
                    ):
                        match.mixer = new_mixer
                        changed = True
                    if (not match.year or has_wrong_unmixed_label) and item.get("year"):
                        match.year = item["year"]
                        changed = True
                    if not match.label and item.get("label"):
                        match.label = item["label"]
                        changed = True
                    if not match.catalog_number and item.get("catalog_number"):
                        match.catalog_number = item["catalog_number"]
                        changed = True
                    if not match.musicbrainz_release_group_id and item.get("musicbrainz_release_group_id"):
                        match.musicbrainz_release_group_id = item["musicbrainz_release_group_id"]
                        changed = True
                    if not match.musicbrainz_release_id and item.get("musicbrainz_release_id"):
                        match.musicbrainz_release_id = item["musicbrainz_release_id"]
                        changed = True
                    if not match.discogs_master_id and item.get("discogs_master_id"):
                        match.discogs_master_id = item["discogs_master_id"]
                        changed = True
                    if not match.discogs_release_id and item.get("discogs_release_id"):
                        match.discogs_release_id = item["discogs_release_id"]
                        changed = True
                    if changed:
                        updated += 1

        if not series.cover_url and existing_releases:
            for rel in reversed(existing_releases):
                if rel.cover_url:
                    series.cover_url = rel.cover_url
                    break

        series.last_refreshed_at = datetime.now(timezone.utc)
        db.add(
            HistoryEvent(
                event_type="refreshed",
                series_id=series.id,
                title=f"Refreshed {series.entry_kind}: {series.title}",
                details=f"Added {added} item(s), enriched {updated} item(s).",
            )
        )
        db.commit()
        return {"added": added, "updated": updated, "total": len(existing_releases)}

    async def fetch_release_tracks(
        self,
        db: Session,
        release: Release,
        force_rematch: bool = False,
    ) -> dict[str, Any]:
        """Populate tracklist, overall mixer, AND per-disc DJs with strict volume-accurate Discogs/MB matching."""
        details: dict[str, Any] = {}

        if force_rematch:
            release.discogs_master_id = None
            release.discogs_release_id = None
            release.musicbrainz_release_group_id = None
            release.musicbrainz_release_id = None
            release.label = ""
            release.catalog_number = ""

        # Auto-resolve Discogs / MusicBrainz IDs with strict title + volume matching
        if not release.discogs_master_id and not release.discogs_release_id and not release.musicbrainz_release_group_id:
            search_q = release.title
            if release.series and normalize_text(release.series.title) not in normalize_text(release.title):
                search_q = f"{release.series.title} {release.title}"

            try:
                dg_data = await self.discogs._get("database/search", {"q": search_q, "per_page": 15})
                best_dg = _pick_best_discogs_hit(dg_data.get("results") or [], release)
                if best_dg:
                    if best_dg.get("type") == "master":
                        release.discogs_master_id = best_dg.get("master_id") or best_dg.get("id")
                    else:
                        release.discogs_release_id = best_dg.get("id")
                        if best_dg.get("master_id"):
                            release.discogs_master_id = best_dg.get("master_id")
                    cover = best_dg.get("cover_image") or ""
                    if not release.cover_url and cover and not cover.endswith("spacer.gif"):
                        release.cover_url = cover
            except Exception as exc:
                logger.debug("Auto Discogs match failed for '%s': %s", release.title, exc)

            if not release.discogs_master_id and not release.discogs_release_id:
                try:
                    mb_res = await self.mb._get("release-group", {"query": search_q, "limit": 10})
                    best_mb = _pick_best_mb_hit(mb_res.get("release-groups") or [], release)
                    if best_mb:
                        release.musicbrainz_release_group_id = best_mb.get("id")
                except Exception as exc:
                    logger.debug("Auto MusicBrainz match failed for '%s': %s", release.title, exc)

        if release.discogs_master_id or release.discogs_release_id:
            try:
                details = await self.discogs.get_release_tracks(
                    master_id=release.discogs_master_id,
                    release_id=release.discogs_release_id,
                )
            except Exception as exc:
                logger.warning("Discogs tracklist lookup failed: %s", exc)

        if not details.get("tracks") and (release.musicbrainz_release_group_id or release.musicbrainz_release_id):
            try:
                details = await self.mb.get_release_tracks(
                    release_group_id=release.musicbrainz_release_group_id,
                    release_id=release.musicbrainz_release_id,
                )
            except Exception as exc:
                logger.warning("MusicBrainz tracklist lookup failed: %s", exc)

        tracks = details.get("tracks") or []
        disc_mixers = details.get("disc_mixers") or {}
        if tracks:
            release.tracks_json = json.dumps(tracks)
            release.track_count = len(tracks)
            release.disc_count = details.get("disc_count") or release.disc_count
        if details.get("mixer") and (not release.mixer or release.mixer == "Various Artists"):
            release.mixer = details["mixer"]
        if disc_mixers:
            existing_dm = json.loads(release.disc_mixers_json or "{}")
            if not existing_dm:
                release.disc_mixers_json = json.dumps(disc_mixers)
        if details.get("label") and not release.label:
            release.label = details["label"]
        if details.get("catalog_number") and not release.catalog_number:
            release.catalog_number = details["catalog_number"]
        if details.get("musicbrainz_release_id") and not release.musicbrainz_release_id:
            release.musicbrainz_release_id = details["musicbrainz_release_id"]
        if details.get("discogs_release_id") and not release.discogs_release_id:
            release.discogs_release_id = details["discogs_release_id"]
        db.commit()
        return {
            "tracks": tracks,
            "mixer": release.mixer,
            "disc_mixers": json.loads(release.disc_mixers_json or "{}"),
            "disc_count": release.disc_count,
        }

    @staticmethod
    async def _safe_call(coro, source_name: str) -> list[dict[str, Any]]:
        try:
            return await coro
        except Exception as exc:
            logger.warning("Metadata search error from %s: %s", source_name, exc)
            return []


def _merge_release_lists(
    mb_list: list[dict[str, Any]],
    discogs_list: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    merged = [dict(item) for item in mb_list]

    for dg in discogs_list:
        dg_vol = dg.get("volume_number", "")
        dg_norm = normalize_text(dg.get("title", ""))
        matched = None
        for existing in merged:
            if dg_norm and normalize_text(existing.get("title", "")) == dg_norm:
                matched = existing
                break
            if dg_vol and existing.get("volume_number") and dg_vol == existing["volume_number"] and len(dg_vol) <= 3:
                matched = existing
                break

        if matched:
            if not matched.get("discogs_master_id"):
                matched["discogs_master_id"] = dg.get("discogs_master_id")
            if not matched.get("discogs_release_id"):
                matched["discogs_release_id"] = dg.get("discogs_release_id")
            if not matched.get("label") and dg.get("label"):
                matched["label"] = dg["label"]
            if not matched.get("catalog_number") and dg.get("catalog_number"):
                matched["catalog_number"] = dg["catalog_number"]
            if (not matched.get("mixer") or matched["mixer"] == "Various Artists") and dg.get("mixer") != "Various Artists":
                matched["mixer"] = dg["mixer"]
            if not matched.get("year") and dg.get("year"):
                matched["year"] = dg["year"]
            if dg.get("cover_url") and not matched.get("cover_url"):
                matched["cover_url"] = dg["cover_url"]
            if dg.get("has_unmixed_edition"):
                matched["has_unmixed_edition"] = True
            if dg.get("has_mixed_edition"):
                matched["has_mixed_edition"] = True
        else:
            merged.append(dict(dg))

    merged.sort(key=lambda r: (r.get("volume_sort_order", 999999.0), r.get("year") or 9999, r.get("title", "")))
    return merged


def _enrich_authoritative_mb_with_discogs(
    mb_list: list[dict[str, Any]],
    discogs_list: list[dict[str, Any]],
    series_title: str = "",
) -> list[dict[str, Any]]:
    """
    When a Series is linked to an official curated MusicBrainz Series, treat MusicBrainz as
    the authoritative list of volumes and use Discogs ONLY to enrich matching volumes
    (covers, labels, cat#, Discogs IDs, unmixed flags) — NEVER appending unrelated Discogs spin-offs!
    """
    enriched = [dict(item) for item in mb_list]
    for dg in discogs_list:
        dg_vol = dg.get("volume_number", "")
        dg_title = dg.get("title", "")
        dg_mixer = dg.get("mixer", "")
        matched = None
        for existing in enriched:
            if _titles_refer_to_same_release(
                title_a=existing.get("title", ""),
                mixer_a=existing.get("mixer", ""),
                vol_a=existing.get("volume_number", ""),
                title_b=dg_title,
                mixer_b=dg_mixer,
                vol_b=dg_vol,
                series_title=series_title,
            ):
                matched = existing
                break
        if matched:
            if not matched.get("discogs_master_id"):
                matched["discogs_master_id"] = dg.get("discogs_master_id")
            if not matched.get("discogs_release_id"):
                matched["discogs_release_id"] = dg.get("discogs_release_id")
            if not matched.get("label") and dg.get("label"):
                matched["label"] = dg["label"]
            if not matched.get("catalog_number") and dg.get("catalog_number"):
                matched["catalog_number"] = dg["catalog_number"]
            if (not matched.get("mixer") or matched["mixer"] == "Various Artists") and dg.get("mixer") != "Various Artists":
                matched["mixer"] = dg["mixer"]
            if not matched.get("year") and dg.get("year"):
                matched["year"] = dg["year"]
            if dg.get("cover_url") and not matched.get("cover_url"):
                matched["cover_url"] = dg["cover_url"]
            if dg.get("has_unmixed_edition"):
                matched["has_unmixed_edition"] = True
            if dg.get("has_mixed_edition"):
                matched["has_mixed_edition"] = True

    enriched.sort(key=lambda r: (r.get("volume_sort_order", 999999.0), r.get("year") or 9999, r.get("title", "")))
    return enriched


def _expand_series_query_from_local(
    base_query: str,
    series_title: str,
    existing_releases: list[Release],
) -> str:
    """
    If a folder on disk was named e.g. '20 Years of Anjuna' while the actual albums inside
    are titled 'Andrew Bayer Presents: 20 Years of Anjunabeats', detect the longer word-extended
    phrase ('20 Years of Anjunabeats') and automatically include it as a comma-separated query!
    """
    import re
    if not base_query:
        return ""
    parts = [p.strip() for p in base_query.split(",") if p.strip()]
    seen_norm = {normalize_text(p) for p in parts}

    seed = (series_title or parts[0]).strip()
    if len(seed) >= 6 and existing_releases:
        # Match e.g. "20 Years of Anjuna" followed by extra letters on the last word ("beats"/"deep")
        pattern = re.compile(rf"({re.escape(seed)}[a-zA-Z]{{2,14}})\b", re.IGNORECASE)
        extras: list[str] = []
        for rel in existing_releases:
            m = pattern.search(rel.title or "")
            if m:
                phrase = m.group(1).strip()
                norm_p = normalize_text(phrase)
                if norm_p and norm_p not in seen_norm:
                    seen_norm.add(norm_p)
                    extras.append(phrase)
        parts.extend(extras[:2])
    return ", ".join(parts)


def _clean_match_title(raw: str) -> str:
    """Normalize an album/folder title by removing edition tags, format tags, leading years/indices, and filler words."""
    import re
    if not raw:
        return ""
    s = raw
    # Strip bracketed edition/format/year tags
    s = re.sub(
        r"[\(\[\{]\s*(?:un[\s\-]*mixed|mixed|continuous\s+mix|dj\s+mix|dj\s+edition|extended\s+(?:mixes|versions?|edition)|full[\s\-]*length|flac|mp3|320|cd\d*|2cd|3cd|web|\d{4})[^\)\]\}]*[\)\]\}]",
        " ",
        s,
        flags=re.IGNORECASE,
    )
    # Strip leading folder year prefix like "2012 - " or "(2012) - " when followed by album title
    s = re.sub(r"^\s*[\(\[]?(?:19[6-9]\d|20[0-3]\d)[\)\]]?\s*[\-\–\—\.\)]\s+(?=\S)", " ", s)
    # Strip leading index numbers like "01 - " or "01. "
    s = re.sub(r"^\s*\d{1,3}\s*[\-\.\)]\s+", " ", s)
    # Strip filler words that vary between local tags and Discogs ("presents", "mixed by", "vol.", "volume")
    s = re.sub(r"\b(?:presents?|mixed\s+by|compiled\s+by|vol(?:ume)?s?\.?|un[\s\-]*mixed|mixed)\b", " ", s, flags=re.IGNORECASE)
    return normalize_text(s)


def _titles_refer_to_same_release(
    title_a: str,
    mixer_a: str,
    vol_a: str,
    title_b: str,
    mixer_b: str,
    vol_b: str,
    series_title: str = "",
    folder_a: str = "",
) -> bool:
    """Fuzzy-but-safe matcher that recognizes local disk albums even when folder/tag formatting differs from Discogs."""
    import re
    ca = _clean_match_title(title_a)
    cb = _clean_match_title(title_b)
    fa = _clean_match_title(folder_a) if folder_a else ""

    if ca and cb and ca == cb:
        return True
    if fa and cb and fa == cb:
        return True

    # Combine title + mixer for artist-fronted series like "Andrew Bayer Presents: 20 Years of Anjunabeats"
    combo_a = _clean_match_title(f"{mixer_a} {title_a}") if mixer_a and mixer_a.lower() != "various artists" else ca
    combo_b = _clean_match_title(f"{mixer_b} {title_b}") if mixer_b and mixer_b.lower() != "various artists" else cb
    if combo_a and combo_b and combo_a == combo_b:
        return True

    # Compare non-series distinguishing tokens (keeping single digits 1..9 so "Archive 2" NEVER collides with "Archive 3"!)
    series_toks = set(normalize_text(series_title).split()) if series_title else set()
    stop_toks = series_toks | {"the", "of", "and", "in", "by", "va", "various", "artists", "anjunabeats", "anjunadeep"}

    def _sig_tokens(text: str) -> set[str]:
        return {t for t in text.split() if (len(t) > 1 or t.isdigit()) and t not in stop_toks}

    def _dist_nums(text: str) -> set[str]:
        return {t.lstrip("0") or "0" for t in _sig_tokens(text) if t.isdigit()}

    # Hard guard: if both titles carry distinguishing numbers (e.g. "2" vs "3", or "5" vs "5 6")
    # and they disagree, NEVER treat them as the same release!
    nums_a_primary = _dist_nums(ca) or _dist_nums(fa)
    nums_b_primary = _dist_nums(cb)
    if nums_a_primary and nums_b_primary and nums_a_primary != nums_b_primary:
        return False

    for cand_a in (ca, fa, combo_a):
        if not cand_a:
            continue
        ta = _sig_tokens(cand_a)
        tb = _sig_tokens(combo_b or cb)
        if ta and tb:
            # Make sure any distinguishing numbers (not part of series name) agree!
            nums_a = {t.lstrip("0") or "0" for t in ta if t.isdigit()}
            nums_b = {t.lstrip("0") or "0" for t in tb if t.isdigit()}
            if nums_a and nums_b and nums_a != nums_b:
                continue
            inter = len(ta & tb)
            smaller = min(len(ta), len(tb))
            union = len(ta | tb)
            if smaller >= 1 and (inter / smaller >= 0.85 and inter / union >= 0.55):
                return True

    # Volume-number match ONLY when volume number is NOT a number inside series_title (e.g. "20" in "20 Years of Anjuna")
    series_nums = set(re.findall(r"\b0*(\d+)\b", series_title or ""))
    va_clean = (vol_a or "").strip().lstrip("0") or (vol_a or "").strip()
    vb_clean = (vol_b or "").strip().lstrip("0") or (vol_b or "").strip()
    if va_clean and vb_clean and va_clean == vb_clean and va_clean not in series_nums:
        # Never collide two different releases that merely share a 4-digit release year (e.g. two 2012 albums)
        if len(va_clean) == 4 and va_clean.isdigit():
            ta_year = _sig_tokens(combo_a or fa)
            tb_year = _sig_tokens(combo_b)
            if ta_year and tb_year and not (ta_year & tb_year):
                return False
        return True

    return False


def _find_existing_release(
    existing: list[Release],
    item: dict[str, Any],
    edition: str,
    series_title: str = "",
) -> Release | None:
    from pathlib import Path
    mb_rg = item.get("musicbrainz_release_group_id")
    dg_master = item.get("discogs_master_id")
    dg_rel = item.get("discogs_release_id")
    item_title = item.get("title", "")
    item_mixer = item.get("mixer", "")
    item_vol = item.get("volume_number", "")

    for rel in existing:
        if (rel.edition or "standard") != edition:
            continue
        if mb_rg and rel.musicbrainz_release_group_id == mb_rg:
            return rel
        if dg_master and rel.discogs_master_id == dg_master:
            return rel
        if dg_rel and rel.discogs_release_id == dg_rel:
            return rel
        folder_name = Path(rel.local_path).name if rel.local_path else ""
        if _titles_refer_to_same_release(
            title_a=rel.title or "",
            mixer_a=rel.mixer or "",
            vol_a=rel.volume_number or "",
            title_b=item_title,
            mixer_b=item_mixer,
            vol_b=item_vol,
            series_title=series_title,
            folder_a=folder_name,
        ):
            return rel
    return None


def _score_metadata_hit(cand_title: str, cand_year: Any, release: Release) -> int:
    """Strictly score a Discogs/MusicBrainz search hit so Part 1 NEVER matches Part 2 or Part 3."""
    import re
    norm_cand = normalize_text(cand_title)
    norm_rel = normalize_text(release.title)
    series_title = release.series.title if release.series else ""
    norm_series = normalize_text(series_title)

    # Reject if target volume number is present on release but MISSING or DIFFERENT on candidate
    target_vol = (release.volume_number or "").strip()
    if target_vol and (not release.series or release.series.entry_kind != "artist"):
        vol_unpadded = target_vol.lstrip("0") or target_vol
        rem = norm_cand.replace(norm_series, " ") if norm_series else norm_cand
        cand_nums = {m.group(1) for m in re.finditer(r"\b0*(\d{1,4})\b", rem)}
        if vol_unpadded not in cand_nums:
            return -100

    score = 0
    if norm_rel and (norm_rel == norm_cand or norm_rel in norm_cand):
        score += 60
    else:
        tokens = [t for t in norm_rel.split() if len(t) > 1]
        if tokens:
            hits = sum(1 for t in tokens if re.search(rf"\b{re.escape(t)}\b", norm_cand))
            ratio = hits / len(tokens)
            if ratio < 0.65:
                return -50
            score += int(50 * ratio)

    if release.year and cand_year:
        try:
            cy = int(str(cand_year)[:4])
            if cy == release.year:
                score += 15
            elif abs(cy - release.year) >= 3:
                score -= 10
        except ValueError:
            pass

    return score


def _pick_best_discogs_hit(hits: list[dict[str, Any]], release: Release) -> dict[str, Any] | None:
    best = None
    best_score = 25
    for h in hits:
        if h.get("type") not in ("master", "release"):
            continue
        raw_t = h.get("title", "")
        album_t = raw_t.split(" - ", 1)[1] if " - " in raw_t else raw_t
        sc = _score_metadata_hit(album_t, h.get("year"), release)
        if h.get("type") == "master":
            sc += 3
        if sc > best_score:
            best_score = sc
            best = h
    return best


def _pick_best_mb_hit(hits: list[dict[str, Any]], release: Release) -> dict[str, Any] | None:
    best = None
    best_score = 25
    for h in hits:
        sc = _score_metadata_hit(h.get("title", ""), h.get("first-release-date"), release)
        if sc > best_score:
            best_score = sc
            best = h
    return best
