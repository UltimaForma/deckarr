"""5-folder importer (Artist Albums, Series Mixed/Unmixed, Compilations) & per-disc DJ tagger."""

import json
import logging
import os
import re
import shutil
from pathlib import Path
from typing import Any, Optional

from mutagen import File as MutagenFile
from mutagen.flac import FLAC
from mutagen.id3 import COMM, ID3, TALB, TCMP, TDRC, TIT1, TPE2, TXXX
from mutagen.mp4 import MP4
from sqlalchemy.orm import Session

from app.models import HistoryEvent, Release, Series
from app.services.parser import detect_quality, score_candidate
from app.services.plex import trigger_plex_refresh_sync_best_effort
from app.utils import get_setting, sanitize_filename

logger = logging.getLogger(__name__)

AUDIO_EXTENSIONS = {".flac", ".mp3", ".m4a", ".alac", ".wav", ".ogg", ".opus", ".aiff"}
EXTRA_KEEP_EXTENSIONS = {".cue", ".log", ".jpg", ".jpeg", ".png", ".webp", ".nfo"}


def resolve_category_subfolder(db: Optional[Session], series: Series, release: Release) -> str:
    """Resolve the category subfolder under the music root (5-folder Trance layout)."""
    kind = (series.entry_kind or "series").lower()
    edition = (release.edition or "standard").lower()

    def _get(key: str, default: str) -> str:
        return get_setting(db, key, default) if db is not None else default

    if kind == "artist":
        return _get("folder_artist_albums", "Artist Albums")
    if kind == "compilation":
        return _get("folder_compilations", "Compilations")
    if edition == "unmixed":
        return _get("folder_series_unmixed", "Series (Unmixed)")
    return _get("folder_series_mixed", "Series (Mixed)")


def build_destination_path(
    series: Series,
    release: Release,
    root_folder_override: str = "",
    db: Optional[Session] = None,
) -> Path:
    """
    Render the full 5-folder destination path, e.g.:
    - Artist:      /allmusic/Trance/Artist Albums/Tiësto/2004 - Just Be
    - Mixed:       /allmusic/Trance/Series (Mixed)/In Search of Sunrise/07 - In Search of Sunrise 7 - Asia (2008)
    - Unmixed:     /allmusic/Trance/Series (Unmixed)/In Search of Sunrise/07 - In Search of Sunrise 7 - Asia (2008)
    - Compilation: /allmusic/Trance/Compilations/Trancemaster/5003 - Trancemaster 5003 (2006)
    """
    default_root = get_setting(db, "root_folder", "./music") if db is not None else "./music"
    root = Path(root_folder_override or series.root_folder or default_root)
    category_sub = resolve_category_subfolder(db, series, release)

    kind = (series.entry_kind or "series").lower()
    if kind == "artist":
        default_tpl = get_setting(db, "artist_folder_template", "{Artist}/{Year} - {Title}") if db is not None else "{Artist}/{Year} - {Title}"
        template = series.folder_template if series.folder_template and "{Artist}" in series.folder_template else default_tpl
    else:
        template = series.folder_template or "{Series}/{Volume} - {Title} ({Year})"

    edition_label = (
        "Mixed" if release.edition == "mixed"
        else ("Unmixed" if release.edition == "unmixed" else "")
    )
    tokens = {
        "Series": sanitize_filename(series.title),
        "Artist": sanitize_filename(series.title),
        "Volume": sanitize_filename(release.volume_number or "00"),
        "Title": sanitize_filename(release.title),
        "Year": str(release.year or "Unknown"),
        "Mixer": sanitize_filename(release.mixer or "Various Artists"),
        "Label": sanitize_filename(release.label or "Unknown Label"),
        "Quality": sanitize_filename(release.quality_obtained or ""),
        "Edition": edition_label,
    }

    rendered = template
    for key, val in tokens.items():
        rendered = rendered.replace("{" + key + "}", val)

    rendered = rendered.replace("()", "").replace("[]", "").replace("  ", " ").strip(" -/")
    parts = [sanitize_filename(p) for p in rendered.replace("\\", "/").split("/") if p.strip()]
    if category_sub:
        cat_path = Path(category_sub.strip())
        if cat_path.is_absolute():
            return cat_path.joinpath(*parts)
        return root.joinpath(sanitize_filename(category_sub), *parts)
    return root.joinpath(*parts)


def detect_folder_quality(folder: Path) -> tuple[str, int, int]:
    """Inspect audio files in a folder to determine format/quality, audio count, and total size."""
    audio_files = _collect_audio_files(folder)
    total_size = sum(f.stat().st_size for f in audio_files if f.exists())
    if not audio_files:
        return detect_quality(folder.name), 0, 0

    exts = {f.suffix.lower() for f in audio_files}
    if ".flac" in exts:
        try:
            sample = MutagenFile(str(audio_files[0]))
            if sample is not None and getattr(sample.info, "bits_per_sample", 16) >= 24:
                return "FLAC 24bit", len(audio_files), total_size
        except Exception:
            pass
        return "FLAC", len(audio_files), total_size
    if ".alac" in exts:
        return "ALAC", len(audio_files), total_size
    if ".wav" in exts:
        return "WAV", len(audio_files), total_size
    if ".mp3" in exts:
        try:
            sample = MutagenFile(str(audio_files[0]))
            br = getattr(sample.info, "bitrate", 0) // 1000 if sample and sample.info else 0
            if br >= 310:
                return "MP3 320", len(audio_files), total_size
            if br >= 225:
                return "MP3 V0", len(audio_files), total_size
            if br >= 180:
                return "MP3 V2", len(audio_files), total_size
        except Exception:
            pass
        return "MP3", len(audio_files), total_size
    if ".m4a" in exts:
        return "AAC 256", len(audio_files), total_size
    if ".ogg" in exts or ".opus" in exts:
        return "OGG 320", len(audio_files), total_size

    return detect_quality(folder.name), len(audio_files), total_size


def detect_disc_number(file_path: Path) -> int:
    """Detect the disc number for an audio file from parent folder name, tags, or filename."""
    # 1. Check parent folder name (e.g. CD1, CD 2, Disc 3)
    for part in (file_path.parent.name, file_path.parent.parent.name):
        m = re.search(r"\b(?:cd|disc|disk)\s*0*(\d{1,2})\b", part, re.IGNORECASE)
        if m:
            return int(m.group(1))

    # 2. Check existing audio tags (DISCNUMBER / TPOS / disk)
    try:
        audio = MutagenFile(str(file_path), easy=True)
        if audio is not None and "discnumber" in audio:
            raw = str(audio["discnumber"][0]).split("/")[0].strip()
            if raw.isdigit():
                return max(1, int(raw))
    except Exception:
        pass

    # 3. Check filename prefix like "2-01 - Track.flac" or "CD2_01.mp3"
    m_file = re.match(r"^(?:cd|disc)?0*(\d)[\-\.]0*\d{1,2}\b", file_path.name, re.IGNORECASE)
    if m_file:
        return max(1, int(m_file.group(1)))

    return 1


def resolve_album_artist(series: Series, release: Release, disc_number: int = 1) -> str:
    """
    Determine ALBUMARTIST tag for a track:
    - Artist studio albums: always the Artist name.
    - mixer_per_disc (default): DJ credited for this specific disc -> single release mixer -> Various Artists.
    - mixer: single release mixer -> Various Artists.
    - series_name: Series title.
    - various_artists: Various Artists.
    """
    if (series.entry_kind or "series") == "artist":
        return series.title

    mode = series.plex_album_artist_mode or "mixer_per_disc"
    if mode == "series_name":
        return series.title
    if mode == "various_artists":
        return "Various Artists"

    disc_mixers: dict[str, str] = {}
    try:
        disc_mixers = json.loads(release.disc_mixers_json or "{}")
    except Exception:
        disc_mixers = {}

    if mode == "mixer_per_disc":
        per_disc = (disc_mixers.get(str(disc_number)) or "").strip()
        if per_disc:
            return per_disc
        # If release.mixer lists multiple comma-separated DJs matching disc_number, pick the right one
        raw_mixer = (release.mixer or "").strip()
        if raw_mixer and raw_mixer.lower() not in {"various artists", "various", "va"}:
            parts = [p.strip() for p in re.split(r"[,;/]+", raw_mixer) if p.strip()]
            if len(parts) > 1 and 1 <= disc_number <= len(parts):
                return parts[disc_number - 1]
            return raw_mixer
        return "Various Artists"

    if mode == "mixer":
        if release.mixer and release.mixer.lower() not in {"various artists", "various", "va"}:
            return release.mixer
        return "Various Artists"

    return "Various Artists"


def tag_audio_file(
    file_path: Path,
    series: Series,
    release: Release,
    append_edition_to_album: bool = True,
) -> None:
    """Write compilation / per-disc DJ / artist tags while preserving individual track artists."""
    disc_num = detect_disc_number(file_path)
    album_artist = resolve_album_artist(series, release, disc_number=disc_num)
    is_artist_album = (series.entry_kind or "series") == "artist"

    album_name = release.title
    if append_edition_to_album and not is_artist_album:
        if release.edition == "mixed" and "(mixed)" not in album_name.lower():
            album_name = f"{album_name} (Mixed)"
        elif release.edition == "unmixed" and "(unmixed)" not in album_name.lower():
            album_name = f"{album_name} (Unmixed)"

    year_str = str(release.year) if release.year else ""
    comp_flag = "0" if is_artist_album else "1"
    mixer_note = (
        f"Artist Album: {series.title}"
        if is_artist_album
        else (
            f"Series: {series.title} | Disc {disc_num} Mixed by {album_artist}"
            if album_artist.lower() not in {"various artists", series.title.lower()}
            else f"Series: {series.title}"
        )
    )

    ext = file_path.suffix.lower()
    try:
        if ext == ".flac":
            audio = FLAC(str(file_path))
            audio["ALBUMARTIST"] = [album_artist]
            audio["ALBUM"] = [album_name]
            audio["COMPILATION"] = [comp_flag]
            if not is_artist_album:
                audio["GROUPING"] = [series.title]
                audio["SERIES"] = [series.title]
                if release.volume_number:
                    audio["SERIESPART"] = [release.volume_number]
                if album_artist.lower() != "various artists":
                    audio["MIXARTIST"] = [album_artist]
            if year_str:
                audio["DATE"] = [year_str]
            audio["COMMENT"] = [mixer_note]
            audio.save()

        elif ext == ".mp3":
            try:
                tags = ID3(str(file_path))
            except Exception:
                tags = ID3()
            tags.delall("TPE2")
            tags.add(TPE2(encoding=3, text=[album_artist]))
            tags.delall("TALB")
            tags.add(TALB(encoding=3, text=[album_name]))
            tags.delall("TCMP")
            tags.add(TCMP(encoding=3, text=[comp_flag]))
            if not is_artist_album:
                tags.delall("TIT1")
                tags.add(TIT1(encoding=3, text=[series.title]))
                tags.add(TXXX(encoding=3, desc="SERIES", text=[series.title]))
                if release.volume_number:
                    tags.add(TXXX(encoding=3, desc="SERIESPART", text=[release.volume_number]))
                if album_artist.lower() != "various artists":
                    tags.add(TXXX(encoding=3, desc="MIXARTIST", text=[album_artist]))
            if year_str:
                tags.delall("TDRC")
                tags.add(TDRC(encoding=3, text=[year_str]))
            tags.add(COMM(encoding=3, lang="eng", desc="Compilarr", text=[mixer_note]))
            tags.save(str(file_path))

        elif ext in {".m4a", ".alac"}:
            mp4 = MP4(str(file_path))
            mp4["aART"] = [album_artist]
            mp4["\xa9alb"] = [album_name]
            mp4["cpil"] = not is_artist_album
            if not is_artist_album:
                mp4["\xa9grp"] = [series.title]
            if year_str:
                mp4["\xa9day"] = [year_str]
            mp4["\xa9cmt"] = [mixer_note]
            mp4.save()

        else:
            generic = MutagenFile(str(file_path), easy=True)
            if generic is not None:
                generic["albumartist"] = [album_artist]
                generic["album"] = [album_name]
                if year_str:
                    generic["date"] = [year_str]
                generic.save()
    except Exception as exc:
        logger.warning("Failed to tag %s: %s", file_path, exc)


def import_release_folder(
    db: Session,
    source_path: str | Path,
    release: Release,
    import_mode: Optional[str] = None,
) -> dict[str, Any]:
    """Import a downloaded/existing album folder into the 5-folder library structure and apply tags."""
    src = Path(source_path)
    if not src.exists():
        raise FileNotFoundError(f"Source path does not exist: {src}")

    series: Series = release.series
    mode = (import_mode or get_setting(db, "import_mode", "move")).lower()
    write_tags = get_setting(db, "write_tags", "true").lower() == "true"
    append_edition = get_setting(db, "append_edition_to_album_tag", "true").lower() == "true"

    if src.is_file():
        audio_files = [src] if src.suffix.lower() in AUDIO_EXTENSIONS else []
        extra_files = []
        quality = detect_quality(src.name)
    else:
        audio_files = _collect_audio_files(src)
        extra_files = _collect_extra_files(src)
        quality, _, _ = detect_folder_quality(src)

    if not audio_files:
        raise ValueError(f"No supported audio files found in {src}")

    release.quality_obtained = quality
    dest_dir = build_destination_path(series, release, db=db)
    dest_dir.mkdir(parents=True, exist_ok=True)

    imported_count = 0
    for f in audio_files + extra_files:
        if src.is_dir():
            rel_sub = f.relative_to(src)
            target = dest_dir / rel_sub
        else:
            target = dest_dir / f.name
        target.parent.mkdir(parents=True, exist_ok=True)

        if target.resolve() != f.resolve():
            _transfer_file(f, target, mode)

        if f.suffix.lower() in AUDIO_EXTENSIONS:
            imported_count += 1
            if write_tags and mode != "hardlink":
                tag_audio_file(target, series, release, append_edition_to_album=append_edition)
            elif write_tags and mode == "hardlink":
                logger.info("Skipping in-place tag write on hardlinked file %s", target.name)

    # Clean up empty source directory after Move
    if mode == "move" and src.is_dir():
        try:
            if not _collect_audio_files(src):
                shutil.rmtree(src, ignore_errors=True)
        except Exception:
            pass

    release.status = "imported"
    release.local_path = str(dest_dir)
    release.quality_obtained = quality
    release.track_count = imported_count
    if not release.cover_url:
        try:
            from app.services.library_scanner import _find_local_cover_url
            local_cov = _find_local_cover_url(dest_dir)
            if local_cov:
                release.cover_url = local_cov
                if not series.cover_url:
                    series.cover_url = local_cov
        except Exception:
            pass
    db.add(
        HistoryEvent(
            event_type="imported",
            series_id=series.id,
            release_id=release.id,
            title=f"Imported {release.title}" + (f" ({release.edition})" if release.edition != "standard" else ""),
            details=f"{imported_count} audio file(s) [{quality}] → {dest_dir}",
        )
    )
    db.commit()
    trigger_plex_refresh_sync_best_effort(db)

    return {
        "ok": True,
        "imported_files": imported_count,
        "quality": quality,
        "destination": str(dest_dir),
    }


def scan_directory_for_imports(db: Session, scan_root: str | Path) -> list[dict[str, Any]]:
    """Scan a directory for audio folders and propose the best matching Series/Artist Release."""
    root = Path(scan_root)
    if not root.exists() or not root.is_dir():
        return []

    candidate_dirs = _find_album_directories(root)
    all_series = db.query(Series).all()
    all_releases = db.query(Release).all()
    series_by_id = {s.id: s for s in all_series}

    proposals: list[dict[str, Any]] = []
    for folder in candidate_dirs:
        quality, audio_count, total_size = detect_folder_quality(folder)
        if audio_count == 0:
            continue

        best_score = 0
        best_rel: Optional[Release] = None
        hint_name = f"{folder.parent.name} {folder.name}" if folder.parent != root else folder.name

        for rel in all_releases:
            ser = series_by_id.get(rel.series_id)
            if not ser:
                continue
            scored = score_candidate(
                candidate_title=hint_name,
                series=ser,
                release=rel,
                profile=None,
                size_bytes=total_size,
                protocol="local",
            )
            if not scored.rejected and scored.score > best_score:
                best_score = scored.score
                best_rel = rel

        matched_label = ""
        if best_rel:
            matched_label = best_rel.title + (f" [{best_rel.edition}]" if best_rel.edition != "standard" else "")

        proposals.append({
            "folder_path": str(folder),
            "folder_name": folder.name,
            "audio_file_count": audio_count,
            "detected_quality": quality,
            "total_size_bytes": total_size,
            "matched_series_id": best_rel.series_id if best_rel else None,
            "matched_series_title": series_by_id[best_rel.series_id].title if best_rel else "",
            "matched_release_id": best_rel.id if best_rel else None,
            "matched_release_title": matched_label,
            "match_score": best_score,
        })

    proposals.sort(key=lambda p: (p["match_score"], p["folder_name"]), reverse=True)
    return proposals


def _collect_audio_files(folder: Path) -> list[Path]:
    return sorted(
        p for p in folder.rglob("*")
        if p.is_file() and p.suffix.lower() in AUDIO_EXTENSIONS
    )


def _collect_extra_files(folder: Path) -> list[Path]:
    return sorted(
        p for p in folder.rglob("*")
        if p.is_file() and p.suffix.lower() in EXTRA_KEEP_EXTENSIONS
    )


def _find_album_directories(root: Path) -> list[Path]:
    dirs_with_audio: set[Path] = set()
    for p in root.rglob("*"):
        if p.is_file() and p.suffix.lower() in AUDIO_EXTENSIONS:
            parent = p.parent
            if parent != root and parent.name.lower().replace(" ", "") in {"cd1", "cd2", "cd3", "cd4", "disc1", "disc2", "disc3", "disc4"}:
                dirs_with_audio.add(parent.parent)
            else:
                dirs_with_audio.add(parent)
    return sorted(dirs_with_audio)


def _transfer_file(src: Path, dst: Path, mode: str) -> None:
    if dst.exists():
        dst.unlink()
    if mode == "move":
        shutil.move(str(src), str(dst))
    elif mode == "hardlink":
        try:
            os.link(src, dst)
        except OSError:
            shutil.copy2(str(src), str(dst))
    else:
        shutil.copy2(str(src), str(dst))
