"""SoundCloud / Mixcloud / YouTube DJ Sets & Radio Shows Downloader (yt-dlp), Auto-.cue & Set Tracklist Remake."""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

import httpx
from sqlalchemy.orm import Session

from app.database import db_session
from app.models import (
    AudioAnalysisCache,
    DjSetItem,
    DjSetSubscription,
    HistoryEvent,
    LooseTrackCache,
    Release,
)
from app.services.cue_parser import parse_cue_file
from app.services.importer import AUDIO_EXTENSIONS
from app.services.transition_graph import ingest_pasted_tracklist, normalize_track_key
from app.utils import get_setting, normalize_text

logger = logging.getLogger(__name__)

_ACTIVE_DOWNLOADS: dict[int, dict[str, Any]] = {}
_DOWNLOAD_LOCK = threading.Lock()

_VALID_FORMATS = {"mp3", "m4a", "flac", "opus"}

_TIMESTAMP_RE = re.compile(
    r"(?<!\d)(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?!\d)"
)
_LEADING_TS_LINE_RE = re.compile(
    r"^\s*[\[\(\{]?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[\]\)\}]?\s*[\-\.\)\|\u2013\u2014]*\s*(.+?)\s*$"
)
_TRAILING_TS_LINE_RE = re.compile(
    r"^\s*(.+?)\s*[\[\(\{]?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[\]\)\}]?\s*$"
)
_LEADING_NUM_RE = re.compile(
    r"^\s*(?:cd\s*\d+\s*[\-\.]?\s*)?#?\s*\d{1,3}\s*[\.\)\-\:]\s+",
    re.IGNORECASE,
)
_LABEL_BRACKET_RE = re.compile(r"\s*\[[^\]]{2,60}\]\s*$")
_DISC_HEADER_RE = re.compile(r"^\s*(?:cd|disc|disk|part|hour)\s*\d+\b", re.IGNORECASE)

POPULAR_RADIO_PRESETS: list[dict[str, str]] = [
    {
        "name": "A State of Trance (Armin van Buuren)",
        "platform": "soundcloud",
        "source_url": "https://soundcloud.com/astateoftrance/tracks",
        "genre": "Trance",
        "audio_format": "mp3",
    },
    {
        "name": "Above & Beyond: Group Therapy (ABGT)",
        "platform": "soundcloud",
        "source_url": "https://soundcloud.com/aboveandbeyond/tracks",
        "genre": "Progressive / Trance",
        "audio_format": "mp3",
    },
    {
        "name": "The Anjunadeep Edition",
        "platform": "soundcloud",
        "source_url": "https://soundcloud.com/anjunadeep/tracks",
        "genre": "Deep / Melodic House",
        "audio_format": "mp3",
    },
    {
        "name": "Solarstone — Pure Trance Radio",
        "platform": "soundcloud",
        "source_url": "https://soundcloud.com/solarstone/tracks",
        "genre": "Pure Trance",
        "audio_format": "mp3",
    },
    {
        "name": "Aly & Fila — Future Sound of Egypt (FSOE)",
        "platform": "soundcloud",
        "source_url": "https://soundcloud.com/fsoe-recordings/tracks",
        "genre": "Uplifting Trance",
        "audio_format": "mp3",
    },
    {
        "name": "Global DJ Broadcast (Markus Schulz)",
        "platform": "soundcloud",
        "source_url": "https://soundcloud.com/markusschulz/tracks",
        "genre": "Progressive / Trance",
        "audio_format": "mp3",
    },
]


def detect_platform(url: str) -> str:
    host = (urlparse((url or "").strip()).netloc or "").lower()
    if "soundcloud.com" in host or "snd.sc" in host:
        return "soundcloud"
    if "mixcloud.com" in host:
        return "mixcloud"
    if "youtube.com" in host or "youtu.be" in host:
        return "youtube"
    return "other"


def sanitize_fs_name(raw: str, fallback: str = "DJ Set") -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', " ", (raw or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    return (cleaned[:110] or fallback).strip()


def get_dj_sets_dir(db: Session) -> Path:
    root = Path(get_setting(db, "root_folder", "./music"))
    sub = get_setting(db, "folder_dj_sets", "DJ Sets").strip() or "DJ Sets"
    p = Path(sub) if Path(sub).is_absolute() else (root / sub)
    p.mkdir(parents=True, exist_ok=True)
    return p


def _parse_ts_seconds(h_str: Optional[str], m_str: str, s_str: str) -> float:
    h = int(h_str) if h_str else 0
    m = int(m_str)
    s = int(s_str)
    if s >= 60 or (h > 0 and m >= 60):
        return -1.0
    return float(h * 3600 + m * 60 + s)


def _split_artist_title(text: str) -> tuple[str, str]:
    line = _LEADING_NUM_RE.sub("", (text or "").strip())
    line = _LABEL_BRACKET_RE.sub("", line).strip()
    for sep in (" - ", " – ", " — "):
        if sep in line:
            a, t = line.split(sep, 1)
            return a.strip(" -–—"), t.strip(" -–—")
    # Fallback for "Artist: Title" only when not a timestamp
    if " : " in line:
        a, t = line.split(" : ", 1)
        return a.strip(), t.strip()
    return "", line.strip()


def extract_tracklist_from_text(
    raw_text: str,
    chapters: Optional[list[dict[str, Any]]] = None,
    duration_sec: float = 0.0,
) -> list[dict[str, Any]]:
    """
    Extract ordered DJ set tracks with optional timestamps from:
    1. yt-dlp native chapters (YouTube/SoundCloud)
    2. Description or pasted tracklist lines (00:00 Artist - Title, 01. Artist - Title [04:12], or plain 1001Tracklists)
    Returns list of dicts: {number, start_sec, artist, title, is_id, has_timestamp}.
    """
    tracks: list[dict[str, Any]] = []

    # 1) Prefer explicit text parsing if raw_text has >= 2 clear lines; otherwise use chapters
    text_tracks: list[dict[str, Any]] = []
    timed_count = 0

    for raw_line in (raw_text or "").splitlines():
        line = raw_line.strip()
        if not line or len(line) < 4:
            continue
        if line.startswith(("http://", "https://", "#", "//", "Tracklist", "TRACKLIST")):
            continue
        if _DISC_HEADER_RE.match(line) and " - " not in line and " – " not in line and " — " not in line:
            continue

        start_sec: Optional[float] = None
        rest = line

        m_lead = _LEADING_TS_LINE_RE.match(line)
        if m_lead:
            sec = _parse_ts_seconds(m_lead.group(1), m_lead.group(2), m_lead.group(3))
            if sec >= 0:
                start_sec = sec
                rest = m_lead.group(4).strip()
        else:
            # Handle "01. [04:12] Artist - Title"
            no_num = _LEADING_NUM_RE.sub("", line).strip()
            m_lead2 = _LEADING_TS_LINE_RE.match(no_num)
            if m_lead2:
                sec = _parse_ts_seconds(m_lead2.group(1), m_lead2.group(2), m_lead2.group(3))
                if sec >= 0:
                    start_sec = sec
                    rest = m_lead2.group(4).strip()
            else:
                m_trail = _TRAILING_TS_LINE_RE.match(no_num)
                if m_trail and (" - " in m_trail.group(1) or " – " in m_trail.group(1) or " — " in m_trail.group(1)):
                    sec = _parse_ts_seconds(m_trail.group(2), m_trail.group(3), m_trail.group(4))
                    if sec >= 0:
                        start_sec = sec
                        rest = m_trail.group(1).strip()

        artist, title = _split_artist_title(rest)
        if not title:
            continue
        # If there's no timestamp, require an explicit Artist - Title separator so description prose is ignored!
        if start_sec is None and not artist:
            continue

        is_id = (
            artist.upper() in ("", "ID", "UNKNOWN")
            and title.upper() in ("ID", "UNKNOWN", "TBA", "?")
        ) or title.upper() == "ID"
        if start_sec is not None:
            timed_count += 1
        text_tracks.append({
            "number": len(text_tracks) + 1,
            "start_sec": round(start_sec, 2) if start_sec is not None else None,
            "artist": artist or "ID",
            "title": title,
            "is_id": is_id,
            "has_timestamp": start_sec is not None,
        })

    if len(text_tracks) >= 2:
        tracks = text_tracks
    elif chapters and len(chapters) >= 2:
        for ch in chapters:
            if not isinstance(ch, dict):
                continue
            ch_title = (ch.get("title") or "").strip()
            if not ch_title:
                continue
            st = ch.get("start_time")
            start_sec = round(float(st), 2) if st is not None else None
            artist, title = _split_artist_title(ch_title)
            if not title:
                title = ch_title
            is_id = title.upper() == "ID"
            tracks.append({
                "number": len(tracks) + 1,
                "start_sec": start_sec,
                "artist": artist or "Various Artists",
                "title": title,
                "is_id": is_id,
                "has_timestamp": start_sec is not None,
            })

    # If we have tracks without timestamps AND know duration_sec, leave start_sec as None in JSON
    # (write_cue_for_dj_set can still distribute chapters evenly if requested)
    for i, tr in enumerate(tracks, start=1):
        tr["number"] = i
        if tr["start_sec"] is not None and duration_sec > 0 and tr["start_sec"] > duration_sec:
            tr["start_sec"] = round(max(0.0, duration_sec - 1.0), 2)

    return tracks


def _cue_escape(text: str) -> str:
    return (text or "").replace('"', "'").replace("\r", " ").replace("\n", " ").strip()


def _format_cue_ts(sec: float) -> str:
    s = max(0.0, float(sec))
    total_frames = int(round(s * 75.0))
    frames = total_frames % 75
    total_secs = total_frames // 75
    secs = total_secs % 60
    mins = total_secs // 60
    return f"{mins:02d}:{secs:02d}:{frames:02d}"


def write_cue_for_dj_set(
    audio_path: Path,
    set_title: str,
    performer: str,
    tracks: list[dict[str, Any]],
    duration_sec: float = 0.0,
) -> Optional[Path]:
    """Write a standards-compliant .cue sheet beside `audio_path` for clickable Deckarr waveform chapters."""
    if not audio_path.exists() or len(tracks) < 2:
        return None

    ext = audio_path.suffix.lower()
    file_type = "MP3" if ext == ".mp3" else "WAVE"
    cue_path = audio_path.with_suffix(".cue")

    lines = [
        'REM GENRE "Electronic"',
        'REM COMMENT "Generated automatically by Deckarr DJ Sets"',
        f'PERFORMER "{_cue_escape(performer or "Various Artists")}"',
        f'TITLE "{_cue_escape(set_title or audio_path.stem)}"',
        f'FILE "{_cue_escape(audio_path.name)}" {file_type}',
    ]

    has_any_ts = any(tr.get("start_sec") is not None for tr in tracks)
    total_dur = max(float(duration_sec or 0.0), len(tracks) * 180.0)
    last_ts = -1.0

    for idx, tr in enumerate(tracks, start=1):
        raw_ts = tr.get("start_sec")
        if raw_ts is not None:
            ts = float(raw_ts)
        elif has_any_ts:
            # Interpolate missing timestamp slightly after previous
            ts = max(0.0, last_ts + 120.0)
        else:
            ts = round((idx - 1) * (total_dur / max(1, len(tracks))), 2)

        if idx == 1 and ts < 5.0:
            ts = 0.0
        if ts <= last_ts:
            ts = last_ts + 1.0
        last_ts = ts

        lines.append(f"  TRACK {idx:02d} AUDIO")
        lines.append(f'    TITLE "{_cue_escape(tr.get("title") or f"Track {idx:02d}")}"')
        lines.append(f'    PERFORMER "{_cue_escape(tr.get("artist") or performer or "Various Artists")}"')
        lines.append(f"    INDEX 01 {_format_cue_ts(ts)}")

    cue_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return cue_path


def _train_brain_from_tracks(db: Session, set_title: str, tracks: list[dict[str, Any]]) -> bool:
    usable = [
        f"{tr.get('artist', '').strip()} - {tr.get('title', '').strip()}"
        for tr in tracks
        if not tr.get("is_id")
        and (tr.get("artist") or "").strip()
        and (tr.get("title") or "").strip()
        and (tr.get("artist") or "").strip().upper() != "ID"
        and (tr.get("title") or "").strip().upper() != "ID"
    ]
    if len(usable) < 2:
        return False
    try:
        ingest_pasted_tracklist(db, set_title, "\n".join(usable))
        return True
    except Exception as exc:
        logger.debug("Could not train DJ brain from set '%s': %s", set_title, exc)
        return False


def serialize_dj_set(item: DjSetItem) -> dict[str, Any]:
    try:
        tracks = json.loads(item.tracklist_json or "[]")
    except Exception:
        tracks = []
    if not isinstance(tracks, list):
        tracks = []

    live = _ACTIVE_DOWNLOADS.get(item.id)
    progress = float(live["progress"]) if live else float(item.progress or 0.0)
    status = live["status"] if live else item.status

    cover_api = ""
    if item.local_cover_path and Path(item.local_cover_path).exists():
        from urllib.parse import quote
        cover_api = f"/api/image/local?path={quote(item.local_cover_path, safe='')}"
    elif item.cover_url:
        cover_api = item.cover_url

    audio_exists = bool(item.local_audio_path and Path(item.local_audio_path).exists())
    cue_exists = bool(item.local_cue_path and Path(item.local_cue_path).exists())

    return {
        "id": item.id,
        "subscription_id": item.subscription_id,
        "source_url": item.source_url,
        "platform": item.platform,
        "title": item.title,
        "uploader": item.uploader,
        "duration_sec": item.duration_sec or 0.0,
        "upload_date": item.upload_date or "",
        "cover_url": cover_api,
        "local_audio_path": item.local_audio_path if audio_exists else "",
        "local_cue_path": item.local_cue_path if cue_exists else "",
        "audio_exists": audio_exists,
        "cue_exists": cue_exists,
        "audio_format": item.audio_format or "mp3",
        "track_count": len(tracks) or item.track_count or 0,
        "tracks": tracks,
        "status": status,
        "progress": round(progress, 1),
        "error_message": item.error_message or "",
        "trained_brain": bool(item.trained_brain),
        "created_at": item.created_at.isoformat() if item.created_at else "",
    }


def serialize_subscription(sub: DjSetSubscription, item_count: int = 0) -> dict[str, Any]:
    return {
        "id": sub.id,
        "name": sub.name,
        "source_url": sub.source_url,
        "platform": sub.platform,
        "auto_download": bool(sub.auto_download),
        "audio_format": sub.audio_format or "mp3",
        "max_episodes": int(sub.max_episodes or 3),
        "item_count": item_count,
        "last_checked_at": sub.last_checked_at.isoformat() if sub.last_checked_at else None,
        "last_error": sub.last_error or "",
    }


def _find_downloaded_audio(dest_dir: Path, stem: str) -> Optional[Path]:
    for ext in (".mp3", ".m4a", ".flac", ".opus", ".ogg", ".wav", ".aac"):
        cand = dest_dir / f"{stem}{ext}"
        if cand.exists():
            return cand
    audio_files = [
        p for p in dest_dir.iterdir()
        if p.is_file() and p.suffix.lower() in AUDIO_EXTENSIONS
    ]
    if audio_files:
        audio_files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        return audio_files[0]
    return None


def _find_downloaded_cover(dest_dir: Path) -> Optional[Path]:
    for ext in (".jpg", ".jpeg", ".png", ".webp"):
        for p in dest_dir.glob(f"*{ext}"):
            if p.is_file():
                return p
    return None


def _run_dj_set_download_worker(set_id: int, manual_tracklist: str = "") -> None:
    try:
        import yt_dlp  # type: ignore
    except ImportError:
        with db_session() as db:
            row = db.query(DjSetItem).filter(DjSetItem.id == set_id).first()
            if row:
                row.status = "failed"
                row.error_message = "yt-dlp is niet geïnstalleerd in de container (rebuild Docker image)."
        return

    with _DOWNLOAD_LOCK:
        _ACTIVE_DOWNLOADS[set_id] = {"status": "downloading", "progress": 2.0}

    source_url = ""
    audio_fmt = "mp3"
    base_dir: Optional[Path] = None

    with db_session() as db:
        row = db.query(DjSetItem).filter(DjSetItem.id == set_id).first()
        if row is None:
            _ACTIVE_DOWNLOADS.pop(set_id, None)
            return
        source_url = row.source_url
        audio_fmt = (row.audio_format or "mp3").lower()
        if audio_fmt not in _VALID_FORMATS:
            audio_fmt = "mp3"
        row.status = "downloading"
        row.progress = 2.0
        row.error_message = ""
        base_dir = get_dj_sets_dir(db)

    tmp_root = Path("/tmp/deckarr_djsets")
    tmp_root.mkdir(parents=True, exist_ok=True)
    work_dir = tmp_root / f"set_{set_id}_{int(time.time())}"
    work_dir.mkdir(parents=True, exist_ok=True)

    try:
        def _progress_hook(d: dict[str, Any]) -> None:
            st = d.get("status")
            if st == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                dl = d.get("downloaded_bytes") or 0
                pct = (float(dl) / float(total) * 85.0) if total > 0 else 25.0
                _ACTIVE_DOWNLOADS[set_id] = {"status": "downloading", "progress": min(88.0, max(5.0, pct))}
            elif st == "finished":
                _ACTIVE_DOWNLOADS[set_id] = {"status": "downloading", "progress": 92.0}

        postprocessors: list[dict[str, Any]] = [
            {
                "key": "FFmpegExtractAudio",
                "preferredcodec": audio_fmt,
                "preferredquality": "320" if audio_fmt == "mp3" else "0",
            },
            {"key": "FFmpegMetadata", "add_metadata": True},
        ]
        if audio_fmt in ("mp3", "m4a", "flac", "opus"):
            postprocessors.append({"key": "EmbedThumbnail"})

        ydl_opts: dict[str, Any] = {
            "format": "bestaudio/best",
            "outtmpl": str(work_dir / "set_audio.%(ext)s"),
            "noplaylist": True,
            "writethumbnail": True,
            "quiet": True,
            "no_warnings": True,
            "cachedir": "/tmp/deckarr_djsets/cache",
            "progress_hooks": [_progress_hook],
            "postprocessors": postprocessors,
            "socket_timeout": 30,
            "retries": 3,
        }

        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(source_url, download=True)

        if not isinstance(info, dict):
            raise RuntimeError("Geen metadata ontvangen van yt-dlp.")

        # If a playlist URL was passed directly, take first entry metadata if nested
        if "entries" in info and isinstance(info["entries"], list) and info["entries"]:
            info = info["entries"][0] or info

        title = (info.get("title") or "").strip() or "Untitled DJ Set"
        uploader = (info.get("uploader") or info.get("channel") or info.get("artist") or "Unknown DJ").strip()
        duration_sec = float(info.get("duration") or 0.0)
        upload_date = str(info.get("upload_date") or "")
        if len(upload_date) == 8 and upload_date.isdigit():
            upload_date = f"{upload_date[0:4]}-{upload_date[4:6]}-{upload_date[6:8]}"
        cover_url = (info.get("thumbnail") or "").strip()
        description = (info.get("description") or "").strip()
        chapters = info.get("chapters") if isinstance(info.get("chapters"), list) else None

        dl_audio = _find_downloaded_audio(work_dir, "set_audio")
        if dl_audio is None:
            raise RuntimeError("Audio-bestand kon niet worden geëxtraheerd door FFmpeg/yt-dlp.")

        safe_uploader = sanitize_fs_name(uploader, "Various DJs")
        safe_title = sanitize_fs_name(title, f"DJ Set {set_id}")
        dest_folder = base_dir / safe_uploader / safe_title
        dest_folder.mkdir(parents=True, exist_ok=True)

        dest_audio = dest_folder / f"{safe_title}{dl_audio.suffix.lower()}"
        shutil.move(str(dl_audio), str(dest_audio))

        dl_cover = _find_downloaded_cover(work_dir)
        dest_cover_str = ""
        if dl_cover is not None:
            dest_cover = dest_folder / f"cover{dl_cover.suffix.lower()}"
            shutil.move(str(dl_cover), str(dest_cover))
            dest_cover_str = str(dest_cover)

        # Extract tracklist from manual paste, description timestamps, or yt-dlp chapters
        tracklist_source = manual_tracklist.strip() if manual_tracklist.strip() else description
        tracks = extract_tracklist_from_text(tracklist_source, chapters=chapters, duration_sec=duration_sec)

        cue_path = write_cue_for_dj_set(
            audio_path=dest_audio,
            set_title=title,
            performer=uploader,
            tracks=tracks,
            duration_sec=duration_sec,
        )

        with db_session() as db:
            row = db.query(DjSetItem).filter(DjSetItem.id == set_id).first()
            if row:
                row.title = title[:500]
                row.uploader = uploader[:250]
                row.duration_sec = duration_sec
                row.upload_date = upload_date[:32]
                row.cover_url = cover_url[:1000]
                row.local_audio_path = str(dest_audio)
                row.local_cue_path = str(cue_path) if cue_path else ""
                row.local_cover_path = dest_cover_str
                row.description_text = description[:20000]
                row.tracklist_json = json.dumps(tracks)
                row.track_count = len(tracks)
                row.status = "downloaded"
                row.progress = 100.0
                row.error_message = ""
                if tracks:
                    row.trained_brain = _train_brain_from_tracks(db, title, tracks)
                db.add(
                    HistoryEvent(
                        event_type="imported",
                        title=f"DJ Set: {uploader} — {title}",
                        details=f"Downloaded via yt-dlp ({row.platform}, {len(tracks)} chapters)",
                    )
                )
        logger.info("Downloaded DJ Set #%d: %s — %s (%d tracks)", set_id, uploader, title, len(tracks))
    except Exception as exc:
        logger.warning("DJ Set #%d download failed (%s): %s", set_id, source_url, exc)
        with db_session() as db:
            row = db.query(DjSetItem).filter(DjSetItem.id == set_id).first()
            if row:
                row.status = "failed"
                row.error_message = str(exc)[:1000]
    finally:
        _ACTIVE_DOWNLOADS.pop(set_id, None)
        shutil.rmtree(work_dir, ignore_errors=True)


def queue_dj_set_download(
    db: Session,
    source_url: str,
    audio_format: str = "mp3",
    manual_tracklist: str = "",
    subscription_id: Optional[int] = None,
    title_hint: str = "",
    uploader_hint: str = "",
) -> DjSetItem:
    clean_url = (source_url or "").strip()
    if not clean_url or not clean_url.startswith(("http://", "https://")):
        raise ValueError("Vul een geldige SoundCloud, Mixcloud of YouTube URL in.")

    fmt = (audio_format or "mp3").strip().lower()
    if fmt not in _VALID_FORMATS:
        fmt = "mp3"

    existing = db.query(DjSetItem).filter(DjSetItem.source_url == clean_url).first()
    if existing is not None:
        if existing.status == "downloading":
            return existing
        existing.status = "queued"
        existing.progress = 0.0
        existing.error_message = ""
        existing.audio_format = fmt
        if subscription_id and not existing.subscription_id:
            existing.subscription_id = subscription_id
        db.commit()
        item = existing
    else:
        item = DjSetItem(
            subscription_id=subscription_id,
            source_url=clean_url,
            platform=detect_platform(clean_url),
            title=(title_hint or clean_url)[:500],
            uploader=uploader_hint[:250],
            audio_format=fmt,
            status="queued",
            progress=0.0,
        )
        db.add(item)
        db.commit()
        db.refresh(item)

    t = threading.Thread(
        target=_run_dj_set_download_worker,
        args=(item.id, manual_tracklist or ""),
        daemon=True,
        name=f"deckarr-djset-{item.id}",
    )
    t.start()
    return item


def update_dj_set_tracklist(db: Session, set_id: int, raw_tracklist: str) -> dict[str, Any]:
    """Save a pasted/edited tracklist onto a DJ Set, regenerate its .cue sheet, and train the DJ Transition Brain."""
    item = db.query(DjSetItem).filter(DjSetItem.id == set_id).first()
    if item is None:
        raise ValueError("DJ Set niet gevonden.")

    tracks = extract_tracklist_from_text(raw_tracklist, duration_sec=item.duration_sec or 0.0)
    if not tracks:
        raise ValueError("Kon geen geldige 'Artist - Title' regels parsen uit deze tracklist.")

    item.tracklist_json = json.dumps(tracks)
    item.track_count = len(tracks)

    cue_written = False
    if item.local_audio_path and Path(item.local_audio_path).exists():
        cue_p = write_cue_for_dj_set(
            audio_path=Path(item.local_audio_path),
            set_title=item.title,
            performer=item.uploader,
            tracks=tracks,
            duration_sec=item.duration_sec or 0.0,
        )
        if cue_p:
            item.local_cue_path = str(cue_p)
            cue_written = True

    item.trained_brain = _train_brain_from_tracks(db, item.title, tracks) or item.trained_brain
    db.commit()
    return {
        "ok": True,
        "set": serialize_dj_set(item),
        "tracks_parsed": len(tracks),
        "cue_written": cue_written,
        "trained_brain": bool(item.trained_brain),
    }


def check_subscription_now(db: Session, sub_id: int) -> dict[str, Any]:
    """Fetch latest episodes from a followed SoundCloud / Mixcloud / YouTube feed via yt-dlp extract_flat."""
    sub = db.query(DjSetSubscription).filter(DjSetSubscription.id == sub_id).first()
    if sub is None:
        raise ValueError("Subscription niet gevonden.")

    try:
        import yt_dlp  # type: ignore
    except ImportError:
        raise RuntimeError("yt-dlp is niet geïnstalleerd in de container.")

    max_ep = max(1, min(15, int(sub.max_episodes or 3)))
    ydl_opts = {
        "extract_flat": "in_playlist",
        "playlistend": max_ep,
        "quiet": True,
        "no_warnings": True,
        "cachedir": "/tmp/deckarr_djsets/cache",
        "socket_timeout": 25,
    }

    queued: list[dict[str, Any]] = []
    discovered = 0
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(sub.source_url, download=False)
        entries = info.get("entries") if isinstance(info, dict) else []
        if not isinstance(entries, list):
            entries = []

        for entry in entries[:max_ep]:
            if not isinstance(entry, dict):
                continue
            ep_url = (entry.get("webpage_url") or entry.get("url") or "").strip()
            if not ep_url:
                continue
            if not ep_url.startswith(("http://", "https://")):
                if sub.platform == "youtube":
                    ep_url = f"https://www.youtube.com/watch?v={ep_url}"
                else:
                    continue
            discovered += 1
            exists = db.query(DjSetItem).filter(DjSetItem.source_url == ep_url).first()
            if exists is not None:
                continue
            ep_title = (entry.get("title") or ep_url).strip()
            ep_uploader = (entry.get("uploader") or sub.name or "").strip()
            if sub.auto_download:
                item = queue_dj_set_download(
                    db=db,
                    source_url=ep_url,
                    audio_format=sub.audio_format or "mp3",
                    subscription_id=sub.id,
                    title_hint=ep_title,
                    uploader_hint=ep_uploader,
                )
                queued.append(serialize_dj_set(item))
            else:
                item = DjSetItem(
                    subscription_id=sub.id,
                    source_url=ep_url,
                    platform=detect_platform(ep_url),
                    title=ep_title[:500],
                    uploader=ep_uploader[:250],
                    audio_format=sub.audio_format or "mp3",
                    status="queued",
                    progress=0.0,
                )
                db.add(item)
                db.commit()
                db.refresh(item)
                queued.append(serialize_dj_set(item))

        sub.last_checked_at = datetime.now(timezone.utc)
        sub.last_error = ""
        db.commit()
    except Exception as exc:
        sub.last_checked_at = datetime.now(timezone.utc)
        sub.last_error = str(exc)[:500]
        db.commit()
        raise RuntimeError(f"Kon feed '{sub.name}' niet controleren: {exc}")

    return {
        "ok": True,
        "subscription": serialize_subscription(sub),
        "discovered": discovered,
        "queued_new": len(queued),
        "items": queued,
    }


def check_all_subscriptions_sync() -> None:
    """Periodic background check for all followed DJ set / radio show feeds."""
    with db_session() as db:
        subs = db.query(DjSetSubscription).filter(DjSetSubscription.auto_download.is_(True)).all()
        sub_ids = [s.id for s in subs]

    for sid in sub_ids:
        try:
            with db_session() as db:
                res = check_subscription_now(db, sid)
                if res.get("queued_new", 0) > 0:
                    logger.info("DJ Set subscription #%d queued %d new episode(s)", sid, res["queued_new"])
        except Exception as exc:
            logger.debug("Scheduled DJ set subscription #%d check skipped/failed: %s", sid, exc)


# =============================================================================
# Set Tracklist Ownership Inspector ("Grab Missing Tracks" & Local FLAC Remake)
# =============================================================================

def build_local_ownership_index(db: Session) -> dict[str, Any]:
    """
    Build fast in-memory lookup maps of all local Loose Tracks (with BPM/Key/Energy/format)
    and owned Releases so tracklists & Electronic Charts can show instant ownership badges.
    """
    analysis_map: dict[str, AudioAnalysisCache] = {
        a.file_path: a for a in db.query(AudioAnalysisCache).all()
    }

    loose_by_key: dict[str, dict[str, Any]] = {}
    loose_by_title: dict[str, list[dict[str, Any]]] = {}

    for lt in db.query(LooseTrackCache).all():
        key = normalize_track_key(lt.artist or "", lt.title or "")
        if not key:
            continue
        ana = analysis_map.get(lt.file_path)
        entry = {
            "file_path": lt.file_path,
            "artist": lt.artist or "",
            "title": lt.title or "",
            "label": f"{lt.artist or 'Unknown'} — {lt.title or lt.file_name}",
            "format": lt.format or "",
            "quality_rank": int(lt.quality_rank or 0),
            "bpm": ana.bpm if ana else None,
            "camelot_key": ana.camelot_key if ana else "",
            "musical_key": ana.musical_key if ana else "",
            "energy_score": ana.energy_score if ana else None,
            "loudness_lufs": ana.loudness_lufs if ana else None,
            "replaygain_db": ana.replaygain_db if ana else None,
            "beat_offset_sec": ana.beat_offset_sec if ana else None,
            "mix_in_sec": ana.mix_in_sec if ana else None,
            "mix_out_sec": ana.mix_out_sec if ana else None,
            "is_mixed_album": False,
        }
        prev = loose_by_key.get(key)
        if prev is None or entry["quality_rank"] > prev["quality_rank"]:
            loose_by_key[key] = entry
        if "|" in key:
            t_only = key.split("|", 1)[1]
            if len(t_only) >= 5:
                loose_by_title.setdefault(t_only, []).append(entry)

    album_by_key: dict[str, dict[str, Any]] = {}
    for rel in db.query(Release).filter(Release.local_path != "").all():
        if not rel.tracks_json or rel.tracks_json == "[]":
            continue
        try:
            rtracks = json.loads(rel.tracks_json)
        except Exception:
            continue
        if not isinstance(rtracks, list):
            continue
        for rt in rtracks:
            if not isinstance(rt, dict):
                continue
            k = normalize_track_key(rt.get("artist") or "", rt.get("title") or "")
            if k and k not in album_by_key:
                album_by_key[k] = {
                    "release_id": rel.id,
                    "album_title": rel.title,
                    "edition": rel.edition,
                    "local_path": rel.local_path,
                }

    return {
        "loose_by_key": loose_by_key,
        "loose_by_title": loose_by_title,
        "album_by_key": album_by_key,
    }


def match_track_ownership(index: dict[str, Any], artist: str, title: str) -> dict[str, Any]:
    """Match a single (artist, title) against local Loose Tracks and Owned Albums."""
    key = normalize_track_key(artist, title)
    loose_by_key = index["loose_by_key"]
    loose_by_title = index["loose_by_title"]
    album_by_key = index["album_by_key"]

    hit = loose_by_key.get(key)
    if hit is None and "|" in key:
        a_norm, t_norm = key.split("|", 1)
        cands = loose_by_title.get(t_norm, [])
        if len(cands) == 1 and (not a_norm or a_norm in normalize_text(cands[0]["artist"]) or normalize_text(cands[0]["artist"]) in a_norm):
            hit = cands[0]
        elif a_norm and cands:
            a_toks = {t for t in a_norm.split() if len(t) > 2}
            for c in cands:
                c_toks = {t for t in normalize_text(c["artist"]).split() if len(t) > 2}
                if a_toks and c_toks and (a_toks & c_toks):
                    hit = c
                    break

    if hit is not None:
        return {
            "ownership": "loose",
            "local_track": hit,
            "album_match": None,
        }

    alb = album_by_key.get(key)
    if alb is not None:
        return {
            "ownership": "album",
            "local_track": None,
            "album_match": alb,
        }

    return {
        "ownership": "missing",
        "local_track": None,
        "album_match": None,
    }


def inspect_set_tracklist(
    db: Session,
    tracks: list[dict[str, Any]],
    set_title: str = "DJ Set Tracklist",
) -> dict[str, Any]:
    """
    Cross-reference every track in a DJ set against local Loose Tracks & Owned Albums.
    Returns enriched track rows, ownership stats, and an ordered Local FLAC Remake queue!
    """
    idx = build_local_ownership_index(db)
    enriched: list[dict[str, Any]] = []
    remake_queue: list[dict[str, Any]] = []
    seen_remake_paths: set[str] = set()

    in_loose = 0
    in_album = 0
    missing = 0
    id_count = 0

    for i, tr in enumerate(tracks, start=1):
        artist = (tr.get("artist") or "").strip()
        title = (tr.get("title") or "").strip()
        is_id = bool(tr.get("is_id")) or (title.upper() == "ID")
        if is_id:
            id_count += 1
            enriched.append({
                "number": tr.get("number") or i,
                "start_sec": tr.get("start_sec"),
                "artist": artist or "ID",
                "title": title or "ID",
                "is_id": True,
                "ownership": "id",
                "local_track": None,
                "album_match": None,
            })
            continue

        m = match_track_ownership(idx, artist, title)
        ow = m["ownership"]
        if ow == "loose":
            in_loose += 1
            lt = m["local_track"]
            if lt and lt["file_path"] and lt["file_path"] not in seen_remake_paths:
                seen_remake_paths.add(lt["file_path"])
                remake_queue.append({
                    **lt,
                    "match_reason": f"🎛 Set Remake #{i}",
                })
        elif ow == "album":
            in_album += 1
        else:
            missing += 1

        enriched.append({
            "number": tr.get("number") or i,
            "start_sec": tr.get("start_sec"),
            "artist": artist,
            "title": title,
            "is_id": False,
            "ownership": ow,
            "local_track": m["local_track"],
            "album_match": m["album_match"],
        })

    identifiable = max(1, in_loose + in_album + missing)
    owned_pct = round(((in_loose + in_album) / identifiable) * 100.0, 1)

    return {
        "set_title": set_title,
        "total_tracks": len(enriched),
        "in_loose_count": in_loose,
        "in_album_count": in_album,
        "missing_count": missing,
        "id_count": id_count,
        "owned_pct": owned_pct,
        "tracks": enriched,
        "remake_queue": remake_queue,
    }
