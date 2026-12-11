"""Disk library scanner: imports existing folders from Artist Albums, Series (Mixed/Unmixed), and Compilations."""

import json
import logging
import re
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

from mutagen import File as MutagenFile
from sqlalchemy.orm import Session

from app.models import HistoryEvent, Release, Series
from app.routers.filesystem import resolve_library_folder
from app.services.importer import AUDIO_EXTENSIONS, _collect_audio_files, detect_disc_number, detect_folder_quality
from app.utils import (
    extract_year,
    get_setting,
    normalize_text,
    parse_volume_number,
    slugify,
    sort_title,
)

logger = logging.getLogger(__name__)

COVER_FILENAMES = ("cover.jpg", "cover.jpeg", "cover.png", "folder.jpg", "folder.jpeg", "folder.png", "front.jpg", "front.png")
_DISC_DIR_RE = re.compile(r"^(?:cd|disc|disk)\s*0*\d{1,2}\b", re.IGNORECASE)


def _is_disc_subfolder(name: str) -> bool:
    return bool(_DISC_DIR_RE.match((name or "").strip()))


def _find_local_cover_url(folder: Path) -> str:
    """Look for cover.jpg / folder.jpg / front.jpg inside an album or series folder."""
    try:
        entries = list(folder.iterdir())
    except Exception:
        return ""
    lower_map = {e.name.lower(): e for e in entries if e.is_file()}
    for cname in COVER_FILENAMES:
        if cname in lower_map:
            return f"/api/image/local?path={quote(str(lower_map[cname]), safe='')}"
    for e in entries:
        if e.is_file() and e.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
            return f"/api/image/local?path={quote(str(e), safe='')}"
    return ""


def _has_direct_audio_or_discs(folder: Path) -> bool:
    """True if `folder` directly contains audio files or only CD1/CD2 disc subfolders."""
    try:
        children = list(folder.iterdir())
    except Exception:
        return False
    for ch in children:
        if ch.is_file() and ch.suffix.lower() in AUDIO_EXTENSIONS:
            return True
    sub_dirs = [ch for ch in children if ch.is_dir()]
    if sub_dirs and all(_is_disc_subfolder(d.name) for d in sub_dirs):
        return any(_collect_audio_files(d) for d in sub_dirs)
    return False


def _read_folder_sample_tags(folder: Path) -> dict[str, Any]:
    """Read album, albumartist, year, disc_count from a sample audio file in the folder."""
    audio_files = _collect_audio_files(folder)
    if not audio_files:
        return {}
    info: dict[str, Any] = {"track_count": len(audio_files), "disc_count": 1}
    try:
        sample = MutagenFile(str(audio_files[0]), easy=True)
        if sample is not None:
            info["album"] = (sample.get("album") or [""])[0].strip()
            info["albumartist"] = (sample.get("albumartist") or sample.get("artist") or [""])[0].strip()
            raw_date = (sample.get("date") or [""])[0].strip()
            info["year"] = extract_year(raw_date)
    except Exception:
        pass
    # Detect real disc count across subfolders AND audio file tags
    max_disc = 1
    try:
        disc_dirs = [d for d in folder.iterdir() if d.is_dir() and _is_disc_subfolder(d.name)]
        if len(disc_dirs) > 1:
            max_disc = len(disc_dirs)
        for sample_f in (audio_files[0], audio_files[-1]):
            max_disc = max(max_disc, detect_disc_number(sample_f))
    except Exception:
        pass
    info["disc_count"] = max_disc
    return info


def _get_or_create_series(
    db: Session,
    title: str,
    entry_kind: str,
    root_folder: str,
    cover_url: str = "",
    discovered_edition: str = "standard",
) -> tuple[Series, bool]:
    """Find an existing Series/Artist/Compilation by normalized title + entry_kind, or create it."""
    norm_target = normalize_text(title)
    existing = db.query(Series).filter(Series.entry_kind == entry_kind).all()
    for s in existing:
        if normalize_text(s.title) == norm_target:
            if not s.cover_url and cover_url:
                s.cover_url = cover_url
            # If user has folders in BOTH Series (Mixed) and Series (Unmixed), automatically enable 'both'
            if entry_kind == "series" and discovered_edition in ("mixed", "unmixed"):
                cur_ed = (s.edition_mode or "").lower()
                if (cur_ed == "mixed" and discovered_edition == "unmixed") or (cur_ed == "unmixed" and discovered_edition == "mixed"):
                    s.edition_mode = "both"
            return s, False

    base_slug = slugify(title)
    slug = base_slug
    counter = 2
    while db.query(Series).filter(Series.slug == slug).first() is not None:
        slug = f"{base_slug}-{counter}"
        counter += 1

    # Respect the actual folder where the series lives on disk (don't blindly force 'both' for Mixed-only series!)
    if entry_kind == "series":
        if discovered_edition in ("mixed", "unmixed"):
            ed_mode = discovered_edition
        else:
            ed_mode = get_setting(db, "default_series_edition_mode", "mixed")
    else:
        ed_mode = "any"
    tpl = (
        get_setting(db, "artist_folder_template", "{Artist}/{Year} - {Title}")
        if entry_kind == "artist"
        else get_setting(db, "folder_template", "{Series}/{Volume} - {Title} ({Year})")
    )
    series = Series(
        title=title.strip(),
        sort_title=sort_title(title),
        slug=slug,
        description=f"Imported from disk ({entry_kind})",
        cover_url=cover_url,
        genres="[]",
        entry_kind=entry_kind,
        edition_mode=ed_mode,
        series_type="album" if entry_kind == "artist" else ("dj_mix" if entry_kind == "series" else "compilation"),
        discogs_query=title.strip(),
        monitored=True,
        auto_search=True,
        quality_profile_id=1,
        root_folder=root_folder,
        folder_template=tpl,
        plex_album_artist_mode=get_setting(db, "plex_album_artist_mode", "mixer_per_disc"),
    )
    db.add(series)
    db.flush()
    return series, True


def _merge_metadata_from_duplicate(target: Release, dup: Release) -> None:
    """Copy Discogs/MusicBrainz IDs, artwork, label, catalog, mixer, and tracklist from a duplicate wanted row onto an owned release."""
    if not target.discogs_master_id and dup.discogs_master_id:
        target.discogs_master_id = dup.discogs_master_id
    if not target.discogs_release_id and dup.discogs_release_id:
        target.discogs_release_id = dup.discogs_release_id
    if not target.musicbrainz_release_group_id and dup.musicbrainz_release_group_id:
        target.musicbrainz_release_group_id = dup.musicbrainz_release_group_id
    if not target.musicbrainz_release_id and dup.musicbrainz_release_id:
        target.musicbrainz_release_id = dup.musicbrainz_release_id
    if not target.cover_url and dup.cover_url:
        target.cover_url = dup.cover_url
    if not target.label and dup.label:
        target.label = dup.label
    if not target.catalog_number and dup.catalog_number:
        target.catalog_number = dup.catalog_number
    if (not target.mixer or target.mixer == "Various Artists") and dup.mixer and dup.mixer != "Various Artists":
        target.mixer = dup.mixer
    if (not target.tracks_json or target.tracks_json == "[]") and dup.tracks_json and dup.tracks_json != "[]":
        target.tracks_json = dup.tracks_json


def _ensure_unique_release_slot(
    db: Session,
    series_id: int,
    edition: str,
    desired_title: str,
    desired_vol: str,
    fallback_title: str,
    target: Optional[Release] = None,
) -> tuple[str, str]:
    """
    Guarantee (series_id, title, volume_number, edition) never violates SQLite's
    UniqueConstraint('uq_series_release_title_vol_ed'):
    - If an unowned wanted/unmonitored row occupies the exact slot, merge its metadata
      onto `target` and delete that duplicate BEFORE mutating or inserting.
    - If another live imported folder occupies the slot (e.g. duplicate ID3 album tags),
      disambiguate cleanly using `fallback_title` (the unique folder name).
    """
    q = db.query(Release).filter(
        Release.series_id == series_id,
        Release.edition == edition,
        Release.title == desired_title,
        Release.volume_number == desired_vol,
    )
    if target is not None and target.id is not None:
        q = q.filter(Release.id != target.id)
    clash = q.first()
    if clash is None:
        return desired_title, desired_vol

    if not clash.local_path or clash.status in ("wanted", "unmonitored", "searching"):
        if target is not None:
            _merge_metadata_from_duplicate(target, clash)
        db.delete(clash)
        db.flush()
        return desired_title, desired_vol

    alt_title = fallback_title or desired_title
    if alt_title == desired_title:
        alt_title = f"{desired_title} [{desired_vol or 'alt'}]"
    for idx in range(1, 50):
        cand = alt_title if idx == 1 else f"{alt_title} ({idx})"
        q_alt = db.query(Release).filter(
            Release.series_id == series_id,
            Release.edition == edition,
            Release.title == cand,
            Release.volume_number == desired_vol,
        )
        if target is not None and target.id is not None:
            q_alt = q_alt.filter(Release.id != target.id)
        if q_alt.first() is None:
            return cand, desired_vol
    return f"{alt_title} ({abs(hash(fallback_title)) % 10000})", desired_vol


def _upsert_imported_release(
    db: Session,
    series: Series,
    album_dir: Path,
    edition: str,
) -> bool:
    """Create or update an imported Release row for a folder on disk. Returns True if newly added."""
    quality, audio_count, _total_size = detect_folder_quality(album_dir)
    if audio_count == 0:
        return False

    tags = _read_folder_sample_tags(album_dir)
    raw_name = album_dir.name
    album_title = tags.get("album") or raw_name
    year = tags.get("year") or extract_year(raw_name)
    cover_url = _find_local_cover_url(album_dir)

    if series.entry_kind == "artist":
        vol_str = str(year) if year else ""
        vol_sort = float(year) if year else 999999.0
        mixer = series.title
        rel_type = "Album"
    else:
        vol_str, vol_sort = parse_volume_number(
            title=raw_name,
            series_title=series.title,
            year=year,
        )
        if not vol_str:
            vol_str, vol_sort = parse_volume_number(
                title=album_title,
                series_title=series.title,
                year=year,
            )
        mixer = tags.get("albumartist") or "Various Artists"
        rel_type = "DJ-mix" if series.entry_kind == "series" else "Compilation"

    # Match safely in 2 passes so two distinct album folders on disk NEVER overwrite each other!
    from app.services.metadata.aggregator import _titles_refer_to_same_release

    existing_rels = db.query(Release).filter(Release.series_id == series.id, Release.edition == edition).all()
    norm_album = normalize_text(album_title)
    norm_folder = normalize_text(raw_name)
    matched: Optional[Release] = None
    matched_by_path = False

    # Pass 1: exact local_path match (same folder on disk)
    for rel in existing_rels:
        if rel.local_path and Path(rel.local_path) == album_dir:
            matched = rel
            matched_by_path = True
            break

    # Pass 2: match ONLY unclaimed rows (wanted/unmonitored or rows whose old folder no longer exists on disk)
    if matched is None:
        for rel in existing_rels:
            if rel.local_path and Path(rel.local_path) != album_dir and Path(rel.local_path).exists():
                continue
            if normalize_text(rel.title) in (norm_album, norm_folder):
                matched = rel
                break
            if _titles_refer_to_same_release(
                title_a=album_title,
                mixer_a=mixer,
                vol_a=vol_str,
                title_b=rel.title or "",
                mixer_b=rel.mixer or "",
                vol_b=rel.volume_number or "",
                series_title=series.title,
                folder_a=raw_name,
            ):
                matched = rel
                break

    if matched is not None:
        matched.status = "imported"
        matched.local_path = str(album_dir)
        matched.quality_obtained = quality
        matched.track_count = audio_count
        matched.disc_count = max(matched.disc_count or 1, tags.get("disc_count", 1))
        # Repair wrong volume numbers (e.g. old bug where leading folder year "2012" was saved as volume)
        # AND repair corrupted title + mismatched Discogs/MB metadata when an older scan collided two folders
        # (e.g. Archive 3's folder ended up wearing Archive 2's title & PLATMULP15 Discogs ID)!
        new_vol = vol_str if vol_str else (matched.volume_number or "")
        new_title = matched.title or album_title
        if matched_by_path and album_title:
            title_matches_disk = _titles_refer_to_same_release(
                title_a=album_title,
                mixer_a=mixer,
                vol_a=new_vol,
                title_b=matched.title or "",
                mixer_b=matched.mixer or "",
                vol_b=new_vol,
                series_title=series.title,
                folder_a=raw_name,
            )
            if not title_matches_disk:
                new_title = album_title
                matched.discogs_master_id = None
                matched.discogs_release_id = None
                matched.musicbrainz_release_group_id = None
                matched.musicbrainz_release_id = None
                matched.catalog_number = ""
                matched.tracks_json = "[]"
                if cover_url:
                    matched.cover_url = cover_url
            elif not matched.discogs_release_id and not matched.musicbrainz_release_group_id:
                new_title = album_title

        safe_title, safe_vol = _ensure_unique_release_slot(
            db,
            series_id=series.id,
            edition=edition,
            desired_title=new_title,
            desired_vol=new_vol,
            fallback_title=raw_name,
            target=matched,
        )
        matched.title = safe_title
        if vol_str:
            matched.volume_number = safe_vol
            matched.volume_sort_order = vol_sort
        if not matched.cover_url and cover_url:
            matched.cover_url = cover_url
        if not matched.year and year:
            matched.year = year
        if cover_url and not series.cover_url:
            series.cover_url = cover_url
        db.flush()
        target_rel = matched
        newly_added = False
    else:
        safe_title, safe_vol = _ensure_unique_release_slot(
            db,
            series_id=series.id,
            edition=edition,
            desired_title=album_title,
            desired_vol=vol_str,
            fallback_title=raw_name,
            target=None,
        )
        rel = Release(
            series_id=series.id,
            volume_number=safe_vol,
            volume_sort_order=vol_sort,
            edition=edition,
            title=safe_title,
            mixer=mixer,
            disc_mixers_json="{}",
            release_date=str(year) if year else "",
            year=year,
            release_type=rel_type,
            cover_url=cover_url,
            disc_count=tags.get("disc_count", 1),
            track_count=audio_count,
            tracks_json="[]",
            monitored=True,
            status="imported",
            quality_obtained=quality,
            local_path=str(album_dir),
        )
        db.add(rel)
        if cover_url and not series.cover_url:
            series.cover_url = cover_url
        db.flush()
        target_rel = rel
        newly_added = True

    # Pass 3: Query fresh unowned wanted/unmonitored rows and auto-merge duplicates for this exact album
    fresh_others = (
        db.query(Release)
        .filter(
            Release.series_id == series.id,
            Release.edition == edition,
            Release.id != target_rel.id,
            Release.status.in_(["wanted", "unmonitored", "searching"]),
        )
        .all()
    )
    for other in fresh_others:
        if other.local_path:
            continue
        if _titles_refer_to_same_release(
            title_a=target_rel.title or "",
            mixer_a=target_rel.mixer or "",
            vol_a=target_rel.volume_number or "",
            title_b=other.title or "",
            mixer_b=other.mixer or "",
            vol_b=other.volume_number or "",
            series_title=series.title,
            folder_a=raw_name,
        ):
            _merge_metadata_from_duplicate(target_rel, other)
            db.delete(other)
            db.flush()

    return newly_added


def _scan_category_root(
    db: Session,
    category_dir: Path,
    entry_kind: str,
    edition: str,
    root_folder: str,
) -> dict[str, int]:
    """Scan one of the 4 album folders (Artist Albums, Series (Mixed), Series (Unmixed), Compilations)."""
    stats = {"series_added": 0, "releases_added": 0, "releases_updated": 0}
    if not category_dir.exists() or not category_dir.is_dir():
        return stats

    try:
        top_dirs = sorted((d for d in category_dir.iterdir() if d.is_dir() and not d.name.startswith(".")), key=lambda d: d.name.lower())
    except PermissionError:
        logger.warning("Permission denied scanning %s", category_dir)
        return stats

    for top_dir in top_dirs:
        if _has_direct_audio_or_discs(top_dir):
            # Single-level album directly inside category folder (e.g. Compilations/Trancemaster 5003)
            series_name = top_dir.name
            cover = _find_local_cover_url(top_dir)
            series, created = _get_or_create_series(
                db, series_name, entry_kind, root_folder, cover_url=cover, discovered_edition=edition
            )
            if created:
                stats["series_added"] += 1
            if _upsert_imported_release(db, series, top_dir, edition):
                stats["releases_added"] += 1
            else:
                stats["releases_updated"] += 1
        else:
            # Standard 2-level layout: Category/<Series or Artist>/<Album or Volume>
            sub_dirs = sorted((d for d in top_dir.iterdir() if d.is_dir() and not d.name.startswith(".")), key=lambda d: d.name.lower())
            album_dirs = [d for d in sub_dirs if _collect_audio_files(d)]
            if not album_dirs:
                continue
            series_cover = _find_local_cover_url(top_dir)
            series, created = _get_or_create_series(
                db, top_dir.name, entry_kind, root_folder, cover_url=series_cover, discovered_edition=edition
            )
            if created:
                stats["series_added"] += 1
            for alb_dir in album_dirs:
                if _upsert_imported_release(db, series, alb_dir, edition):
                    stats["releases_added"] += 1
                else:
                    stats["releases_updated"] += 1

    return stats


def scan_existing_library(db: Session, scope: str = "all") -> dict[str, Any]:
    """
    Scan existing folders on disk and import them into Compilarr's database.
    scope: 'all' | 'artist' | 'series_mixed' | 'series_unmixed' | 'compilation'
    """
    root = get_setting(db, "root_folder", "/allmusic")

    targets = [
        ("artist", resolve_library_folder(root, get_setting(db, "folder_artist_albums", "Artist Albums"), "Artist Albums"), "artist", "standard"),
        ("series_mixed", resolve_library_folder(root, get_setting(db, "folder_series_mixed", "Series (Mixed)"), "Series (Mixed)"), "series", "mixed"),
        ("series_unmixed", resolve_library_folder(root, get_setting(db, "folder_series_unmixed", "Series (Unmixed)"), "Series (Unmixed)"), "series", "unmixed"),
        ("compilation", resolve_library_folder(root, get_setting(db, "folder_compilations", "Compilations"), "Compilations"), "compilation", "standard"),
    ]

    total_series_added = 0
    total_releases_added = 0
    total_releases_updated = 0
    per_folder: dict[str, Any] = {}

    for key, path, kind, edition in targets:
        if scope != "all" and scope != key:
            continue
        res = _scan_category_root(db, path, kind, edition, root)
        per_folder[key] = {"path": str(path), **res}
        total_series_added += res["series_added"]
        total_releases_added += res["releases_added"]
        total_releases_updated += res["releases_updated"]

    db.add(
        HistoryEvent(
            event_type="refreshed",
            title=f"Scanned existing library ({scope})",
            details=f"Added {total_series_added} series/artists, {total_releases_added} new releases, updated {total_releases_updated}.",
        )
    )
    db.commit()

    return {
        "ok": True,
        "scope": scope,
        "series_added": total_series_added,
        "releases_added": total_releases_added,
        "releases_updated": total_releases_updated,
        "details": per_folder,
    }
