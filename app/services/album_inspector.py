"""Lidarr-style album track inspector: reads local files, matches official tracklist, checks completeness."""

import json
import re
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Optional

from mutagen import File as MutagenFile
from sqlalchemy.orm import Session

from app.models import Release
from app.services.audio_analyzer import get_cached_analysis_summary
from app.services.cue_parser import find_cue_sheets_in_folder
from app.services.importer import _collect_audio_files, detect_disc_number
from app.services.loose_tracks import read_track_metadata
from app.utils import normalize_text

_TRACK_NUM_PREFIX = re.compile(r"^(?:\d{1,2}[\-\.])?0*(\d{1,3})\s*[\.\-_]?\s+")


def _extract_track_number(file_path: Path) -> str:
    try:
        audio = MutagenFile(str(file_path), easy=True)
        if audio is not None and "tracknumber" in audio:
            raw = str(audio["tracknumber"][0]).split("/")[0].strip()
            if raw:
                return raw.lstrip("0") or "0"
    except Exception:
        pass
    m = _TRACK_NUM_PREFIX.match(file_path.stem)
    if m:
        return m.group(1)
    return ""


def _extract_album_artist(file_path: Path) -> str:
    try:
        audio = MutagenFile(str(file_path), easy=True)
        if audio is not None and "albumartist" in audio:
            return str(audio["albumartist"][0]).strip()
    except Exception:
        pass
    return ""


def inspect_release_tracks(db: Session, release: Release) -> dict[str, Any]:
    """
    Build a full Lidarr-style track inspection report for an album:
    - Reads every local audio file in `release.local_path` (disc, track #, artist, title,
      album_artist tag, format, bitrate, sample rate, bit depth, duration, size).
    - Auto-updates `release.disc_count` if local discs > stored disc_count.
    - Matches local files against the official tracklist (`release.tracks_json`) when present,
      highlighting present vs missing vs extra tracks!
    """
    local_tracks: list[dict[str, Any]] = []
    cue_sheets: list[dict[str, Any]] = []
    max_local_disc = 1

    if release.local_path:
        folder = Path(release.local_path)
        if folder.exists() and folder.is_dir():
            cue_sheets = find_cue_sheets_in_folder(folder)
            for p in _collect_audio_files(folder):
                meta = read_track_metadata(p)
                disc = detect_disc_number(p)
                max_local_disc = max(max_local_disc, disc)
                tnum = _extract_track_number(p)
                album_artist = _extract_album_artist(p)
                analysis = get_cached_analysis_summary(db, p)
                local_tracks.append({
                    **meta,
                    "disc": disc,
                    "track_number": tnum,
                    "album_artist": album_artist,
                    **analysis,
                })

    if max_local_disc > (release.disc_count or 1):
        release.disc_count = max_local_disc
        db.commit()

    # Sort local files naturally by (disc, numeric track_number, filename)
    def _num_sort(val: str) -> int:
        m = re.search(r"\d+", val or "")
        return int(m.group(0)) if m else 9999

    local_tracks.sort(key=lambda t: (t["disc"], _num_sort(t["track_number"]), t["file_name"].lower()))

    official_tracks: list[dict[str, Any]] = []
    try:
        official_tracks = json.loads(release.tracks_json or "[]")
    except Exception:
        official_tracks = []

    disc_mixers: dict[str, str] = {}
    try:
        disc_mixers = json.loads(release.disc_mixers_json or "{}")
    except Exception:
        disc_mixers = {}

    # Case A: No official tracklist fetched yet -> display all local tracks cleanly
    if not official_tracks:
        rows = [
            {
                "disc": lt["disc"],
                "number": lt["track_number"] or str(idx),
                "artist": lt["artist"],
                "title": lt["title"],
                "album_artist": lt["album_artist"],
                "duration_sec": lt["duration_sec"],
                "bpm": lt.get("bpm"),
                "bpm_source": lt.get("bpm_source", ""),
                "musical_key": lt.get("musical_key", ""),
                "camelot_key": lt.get("camelot_key", ""),
                "energy_score": lt.get("energy_score"),
                "is_transcode": lt.get("is_transcode"),
                "cutoff_khz": lt.get("cutoff_khz"),
                "format": lt["format"],
                "bitrate_kbps": lt["bitrate_kbps"],
                "sample_rate": lt["sample_rate"],
                "bit_depth": lt["bit_depth"],
                "size_bytes": lt["size_bytes"],
                "file_name": lt["file_name"],
                "file_path": lt["file_path"],
                "status": "present",
            }
            for idx, lt in enumerate(local_tracks, start=1)
        ]
        return {
            "release_id": release.id,
            "title": release.title,
            "edition": release.edition or "standard",
            "release_type": release.release_type or "",
            "disc_count": max(release.disc_count or 1, max_local_disc),
            "mixer": release.mixer,
            "disc_mixers": disc_mixers,
            "local_path": release.local_path,
            "has_official_tracklist": False,
            "cue_sheets": cue_sheets,
            "discogs_master_id": release.discogs_master_id,
            "discogs_release_id": release.discogs_release_id,
            "musicbrainz_release_group_id": release.musicbrainz_release_group_id,
            "musicbrainz_release_id": release.musicbrainz_release_id,
            "completeness": {
                "expected": 0,
                "present": len(local_tracks),
                "missing": 0,
                "extra": 0,
                "is_complete": False,
            },
            "tracks": rows,
        }

    # Case B: Match official tracklist against local files for Lidarr-style completeness check
    used_local_indices: set[int] = set()
    unified_rows: list[dict[str, Any]] = []
    present_count = 0
    missing_count = 0

    for off in official_tracks:
        off_disc = int(off.get("disc") or 1)
        off_num = str(off.get("number") or "").strip()
        off_title = (off.get("title") or "").strip()
        off_artist = (off.get("artist") or "").strip()
        off_dur_ms = off.get("duration_ms")
        off_dur_sec = round(off_dur_ms / 1000.0, 1) if off_dur_ms else 0.0

        matched_idx = _find_matching_local_track(
            local_tracks=local_tracks,
            used_indices=used_local_indices,
            disc=off_disc,
            track_num=off_num,
            title=off_title,
            artist=off_artist,
        )

        if matched_idx is not None:
            used_local_indices.add(matched_idx)
            lt = local_tracks[matched_idx]
            present_count += 1
            unified_rows.append({
                "disc": off_disc,
                "number": off_num or lt["track_number"],
                "artist": lt["artist"] if lt["artist"] != "Unknown Artist" else (off_artist or "Various Artists"),
                "title": off_title or lt["title"],
                "album_artist": lt["album_artist"],
                "duration_sec": lt["duration_sec"] or off_dur_sec,
                "bpm": lt.get("bpm"),
                "bpm_source": lt.get("bpm_source", ""),
                "musical_key": lt.get("musical_key", ""),
                "camelot_key": lt.get("camelot_key", ""),
                "energy_score": lt.get("energy_score"),
                "is_transcode": lt.get("is_transcode"),
                "cutoff_khz": lt.get("cutoff_khz"),
                "format": lt["format"],
                "bitrate_kbps": lt["bitrate_kbps"],
                "sample_rate": lt["sample_rate"],
                "bit_depth": lt["bit_depth"],
                "size_bytes": lt["size_bytes"],
                "file_name": lt["file_name"],
                "file_path": lt["file_path"],
                "status": "present",
            })
        else:
            missing_count += 1
            unified_rows.append({
                "disc": off_disc,
                "number": off_num,
                "artist": off_artist or "Various Artists",
                "title": off_title,
                "album_artist": "",
                "duration_sec": off_dur_sec,
                "bpm": None,
                "bpm_source": "",
                "musical_key": "",
                "camelot_key": "",
                "energy_score": None,
                "is_transcode": None,
                "cutoff_khz": None,
                "format": "",
                "bitrate_kbps": 0,
                "sample_rate": 0,
                "bit_depth": 0,
                "size_bytes": 0,
                "file_name": "",
                "file_path": "",
                "status": "missing",
            })

    # Include any extra unmatched local files so nothing on disk is hidden
    extra_count = 0
    for idx, lt in enumerate(local_tracks):
        if idx in used_local_indices:
            continue
        extra_count += 1
        unified_rows.append({
            "disc": lt["disc"],
            "number": lt["track_number"] or "+",
            "artist": lt["artist"],
            "title": lt["title"],
            "album_artist": lt["album_artist"],
            "duration_sec": lt["duration_sec"],
            "bpm": lt.get("bpm"),
            "bpm_source": lt.get("bpm_source", ""),
            "format": lt["format"],
            "bitrate_kbps": lt["bitrate_kbps"],
            "sample_rate": lt["sample_rate"],
            "bit_depth": lt["bit_depth"],
            "size_bytes": lt["size_bytes"],
            "file_name": lt["file_name"],
            "file_path": lt["file_path"],
            "status": "extra",
        })

    max_off_disc = max((int(t.get("disc") or 1) for t in official_tracks), default=1)
    # Persist completeness counts so Album rows & Series cards show warnings without opening the drawer!
    if release.present_track_count != present_count or release.missing_track_count != missing_count:
        release.present_track_count = present_count
        release.missing_track_count = missing_count
        db.commit()

    return {
        "release_id": release.id,
        "title": release.title,
        "edition": release.edition or "standard",
        "release_type": release.release_type or "",
        "disc_count": max(release.disc_count or 1, max_local_disc, max_off_disc),
        "mixer": release.mixer,
        "disc_mixers": disc_mixers,
        "local_path": release.local_path,
        "has_official_tracklist": True,
        "cue_sheets": cue_sheets,
        "discogs_master_id": release.discogs_master_id,
        "discogs_release_id": release.discogs_release_id,
        "musicbrainz_release_group_id": release.musicbrainz_release_group_id,
        "musicbrainz_release_id": release.musicbrainz_release_id,
        "completeness": {
            "expected": len(official_tracks),
            "present": present_count,
            "missing": missing_count,
            "extra": extra_count,
            "is_complete": missing_count == 0 and len(official_tracks) > 0,
        },
        "tracks": unified_rows,
    }


_TITLE_NOISE_RE = re.compile(
    r"\b(?:mixed|unmixed|original\s+mix|extended\s+mix|club\s+mix|radio\s+edit|album\s+mix|intro\s+mix)\b",
    re.IGNORECASE,
)
_ARTIST_STOP_TOKENS = {"feat", "ft", "featuring", "pres", "presents", "and", "vs", "x", "with", "the"}


def _clean_track_cmp(text: str) -> str:
    return re.sub(r"\s+", " ", _TITLE_NOISE_RE.sub(" ", normalize_text(text))).strip()


def _find_matching_local_track(
    local_tracks: list[dict[str, Any]],
    used_indices: set[int],
    disc: int,
    track_num: str,
    title: str,
    artist: str,
) -> Optional[int]:
    """
    Match an official track to a local file tolerating minor spelling typos (e.g. 'Silhoutte' vs 'Silhouette')
    and 'feat.' / '&' artist formatting differences, while NEVER matching unrelated tracks purely by track #.
    """
    norm_title = normalize_text(title)
    clean_title = _clean_track_cmp(title)
    norm_artist = normalize_text(artist)
    artist_tokens = [t for t in norm_artist.split() if len(t) > 1 and t not in _ARTIST_STOP_TOKENS]
    clean_num = re.sub(r"[^0-9]", "", track_num or "").lstrip("0")

    best_idx: Optional[int] = None
    best_score = 0
    title_tokens = [
        t for t in clean_title.split()
        if len(t) > 1 and t not in {"the", "of", "and", "in", "a", "mix", "remix", "original", "extended", "edit", "radio", "version"}
    ]
    if not title_tokens:
        title_tokens = [t for t in norm_title.split() if len(t) > 1]

    for idx, lt in enumerate(local_tracks):
        if idx in used_indices:
            continue
        lt_norm_title = normalize_text(lt["title"])
        lt_clean_title = _clean_track_cmp(lt["title"])
        lt_norm_file = normalize_text(lt["file_name"])
        lt_norm_artist = normalize_text(lt["artist"])
        lt_title_words = lt_clean_title.split() or lt_norm_title.split()
        lt_num = re.sub(r"[^0-9]", "", lt["track_number"] or "").lstrip("0")

        title_score = 0
        if clean_title and lt_clean_title and (clean_title == lt_clean_title or clean_title in lt_clean_title or lt_clean_title in clean_title):
            title_score = 60
        elif norm_title and lt_norm_title and (norm_title == lt_norm_title or norm_title in lt_norm_title or lt_norm_title in norm_title):
            title_score = 60
        else:
            # 1) Whole-title fuzzy ratio (handles 1-2 char typos like 'Silhoutte' vs 'Silhouette' -> 0.96!)
            if clean_title and lt_clean_title:
                seq_ratio = SequenceMatcher(None, clean_title, lt_clean_title).ratio()
                if seq_ratio >= 0.78:
                    title_score = max(title_score, int(58 * seq_ratio))
            # 2) Token-level exact + typo-tolerant fuzzy overlap
            if title_score == 0 and title_tokens:
                hits = 0
                for tok in title_tokens:
                    if re.search(rf"\b{re.escape(tok)}\b", lt_norm_title) or re.search(rf"\b{re.escape(tok)}\b", lt_norm_file):
                        hits += 1
                    elif len(tok) >= 4 and any(SequenceMatcher(None, tok, w).ratio() >= 0.82 for w in lt_title_words if len(w) >= 4):
                        hits += 1
                ratio = hits / len(title_tokens)
                if ratio >= 0.6:
                    title_score = int(50 * ratio)

        # Artist match: exact substring OR token overlap (handles 'Yotto, Sansa' vs 'Yotto feat. Sansa'!)
        artist_score = 0
        if norm_artist and (norm_artist in lt_norm_artist or lt_norm_artist in norm_artist or norm_artist in lt_norm_file):
            artist_score = 20
        elif artist_tokens:
            lt_art_words = set(lt_norm_artist.split()) | set(lt_norm_file.split())
            a_hits = sum(
                1 for tok in artist_tokens
                if tok in lt_art_words or (len(tok) >= 4 and any(SequenceMatcher(None, tok, w).ratio() >= 0.84 for w in lt_art_words if len(w) >= 4))
            )
            if a_hits / len(artist_tokens) >= 0.65:
                artist_score = 20

        # Mandatory gate: require a real title match (or artist match + same track number)
        if title_score == 0 and not (artist_score >= 20 and clean_num and lt_num == clean_num):
            continue

        score = title_score + artist_score
        if lt["disc"] == disc:
            score += 8
        if clean_num and lt_num and clean_num == lt_num and lt["disc"] == disc:
            score += 12

        if score > best_score:
            best_score = score
            best_idx = idx

    if best_idx is not None and best_score >= 38:
        return best_idx
    return None
