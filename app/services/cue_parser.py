"""CUE sheet parser for continuous DJ-mix FLAC/MP3 albums (enables gapless chapter skipping on waveform)."""

import logging
import re
from pathlib import Path
from typing import Any, Optional

from app.services.importer import AUDIO_EXTENSIONS, _collect_audio_files

logger = logging.getLogger(__name__)

_FILE_RE = re.compile(r'^\s*FILE\s+(?:"([^"]+)"|(\S+))\s+', re.IGNORECASE)
_TRACK_RE = re.compile(r"^\s*TRACK\s+(\d+)\s+AUDIO", re.IGNORECASE)
_TITLE_RE = re.compile(r'^\s*TITLE\s+(?:"([^"]*)"|(.+))$', re.IGNORECASE)
_PERF_RE = re.compile(r'^\s*PERFORMER\s+(?:"([^"]*)"|(.+))$', re.IGNORECASE)
_INDEX01_RE = re.compile(r"^\s*INDEX\s+01\s+(\d+):(\d+):(\d+)", re.IGNORECASE)


def parse_cue_file(cue_path: Path) -> dict[str, Any]:
    """Parse a .cue sheet into ordered chapters with exact start seconds."""
    raw_text = ""
    for enc in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            raw_text = cue_path.read_text(encoding=enc)
            break
        except UnicodeDecodeError:
            continue

    album_title = ""
    album_performer = ""
    referenced_file = ""
    tracks: list[dict[str, Any]] = []
    current_track: Optional[dict[str, Any]] = None

    for line in raw_text.splitlines():
        m_file = _FILE_RE.match(line)
        if m_file:
            referenced_file = (m_file.group(1) or m_file.group(2) or "").strip()
            continue

        m_track = _TRACK_RE.match(line)
        if m_track:
            if current_track is not None:
                tracks.append(current_track)
            current_track = {
                "number": m_track.group(1).lstrip("0") or "0",
                "artist": "",
                "title": "",
                "start_sec": 0.0,
                "referenced_file": referenced_file,
            }
            continue

        m_title = _TITLE_RE.match(line)
        if m_title:
            val = (m_title.group(1) if m_title.group(1) is not None else m_title.group(2) or "").strip()
            if current_track is None:
                album_title = val
            else:
                current_track["title"] = val
            continue

        m_perf = _PERF_RE.match(line)
        if m_perf:
            val = (m_perf.group(1) if m_perf.group(1) is not None else m_perf.group(2) or "").strip()
            if current_track is None:
                album_performer = val
            else:
                current_track["artist"] = val
            continue

        m_idx = _INDEX01_RE.match(line)
        if m_idx and current_track is not None:
            mins = int(m_idx.group(1))
            secs = int(m_idx.group(2))
            frames = int(m_idx.group(3))  # 75 frames per second on audio CD
            current_track["start_sec"] = round(mins * 60.0 + secs + frames / 75.0, 2)

    if current_track is not None:
        tracks.append(current_track)

    # Resolve referenced audio file in same directory
    audio_path = _resolve_cue_audio_file(cue_path, referenced_file)

    # Compute chapter durations between consecutive tracks
    for i, tr in enumerate(tracks):
        if not tr["artist"]:
            tr["artist"] = album_performer or "Various Artists"
        if i + 1 < len(tracks):
            tr["duration_sec"] = max(0.0, round(tracks[i + 1]["start_sec"] - tr["start_sec"], 1))
        else:
            tr["duration_sec"] = 0.0
        tr["audio_file_path"] = str(audio_path) if audio_path else ""

    return {
        "cue_path": str(cue_path),
        "cue_name": cue_path.name,
        "album_title": album_title,
        "album_performer": album_performer,
        "audio_file_path": str(audio_path) if audio_path else "",
        "audio_file_name": audio_path.name if audio_path else referenced_file,
        "tracks": tracks,
    }


def find_cue_sheets_in_folder(folder: Path) -> list[dict[str, Any]]:
    """Find and parse all .cue files inside a release folder (including CD1/CD2 subfolders)."""
    if not folder.exists() or not folder.is_dir():
        return []
    cue_files = sorted(p for p in folder.rglob("*") if p.is_file() and p.suffix.lower() == ".cue")
    parsed: list[dict[str, Any]] = []
    for cf in cue_files:
        try:
            data = parse_cue_file(cf)
            if data["tracks"] and data["audio_file_path"]:
                parsed.append(data)
        except Exception as exc:
            logger.debug("Failed parsing CUE %s: %s", cf, exc)
    return parsed


def find_cue_for_audio_file(audio_path: Path) -> Optional[dict[str, Any]]:
    """Find a matching .cue sheet for a specific continuous mix audio file."""
    parent = audio_path.parent
    if not parent.exists():
        return None

    # 1. Exact stem match (e.g. mix.flac -> mix.cue)
    direct = audio_path.with_suffix(".cue")
    if direct.exists():
        data = parse_cue_file(direct)
        if data["tracks"]:
            data["audio_file_path"] = str(audio_path)
            for t in data["tracks"]:
                t["audio_file_path"] = str(audio_path)
            return data

    # 2. Any .cue in the same directory pointing to this audio file
    for cf in sorted(parent.glob("*.cue")):
        try:
            data = parse_cue_file(cf)
            if data["audio_file_path"] and Path(data["audio_file_path"]).resolve() == audio_path.resolve():
                return data
        except Exception:
            continue

    return None


def _resolve_cue_audio_file(cue_path: Path, referenced_file: str) -> Optional[Path]:
    parent = cue_path.parent
    if referenced_file:
        ref_name = Path(referenced_file.replace("\\", "/")).name
        direct = parent / ref_name
        if direct.exists() and direct.suffix.lower() in AUDIO_EXTENSIONS:
            return direct
        # Often .cue references "CDImage.wav" while the actual file was encoded to "CDImage.flac"
        ref_stem = Path(ref_name).stem.lower()
        for p in parent.iterdir():
            if p.is_file() and p.suffix.lower() in AUDIO_EXTENSIONS and p.stem.lower() == ref_stem:
                return p

    # Fallback: same stem as .cue file
    cue_stem = cue_path.stem.lower()
    for p in parent.iterdir():
        if p.is_file() and p.suffix.lower() in AUDIO_EXTENSIONS and p.stem.lower() == cue_stem:
            return p

    # Fallback: if there is exactly ONE audio file in the folder (single continuous mix)
    audio_files = [p for p in parent.iterdir() if p.is_file() and p.suffix.lower() in AUDIO_EXTENSIONS]
    if len(audio_files) == 1:
        return audio_files[0]

    # Largest audio file if > 100 MB (continuous mix alongside bonus tracks)
    if audio_files:
        largest = max(audio_files, key=lambda p: p.stat().st_size)
        if largest.stat().st_size > 100 * 1024 * 1024:
            return largest

    return None
