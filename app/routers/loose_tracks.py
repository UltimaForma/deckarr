"""Loose Tracks duplicate inspector, bulk delete, release curation, library scan, and local media preview."""

import asyncio
import json
import logging
import math
import random
import re
import shutil
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import AudioAnalysisCache, LooseTrackCache, Release
from app.schemas import (
    ApplyLooseTrackIdentityRequest,
    BatchDeleteLooseTracksRequest,
    CurateTracksRequest,
    DeleteLooseTrackRequest,
    LooseTrackGrabRequest,
    SearchCandidateOut,
)
from app.services.audio_analyzer import (
    analyze_audio_file,
    cancel_analysis_job,
    get_analysis_job_status,
    start_loose_analysis_job,
)
from app.services.cue_parser import find_cue_for_audio_file
from app.services.fingerprint import (
    cancel_fingerprint_job,
    get_fingerprint_job_status,
    identify_track_acoustically,
    start_loose_fingerprint_job,
)
from app.services.importer import AUDIO_EXTENSIONS
from app.services.library_scanner import scan_existing_library
from app.services.loose_tracks import (
    apply_clean_loose_tracks,
    apply_loose_track_identity,
    curate_release_to_loose_tracks,
    delete_loose_track_file,
    delete_loose_tracks_batch,
    get_loose_tracks_dir,
    list_release_local_files,
    preview_clean_loose_tracks,
    relink_orphaned_analysis_cache,
    scan_loose_tracks_and_duplicates,
)
from app.utils import get_setting

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["loose-tracks"])

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".gif"}


def _allowed_media_roots(db: Session) -> list[Path]:
    roots = [
        Path(get_setting(db, "root_folder", "./music")).resolve(),
        Path(get_setting(db, "downloads_folder", "./downloads")).resolve(),
    ]
    for key in (
        "folder_artist_albums",
        "folder_series_mixed",
        "folder_series_unmixed",
        "folder_compilations",
        "folder_loose_tracks",
        "folder_dj_sets",
    ):
        raw = get_setting(db, key, "").strip()
        if raw and Path(raw).is_absolute():
            roots.append(Path(raw).resolve())
    return roots


@router.post("/library/scan")
def trigger_library_scan(
    scope: str = Query("all", pattern="^(all|artist|series_mixed|series_unmixed|compilation)$"),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Scan configured TrueNAS/Docker library folders and import existing albums into Deckarr."""
    try:
        return scan_existing_library(db, scope=scope)
    except Exception as exc:
        logger.exception("Library disk scan failed (scope=%s): %s", scope, exc)
        db.rollback()
        raise HTTPException(status_code=500, detail=f"Library scan failed: {exc}")


@router.get("/loose-tracks/report")
def get_loose_tracks_report(
    force: bool = Query(False, description="Force full mutagen re-read instead of incremental cache"),
    min_similarity: float = Query(90.0, ge=75.0, le=99.5, description="Minimum Chromaprint audio similarity %"),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    return scan_loose_tracks_and_duplicates(db, force_rescan=force, min_similarity=min_similarity)


@router.delete("/loose-tracks/file")
def remove_loose_track(payload: DeleteLooseTrackRequest, db: Session = Depends(get_db)) -> dict[str, Any]:
    try:
        return delete_loose_track_file(db, payload.file_path)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/loose-tracks/delete-batch")
def remove_loose_tracks_batch(
    payload: BatchDeleteLooseTracksRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    return delete_loose_tracks_batch(db, payload.file_paths)


@router.post("/loose-tracks/clean-preview")
def preview_clean_loose(
    payload: BatchDeleteLooseTracksRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    return preview_clean_loose_tracks(db, payload.file_paths)


@router.post("/loose-tracks/clean-apply")
def apply_clean_loose(
    payload: BatchDeleteLooseTracksRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    return apply_clean_loose_tracks(db, payload.file_paths)


@router.post("/loose-tracks/relink-cache")
def relink_loose_analysis_cache_endpoint(
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Recover and re-link orphaned AudioAnalysisCache (AI Structure / BPM / Fingerprint) rows."""
    return relink_orphaned_analysis_cache(db)


@router.post("/loose-tracks/fingerprint/start")
def start_loose_fingerprints(force: bool = Query(False)) -> dict[str, Any]:
    return start_loose_fingerprint_job(force=force)


@router.get("/loose-tracks/fingerprint/status")
def loose_fingerprints_status() -> dict[str, Any]:
    return get_fingerprint_job_status()


@router.post("/loose-tracks/fingerprint/cancel")
def loose_fingerprints_cancel() -> dict[str, Any]:
    return cancel_fingerprint_job()


@router.post("/loose-tracks/identify")
async def identify_loose_track(
    payload: DeleteLooseTrackRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    loose_dir = get_loose_tracks_dir(db).resolve()
    target = Path(payload.file_path).resolve()
    if loose_dir not in target.parents or not target.exists() or not target.is_file():
        raise HTTPException(status_code=400, detail="Audio file not found inside Loose Tracks folder.")
    return await identify_track_acoustically(db, target)


@router.post("/loose-tracks/apply-identity")
def apply_identified_loose_track(
    payload: ApplyLooseTrackIdentityRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    try:
        return apply_loose_track_identity(db, payload.file_path, payload.artist, payload.title)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/releases/{release_id}/files")
def get_release_local_files(release_id: int, db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    return list_release_local_files(db, rel)


@router.post("/releases/{release_id}/curate")
def curate_release(
    release_id: int,
    payload: CurateTracksRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    try:
        return curate_release_to_loose_tracks(
            db=db,
            release=rel,
            file_paths=payload.file_paths,
            mode=payload.mode,
            cleanup_after=payload.cleanup_after,
        )
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/audio/preview")
def preview_audio_file(
    path: str = Query(..., description="Absolute path to audio file inside library/downloads"),
    db: Session = Depends(get_db),
):
    target = Path(path).resolve()
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Audio file not found")
    if target.suffix.lower() not in AUDIO_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Unsupported audio format")

    if not any(root in target.parents or target == root for root in _allowed_media_roots(db)):
        raise HTTPException(status_code=403, detail="Access denied outside configured media folders")

    return FileResponse(str(target))


@router.get("/image/local")
def serve_local_cover(
    path: str = Query(..., description="Absolute path to local cover art image"),
    db: Session = Depends(get_db),
):
    """Serve cover.jpg / folder.jpg directly from configured library folders."""
    target = Path(path).resolve()
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Cover image not found")
    if target.suffix.lower() not in IMAGE_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Unsupported image format")

    if not any(root in target.parents or target == root for root in _allowed_media_roots(db)):
        raise HTTPException(status_code=403, detail="Access denied outside configured media folders")

    return FileResponse(str(target))


def _extract_embedded_artwork(audio_path: Path) -> Optional[tuple[bytes, str]]:
    """Extract embedded cover art bytes + mime type from FLAC, MP3/ID3, or MP4/M4A."""
    ext = audio_path.suffix.lower()
    try:
        if ext == ".flac":
            from mutagen.flac import FLAC

            audio = FLAC(str(audio_path))
            if audio.pictures:
                pic = next((p for p in audio.pictures if p.type == 3), audio.pictures[0])
                if pic and pic.data:
                    return bytes(pic.data), pic.mime or "image/jpeg"
        elif ext in {".mp3", ".aiff", ".aif"}:
            from mutagen.id3 import ID3

            tags = ID3(str(audio_path))
            apics = tags.getall("APIC")
            if apics:
                pic = next((p for p in apics if p.type == 3), apics[0])
                if pic and pic.data:
                    return bytes(pic.data), pic.mime or "image/jpeg"
        elif ext in {".m4a", ".mp4", ".aac"}:
            from mutagen.mp4 import MP4, MP4Cover

            audio = MP4(str(audio_path))
            covr = audio.tags.get("covr") if audio.tags else None
            if covr:
                raw = bytes(covr[0])
                fmt = getattr(covr[0], "imageformat", None)
                mime = "image/png" if fmt == MP4Cover.FORMAT_PNG or raw[:8] == b"\x89PNG\r\n\x1a\n" else "image/jpeg"
                return raw, mime
    except Exception:
        return None
    return None


@router.get("/audio/artwork")
def serve_audio_artwork(
    path: str = Query(..., description="Absolute path to audio file"),
    db: Session = Depends(get_db),
):
    """Serve embedded track cover art or sibling folder cover.jpg for Media Session / lockscreen display."""
    target = Path(path).resolve()
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Audio file not found")
    if target.suffix.lower() not in AUDIO_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Unsupported audio format")

    if not any(root in target.parents or target == root for root in _allowed_media_roots(db)):
        raise HTTPException(status_code=403, detail="Access denied outside configured media folders")

    # 1. Fast check for embedded cover art inside the audio file itself (essential for Loose Tracks!)
    embedded = _extract_embedded_artwork(target)
    if embedded:
        data, mime = embedded
        return Response(
            content=data,
            media_type=mime,
            headers={"Cache-Control": "public, max-age=86400"},
        )

    # 2. Fallback to sibling album folder cover image (cover.jpg, folder.jpg, front.jpg, etc.)
    folder = target.parent
    for stem in ("cover", "folder", "front", "album", "artwork"):
        for ext in (".jpg", ".jpeg", ".png", ".webp"):
            candidate = folder / f"{stem}{ext}"
            if candidate.exists() and candidate.is_file():
                return FileResponse(str(candidate), headers={"Cache-Control": "public, max-age=86400"})

    # 3. Clean fallback to Deckarr's high-res PNG app icon (Windows/Android Media Session prefers PNG over SVG)
    fallback_icon = Path(__file__).resolve().parent.parent / "static" / "icon-512.png"
    if fallback_icon.exists():
        return FileResponse(str(fallback_icon), media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})
    raise HTTPException(status_code=404, detail="Artwork not found")


@router.get("/audio/analyze")
async def analyze_audio_endpoint(
    path: str = Query(..., description="Absolute path to audio file"),
    force: bool = Query(False),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Compute (or return cached) 180-bar waveform peaks + measured BPM for a track."""
    target = Path(path).resolve()
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Audio file not found")
    if target.suffix.lower() not in AUDIO_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Unsupported audio format")

    if not any(root in target.parents or target == root for root in _allowed_media_roots(db)):
        raise HTTPException(status_code=403, detail="Access denied outside configured media folders")

    return await asyncio.to_thread(analyze_audio_file, db, target, force)


@router.get("/audio/cue")
def get_audio_cue_chapters(
    path: str = Query(..., description="Absolute path to continuous mix audio file"),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Return parsed .cue sheet chapters for an audio file if a matching .cue exists."""
    target = Path(path).resolve()
    if not target.exists() or not target.is_file():
        return {"has_cue": False, "tracks": []}
    if not any(root in target.parents or target == root for root in _allowed_media_roots(db)):
        raise HTTPException(status_code=403, detail="Access denied outside configured media folders")
    cue = find_cue_for_audio_file(target)
    if not cue:
        return {"has_cue": False, "tracks": []}
    return {"has_cue": True, **cue}


@router.post("/loose-tracks/analyze/start")
def start_loose_analysis(
    payload: BatchDeleteLooseTracksRequest,
    force: bool = Query(False),
) -> dict[str, Any]:
    return start_loose_analysis_job(file_paths=payload.file_paths, force=force)


@router.get("/loose-tracks/analyze/status")
def loose_analysis_status() -> dict[str, Any]:
    return get_analysis_job_status()


@router.post("/loose-tracks/analyze/cancel")
def loose_analysis_cancel() -> dict[str, Any]:
    return cancel_analysis_job()


@router.post("/loose-tracks/analyze-batch")
async def analyze_loose_tracks_batch(
    payload: BatchDeleteLooseTracksRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Analyze BPM, Camelot Key, waveform & Fake-FLAC transcode for a batch of Loose Tracks."""
    roots = _allowed_media_roots(db)
    analyzed = 0
    transcodes = 0
    results: list[dict[str, Any]] = []
    for raw in payload.file_paths[:40]:
        target = Path(raw).resolve()
        if not target.exists() or not target.is_file():
            continue
        if not any(r in target.parents or target == r for r in roots):
            continue
        try:
            res = await asyncio.to_thread(analyze_audio_file, db, target, False)
            analyzed += 1
            if res.get("is_transcode") is True:
                transcodes += 1
            results.append({
                "file_path": raw,
                "bpm": res.get("bpm"),
                "camelot_key": res.get("camelot_key", ""),
                "musical_key": res.get("musical_key", ""),
                "is_transcode": res.get("is_transcode"),
                "cutoff_khz": res.get("cutoff_khz"),
            })
        except Exception:
            pass
    return {"ok": True, "analyzed": analyzed, "transcodes": transcodes, "results": results}


class AutoMixPickRequest(BaseModel):
    current_path: Optional[str] = None
    current_bpm: Optional[float] = None
    current_camelot: Optional[str] = None
    current_energy: Optional[int] = None
    last_artist: Optional[str] = None
    played_paths: list[str] = Field(default_factory=list)
    count: int = Field(default=1, ge=1, le=20)
    bpm_min: Optional[float] = None
    bpm_max: Optional[float] = None
    set_arc: str = Field(default="auto")  # auto | warmup | peak_time | wave | afterhours
    set_step: int = Field(default=0, ge=0)


class AutoMixSuggestRequest(BaseModel):
    current_path: Optional[str] = None
    current_bpm: Optional[float] = None
    current_camelot: Optional[str] = None
    current_energy: Optional[int] = None
    last_artist: Optional[str] = None
    exclude_paths: list[str] = Field(default_factory=list)
    limit: int = Field(default=5, ge=1, le=20)
    bpm_min: Optional[float] = None
    bpm_max: Optional[float] = None
    shuffle_variety: bool = False
    set_arc: str = Field(default="auto")
    set_step: int = Field(default=0, ge=0)


_VALID_SET_ARCS = {"auto", "warmup", "peak_time", "wave", "afterhours"}


def _target_energy_for_arc(
    set_arc: str,
    set_step: int,
    cur_energy: Optional[int],
) -> tuple[float, str, float]:
    """
    Compute (target_energy 1..10, human phase label, preferred bpm delta) for a DJ Set Arc.
    """
    arc = (set_arc or "auto").strip().lower()
    if arc not in _VALID_SET_ARCS:
        arc = "auto"
    step = max(0, int(set_step or 0))

    if arc == "warmup":
        # Gradual sunrise/opener build: 4.0 -> 7.5 over ~10 tracks
        tgt = min(7.6, 4.0 + step * 0.36)
        return tgt, "Warm-Up Build", 1.2
    if arc == "peak_time":
        # Sustained high-energy club / festival peak: 8.3 -> 9.4
        tgt = min(9.4, 8.3 + (step % 6) * 0.22)
        return tgt, "Peak-Time", 1.0
    if arc == "wave":
        # Classic 2-hour festival rollercoaster: oscillates smoothly between 5.5 (breather) and 9.2 (climax)
        phase = math.sin((step - 1) * (2.0 * math.pi / 10.0))
        tgt = 7.35 + 1.85 * phase
        # Derivative tells us whether we're climbing or breathing
        slope = math.cos((step - 1) * (2.0 * math.pi / 10.0))
        lbl = "Wave Climb" if slope >= 0.15 else ("Wave Peak" if phase >= 0.4 else "Wave Breather")
        return tgt, lbl, (1.2 if slope >= 0 else -0.8)
    if arc == "afterhours":
        # Deep hypnotic late-night wind-down: 6.4 -> 3.4
        tgt = max(3.4, 6.4 - step * 0.34)
        return tgt, "Afterhours", -1.4

    # Default "auto" (Natural Flow): stay smooth within ±1 of current track with subtle lift
    if cur_energy is not None:
        tgt = float(cur_energy) + (0.35 if cur_energy < 7 else (-0.25 if cur_energy >= 9 else 0.1))
        return max(2.0, min(9.5, tgt)), "Natural Flow", 0.8
    return 6.8, "Natural Flow", 0.8


_CAMELOT_RE = re.compile(r"^(\d{1,2})([AB])$", re.IGNORECASE)


def _parse_camelot(code: Optional[str]) -> Optional[tuple[int, str]]:
    if not code:
        return None
    m = _CAMELOT_RE.match(code.strip())
    if not m:
        return None
    num = int(m.group(1))
    if not (1 <= num <= 12):
        return None
    return num, m.group(2).upper()


def _camelot_score(c1: Optional[tuple[int, str]], c2: Optional[tuple[int, str]]) -> tuple[float, str]:
    if not c1 or not c2:
        return 0.0, ""
    n1, l1 = c1
    n2, l2 = c2
    diff = min((n2 - n1) % 12, (n1 - n2) % 12)
    if l1 == l2 and diff == 0:
        return 54.0, f"{n1}{l1} Same Key"
    if l1 == l2 and diff == 1:
        step = "+1" if (n2 - n1) % 12 == 1 else "-1"
        return 50.0, f"{n1}{l1} → {n2}{l2} ({step} Harmonic)"
    if l1 != l2 and diff == 0:
        return 46.0, f"{n1}{l1} → {n2}{l2} (Relative Maj/Min)"
    if l1 == l2 and (n2 - n1) % 12 == 2:
        return 30.0, f"{n1}{l1} → {n2}{l2} (+2 Energy Boost)"
    if l1 != l2 and diff == 1:
        return 22.0, f"{n1}{l1} → {n2}{l2} (Diagonal)"
    if diff == 2:
        return 6.0, ""
    return -18.0, ""


def _load_automix_candidates(
    db: Session,
    excluded_paths: set[str],
    bpm_min: Optional[float] = None,
    bpm_max: Optional[float] = None,
) -> list[dict[str, Any]]:
    """Fast scalar join from SQLite cache for Auto-DJ & Live Suggestions."""
    def _query_rows():
        return (
            db.query(
                LooseTrackCache.file_path,
                LooseTrackCache.artist,
                LooseTrackCache.title,
                LooseTrackCache.file_name,
                LooseTrackCache.format,
                LooseTrackCache.duration_sec,
                LooseTrackCache.quality_rank,
                AudioAnalysisCache.bpm,
                AudioAnalysisCache.camelot_key,
                AudioAnalysisCache.musical_key,
                AudioAnalysisCache.loudness_lufs,
                AudioAnalysisCache.replaygain_db,
                AudioAnalysisCache.true_peak_db,
                AudioAnalysisCache.energy_score,
                AudioAnalysisCache.beat_offset_sec,
                AudioAnalysisCache.mix_in_sec,
                AudioAnalysisCache.mix_out_sec,
                AudioAnalysisCache.is_transcode,
                AudioAnalysisCache.ai_analyzed,
                AudioAnalysisCache.cue_source,
            )
            .outerjoin(AudioAnalysisCache, LooseTrackCache.file_path == AudioAnalysisCache.file_path)
            .all()
        )

    rows = _query_rows()
    if not rows:
        try:
            scan_loose_tracks_and_duplicates(db, force_refresh=False)
            rows = _query_rows()
        except Exception:
            rows = []

    candidates: list[dict[str, Any]] = []
    for r in rows:
        fp = r[0]
        if not fp or fp in excluded_paths:
            continue
        dur = float(r[5] or 0.0)
        # Skip >18 min continuous mixes or ultra-short <60s skits/intros
        if dur > 1080.0 or (0.0 < dur < 60.0):
            continue
        bpm_val = float(r[7]) if r[7] is not None else None
        if bpm_min is not None and bpm_val is not None and bpm_val < bpm_min:
            continue
        if bpm_max is not None and bpm_val is not None and bpm_val > bpm_max:
            continue
        artist = (r[1] or "").strip()
        title = (r[2] or "").strip()
        fname = (r[3] or Path(fp).name).strip()
        label = f"{artist} — {title}" if (artist and title and artist.lower() != "unknown artist") else Path(fname).stem
        candidates.append({
            "file_path": fp,
            "artist": artist,
            "title": title,
            "label": label,
            "format": r[4] or "",
            "duration_sec": dur,
            "quality_rank": int(r[6] or 20),
            "bpm": bpm_val,
            "camelot_key": r[8] or "",
            "musical_key": r[9] or "",
            "loudness_lufs": r[10],
            "replaygain_db": r[11],
            "true_peak_db": r[12],
            "energy_score": int(r[13]) if r[13] is not None else None,
            "beat_offset_sec": r[14],
            "mix_in_sec": r[15],
            "mix_out_sec": r[16],
            "is_transcode": r[17],
            "ai_analyzed": bool(r[18]),
            "cue_source": r[19] or "heuristic",
        })
    return candidates


def _resolve_seed_metadata(
    db: Session,
    current_path: Optional[str],
    current_bpm: Optional[float],
    current_camelot: Optional[str],
    last_artist: Optional[str],
    current_energy: Optional[int] = None,
) -> tuple[Optional[float], Optional[tuple[int, str]], str, str, Optional[int]]:
    """Resolve seed track BPM, Camelot Key, Artist, Title, and Energy Score from cache or filename."""
    cur_bpm = current_bpm
    cur_cam = _parse_camelot(current_camelot)
    cur_energy = int(current_energy) if current_energy is not None else None
    cur_artist_raw = (last_artist or "").strip()
    cur_title_raw = ""

    if current_path:
        cached_lt = (
            db.query(LooseTrackCache.artist, LooseTrackCache.title, LooseTrackCache.file_name)
            .filter(LooseTrackCache.file_path == current_path)
            .first()
        )
        if cached_lt:
            cur_artist_raw = (cached_lt[0] or cur_artist_raw).strip()
            cur_title_raw = (cached_lt[1] or "").strip()
        elif not cur_title_raw:
            stem = Path(current_path).stem
            # Strip leading track numbers like "01 - " or "01. "
            stem_clean = re.sub(r"^\d{1,3}[\s.\-_]+", "", stem).strip()
            if " - " in stem_clean:
                a_p, t_p = stem_clean.split(" - ", 1)
                cur_artist_raw = cur_artist_raw or a_p.strip()
                cur_title_raw = t_p.strip()
            else:
                cur_title_raw = stem_clean

        if cur_bpm is None or cur_cam is None or cur_energy is None:
            cached_cur = (
                db.query(AudioAnalysisCache.bpm, AudioAnalysisCache.camelot_key, AudioAnalysisCache.energy_score)
                .filter(AudioAnalysisCache.file_path == current_path)
                .first()
            )
            if cached_cur:
                if cur_bpm is None and cached_cur[0] is not None:
                    cur_bpm = float(cached_cur[0])
                if cur_cam is None and cached_cur[1]:
                    cur_cam = _parse_camelot(cached_cur[1])
                if cur_energy is None and cached_cur[2] is not None:
                    cur_energy = int(cached_cur[2])

    return cur_bpm, cur_cam, cur_artist_raw, cur_title_raw, cur_energy


def _score_automix_candidates(
    db: Session,
    candidates: list[dict[str, Any]],
    cur_bpm: Optional[float],
    cur_cam: Optional[tuple[int, str]],
    cur_artist_raw: str,
    cur_title_raw: str,
    jitter_max: float = 5.5,
    cur_energy: Optional[int] = None,
    set_arc: str = "auto",
    set_step: int = 0,
) -> list[tuple[float, int, dict[str, Any], str, list[dict[str, str]]]]:
    """Score candidate tracks using DJ Transition Brain, Camelot Wheel, BPM proximity, Energy Set Arc, and AI/DJ Cues."""
    from app.services.transition_graph import lookup_transition_bonuses, normalize_track_key

    cur_artist_norm = (cur_artist_raw or "").strip().lower()
    dj_bonuses = lookup_transition_bonuses(db, cur_artist_raw, cur_title_raw) if cur_title_raw else {}
    arc_norm = (set_arc or "auto").strip().lower()
    target_energy, arc_label, prefer_bpm_delta = _target_energy_for_arc(arc_norm, set_step, cur_energy)

    scored: list[tuple[float, int, dict[str, Any], str, list[dict[str, str]]]] = []
    for c in candidates:
        score = 0.0
        reasons: list[str] = []
        tags: list[dict[str, str]] = []

        # 0) Learned DJ Transition Graph & Last.fm similarity bonus!
        if dj_bonuses:
            ck = normalize_track_key(c.get("artist") or "", c.get("title") or "")
            t_hit = dj_bonuses.get(ck)
            if not t_hit and "|" in ck:
                t_hit = dj_bonuses.get("|" + ck.split("|", 1)[1])
            if t_hit:
                score += t_hit[0]
                reasons.append(t_hit[1])
                tags.append({"kind": "graph", "text": t_hit[1]})

        # 1) Harmonic Camelot match
        c_cam = _parse_camelot(c.get("camelot_key"))
        if cur_cam and c_cam:
            cs, cr = _camelot_score(cur_cam, c_cam)
            score += cs
            if cr:
                reasons.append(cr)
                tags.append({"kind": "key", "text": cr})
        elif c_cam:
            score += 4.0

        # 2) BPM beatmatch proximity (tight ±4 BPM sounds like a real club DJ!)
        c_bpm = c.get("bpm")
        if cur_bpm and c_bpm:
            diff = c_bpm - cur_bpm
            adiff = abs(diff)
            if adiff <= 1.2:
                score += 56.0
                lbl = f"{round(c_bpm)} BPM (Tight Lock)"
                reasons.append(lbl)
                tags.append({"kind": "bpm", "text": lbl})
            elif adiff <= 2.8:
                score += 46.0
                lbl = f"{round(cur_bpm)}→{round(c_bpm)} BPM"
                reasons.append(lbl)
                tags.append({"kind": "bpm", "text": lbl})
            elif adiff <= 4.5:
                score += 32.0
                lbl = f"{round(cur_bpm)}→{round(c_bpm)} BPM"
                reasons.append(lbl)
                tags.append({"kind": "bpm", "text": lbl})
            elif adiff <= 7.0:
                score += 14.0
                lbl = f"{round(cur_bpm)}→{round(c_bpm)} BPM"
                reasons.append(lbl)
                tags.append({"kind": "bpm", "text": lbl})
            else:
                score -= min(80.0, adiff * 4.5)
            # Arc-aware tempo direction bonus
            if prefer_bpm_delta > 0 and 0.0 <= diff <= 2.8 and cur_bpm < 142.0:
                score += 6.0
            elif prefer_bpm_delta < 0 and -2.8 <= diff <= 0.0 and cur_bpm > 118.0:
                score += 7.0
            elif -2.0 <= diff <= 0.0 and cur_bpm >= 140.0:
                score += 5.0
        elif c_bpm:
            score += 6.0

        # 2b) Energy Score (1..10) & DJ Set Arc progression
        c_energy = c.get("energy_score")
        if c_energy is not None:
            ediff = abs(float(c_energy) - target_energy)
            arc_weight = 1.0 if arc_norm == "auto" else 1.45
            if ediff <= 0.75:
                score += 24.0 * arc_weight
            elif ediff <= 1.5:
                score += 17.0 * arc_weight
            elif ediff <= 2.4:
                score += 6.0 * arc_weight
            else:
                score -= min(48.0, (ediff - 2.0) * 14.0 * arc_weight)

            # Avoid jarring sudden energy cliffs (±4+) even in Wave mode
            if cur_energy is not None and abs(c_energy - cur_energy) >= 4:
                score -= 18.0

            if ediff <= 1.6:
                if arc_norm != "auto":
                    e_lbl = f"⚡ E{c_energy} ({arc_label})"
                elif cur_energy is not None and c_energy != cur_energy:
                    e_lbl = f"⚡ E{cur_energy}→E{c_energy}"
                else:
                    e_lbl = f"⚡ E{c_energy}"
                reasons.append(e_lbl)
                tags.append({"kind": "energy", "text": e_lbl})

        # 3) Avoid same artist twice in a row
        cand_artist_norm = (c.get("artist") or "").strip().lower()
        if cur_artist_norm and cand_artist_norm and (
            cand_artist_norm == cur_artist_norm
            or cur_artist_norm in cand_artist_norm
            or cand_artist_norm in cur_artist_norm
        ):
            score -= 55.0

        # 4) Strongly prefer tracks with AI Structure/Downbeats or Manual/Rekordbox DJ Cues!
        if c.get("ai_analyzed") or c.get("cue_source") in ("manual", "dj_tag", "ai_allin1"):
            score += 28.0
            reasons.append("AI/DJ Cues")
            tags.append({"kind": "ai", "text": "AI/DJ Cues"})
        elif c.get("mix_out_sec") is not None and c.get("beat_offset_sec") is not None:
            score += 10.0
        if c.get("quality_rank", 20) >= 80 and c.get("is_transcode") is not True:
            score += 4.0

        # Compute clean 0-99% display score before random jitter
        max_ref = 178.0 if arc_norm != "auto" else 168.0
        if cur_bpm or cur_cam or dj_bonuses or cur_energy is not None:
            pct = int(round(max(25.0, min(99.0, 30.0 + (score / max_ref) * 66.0))))
        else:
            pct = int(round(max(50.0, min(94.0, 62.0 + (score / 75.0) * 30.0))))

        final_score = score + (random.uniform(0.0, jitter_max) if jitter_max > 0 else 0.0)
        scored.append((final_score, pct, c, " • ".join(reasons) if reasons else "Auto-DJ Match", tags))

    scored.sort(key=lambda x: x[0], reverse=True)
    return scored


@router.post("/audio/automix/pick")
def pick_automix_tracks(
    payload: AutoMixPickRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """
    Smart Auto-DJ track picker across the user's entire Loose Tracks library (no manual selection needed!).
    Uses Camelot Wheel harmonic compatibility, ±4-6 BPM beatmatch proximity, Energy Score & DJ Set Arc
    (Warm-Up, Peak-Time, Wave, Afterhours), and artist diversity to choose seamless next tracks on demand.
    """
    played_set = set(payload.played_paths or [])
    if payload.current_path:
        played_set.add(payload.current_path)

    candidates = _load_automix_candidates(db, played_set, payload.bpm_min, payload.bpm_max)
    if not candidates:
        return {"tracks": [], "pool_size": 0, "set_arc": payload.set_arc}

    cur_bpm, cur_cam, cur_artist_raw, cur_title_raw, cur_energy = _resolve_seed_metadata(
        db,
        payload.current_path,
        payload.current_bpm,
        payload.current_camelot,
        payload.last_artist,
        current_energy=payload.current_energy,
    )

    arc_norm = (payload.set_arc or "auto").strip().lower()
    if arc_norm not in _VALID_SET_ARCS:
        arc_norm = "auto"

    picked: list[dict[str, Any]] = []
    remaining = candidates
    base_step = max(0, int(payload.set_step or 0))

    for step_idx in range(payload.count):
        if not remaining:
            break
        cur_step = base_step + step_idx

        # Fresh Auto-DJ start (no current track yet): pick a strong analyzed opener matching the Set Arc's starting energy!
        if step_idx == 0 and not payload.current_path and cur_bpm is None and cur_cam is None:
            tgt_e, arc_lbl, _ = _target_energy_for_arc(arc_norm, cur_step, None)
            def _fits_opener_energy(c: dict[str, Any]) -> bool:
                if arc_norm == "auto":
                    return True
                es = c.get("energy_score")
                return es is not None and abs(float(es) - tgt_e) <= 1.8

            ai_arc_pool = [
                c for c in remaining
                if (c.get("ai_analyzed") or c.get("cue_source") in ("manual", "dj_tag"))
                and c["bpm"] and 110.0 <= c["bpm"] <= 150.0 and c["camelot_key"]
                and _fits_opener_energy(c)
            ]
            analyzed_arc_pool = [
                c for c in remaining
                if c["bpm"] and 110.0 <= c["bpm"] <= 150.0 and c["camelot_key"]
                and _fits_opener_energy(c)
            ]
            ai_pool = [
                c for c in remaining
                if (c.get("ai_analyzed") or c.get("cue_source") in ("manual", "dj_tag"))
                and c["bpm"] and 115.0 <= c["bpm"] <= 148.0 and c["camelot_key"]
            ]
            analyzed_pool = [
                c for c in remaining
                if c["bpm"] and 115.0 <= c["bpm"] <= 148.0 and c["camelot_key"]
            ]
            seed_pool = (
                ai_arc_pool if len(ai_arc_pool) >= 2
                else analyzed_arc_pool if len(analyzed_arc_pool) >= 4
                else ai_pool if len(ai_pool) >= 2
                else analyzed_pool if len(analyzed_pool) >= 5
                else remaining
            )
            random.shuffle(seed_pool)
            chosen = None
            for cand in seed_pool[:40]:
                if Path(cand["file_path"]).exists():
                    chosen = cand
                    break
            if not chosen:
                chosen = seed_pool[0]
            chosen = dict(chosen)
            e_tag = f" • ⚡ E{chosen['energy_score']}" if chosen.get("energy_score") else ""
            arc_tag = f"{arc_lbl} Opener" if arc_norm != "auto" else "Auto-DJ Opener"
            chosen["match_reason"] = (
                f"{arc_tag} • {round(chosen['bpm'])} BPM {chosen['camelot_key']}{e_tag}"
                if chosen.get("bpm") and chosen.get("camelot_key")
                else f"{arc_tag}{e_tag}"
            )
            chosen["match_pct"] = 95
            picked.append(chosen)
            remaining = [c for c in remaining if c["file_path"] != chosen["file_path"]]
            cur_bpm = chosen.get("bpm")
            cur_cam = _parse_camelot(chosen.get("camelot_key"))
            cur_energy = chosen.get("energy_score")
            cur_artist_raw = (chosen.get("artist") or "").strip()
            cur_title_raw = (chosen.get("title") or "").strip()
            continue

        scored = _score_automix_candidates(
            db,
            remaining,
            cur_bpm,
            cur_cam,
            cur_artist_raw,
            cur_title_raw,
            jitter_max=5.5,
            cur_energy=cur_energy,
            set_arc=arc_norm,
            set_step=cur_step + (1 if payload.current_path else 0),
        )
        # Pick weighted random among top 8 valid existing tracks
        top_valid = []
        for sc, pct, cand, rsn, _tags in scored[:30]:
            if Path(cand["file_path"]).exists():
                top_valid.append((sc, pct, cand, rsn))
                if len(top_valid) >= 8:
                    break
        if not top_valid:
            break

        # Softmax-like positive weights favoring the very best harmonic+BPM+Energy matches
        min_sc = top_valid[-1][0]
        weights = [max(1.0, (sc - min_sc + 4.0) ** 1.5) for sc, _, _, _ in top_valid]
        idx = random.choices(range(len(top_valid)), weights=weights, k=1)[0]
        _, chosen_pct, chosen, chosen_reason = top_valid[idx]
        chosen = dict(chosen)
        chosen["match_reason"] = chosen_reason
        chosen["match_pct"] = chosen_pct
        picked.append(chosen)

        remaining = [c for c in remaining if c["file_path"] != chosen["file_path"]]
        cur_bpm = chosen.get("bpm") or cur_bpm
        cur_cam = _parse_camelot(chosen.get("camelot_key")) or cur_cam
        cur_energy = chosen.get("energy_score") if chosen.get("energy_score") is not None else cur_energy
        cur_artist_raw = (chosen.get("artist") or "").strip()
        cur_title_raw = (chosen.get("title") or "").strip()

    return {"tracks": picked, "pool_size": len(candidates), "set_arc": arc_norm}


@router.post("/audio/automix/suggest")
def suggest_automix_tracks(
    payload: AutoMixSuggestRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """
    Return the Top N best-matching next tracks (Camelot Key + BPM + Energy Set Arc + DJ Transition Brain + AI Cues)
    for the Live DJ Suggestions panel next to the player queue.
    """
    excluded = set(payload.exclude_paths or [])
    if payload.current_path:
        excluded.add(payload.current_path)

    candidates = _load_automix_candidates(db, excluded, payload.bpm_min, payload.bpm_max)
    cur_bpm, cur_cam, cur_artist_raw, cur_title_raw, cur_energy = _resolve_seed_metadata(
        db,
        payload.current_path,
        payload.current_bpm,
        payload.current_camelot,
        payload.last_artist,
        current_energy=payload.current_energy,
    )
    arc_norm = (payload.set_arc or "auto").strip().lower()
    if arc_norm not in _VALID_SET_ARCS:
        arc_norm = "auto"
    tgt_energy, arc_phase, _ = _target_energy_for_arc(arc_norm, payload.set_step, cur_energy)

    seed_info = {
        "file_path": payload.current_path or "",
        "artist": cur_artist_raw,
        "title": cur_title_raw,
        "bpm": cur_bpm,
        "camelot_key": f"{cur_cam[0]}{cur_cam[1]}" if cur_cam else "",
        "energy_score": cur_energy,
        "set_arc": arc_norm,
        "target_energy": round(tgt_energy, 1),
        "arc_phase": arc_phase,
    }
    if not candidates:
        return {"seed": seed_info, "suggestions": [], "pool_size": 0}

    jitter = 16.0 if payload.shuffle_variety else 1.5
    scored = _score_automix_candidates(
        db,
        candidates,
        cur_bpm,
        cur_cam,
        cur_artist_raw,
        cur_title_raw,
        jitter_max=jitter,
        cur_energy=cur_energy,
        set_arc=arc_norm,
        set_step=payload.set_step,
    )

    suggestions: list[dict[str, Any]] = []
    seen_artists: set[str] = set()
    # First pass: enforce artist variety among the top suggestions so the Top 5 isn't 5 tracks by the same artist
    deferred: list[tuple[float, int, dict[str, Any], str, list[dict[str, str]]]] = []
    scan_limit = min(len(scored), max(40, payload.limit * 8))
    for item in scored[:scan_limit]:
        sc, pct, cand, rsn, tags = item
        if not Path(cand["file_path"]).exists():
            continue
        art_key = (cand.get("artist") or "").strip().lower()
        if art_key and art_key in seen_artists:
            deferred.append(item)
            continue
        if art_key:
            seen_artists.add(art_key)
        entry = dict(cand)
        entry["match_score"] = round(sc, 1)
        entry["match_pct"] = pct
        entry["match_reason"] = rsn
        entry["match_tags"] = tags
        suggestions.append(entry)
        if len(suggestions) >= payload.limit:
            break

    # Fallback pass if library is small and artist deduplication left fewer than limit
    if len(suggestions) < payload.limit and deferred:
        for sc, pct, cand, rsn, tags in deferred:
            entry = dict(cand)
            entry["match_score"] = round(sc, 1)
            entry["match_pct"] = pct
            entry["match_reason"] = rsn
            entry["match_tags"] = tags
            suggestions.append(entry)
            if len(suggestions) >= payload.limit:
                break

    return {
        "seed": seed_info,
        "suggestions": suggestions,
        "pool_size": len(candidates),
    }


# --- AI Music Structure (allin1_infer) & Manual / Rekordbox DJ Cuepoints ---


class ManualCueRequest(BaseModel):
    file_path: str
    mix_in_sec: Optional[float] = None
    mix_out_sec: Optional[float] = None
    snap_to_downbeat: bool = True
    reset_to_auto: bool = False


class AiStructureStartRequest(BaseModel):
    file_paths: list[str] = Field(default_factory=list)
    force: bool = False
    limit: Optional[int] = None
    model: str = "fast-librosa"


class RekordboxXmlImportRequest(BaseModel):
    xml_content: str


@router.post("/audio/ai-structure/analyze")
async def analyze_single_track_ai_structure(
    path: str = Query(..., description="Absolute path to audio file"),
    force: bool = Query(False),
    model: str = Query("fast-librosa"),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Run Music Structure + Downbeats analysis (fast-librosa or all-in-one-infer) on a single track."""
    from app.services.ai_structure import analyze_track_with_ai

    target = Path(path).resolve()
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Audio file not found")
    if target.suffix.lower() not in AUDIO_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Unsupported audio format")
    if not any(root in target.parents or target == root for root in _allowed_media_roots(db)):
        raise HTTPException(status_code=403, detail="Access denied outside configured media folders")

    try:
        return await asyncio.to_thread(analyze_track_with_ai, db, target, force, model)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@router.post("/audio/ai-structure/start")
def start_ai_structure_scan(payload: AiStructureStartRequest) -> dict[str, Any]:
    """Start a background AI Music Structure & Downbeat scan across selected or unanalyzed Loose Tracks."""
    from app.services.ai_structure import start_ai_structure_job

    return start_ai_structure_job(
        file_paths=payload.file_paths or None,
        force=payload.force,
        limit=payload.limit,
        model_name=payload.model or "harmonix-fold0",
    )


@router.get("/audio/ai-structure/status")
def ai_structure_scan_status() -> dict[str, Any]:
    from app.services.ai_structure import get_ai_structure_job_status

    return get_ai_structure_job_status()


@router.post("/audio/ai-structure/cancel")
def cancel_ai_structure_scan() -> dict[str, Any]:
    from app.services.ai_structure import cancel_ai_structure_job

    return cancel_ai_structure_job()


@router.post("/audio/cues")
def save_track_manual_cues(
    payload: ManualCueRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Save user-adjusted IN / OUT cue points (snapped to nearest AI downbeat) or reset to auto."""
    from app.services.dj_cues import save_manual_cues

    target = Path(payload.file_path).resolve()
    if not any(root in target.parents or target == root for root in _allowed_media_roots(db)):
        raise HTTPException(status_code=403, detail="Access denied outside configured media folders")
    try:
        return save_manual_cues(
            db=db,
            file_path=target,
            mix_in_sec=payload.mix_in_sec,
            mix_out_sec=payload.mix_out_sec,
            snap_to_downbeat=payload.snap_to_downbeat,
            reset_to_auto=payload.reset_to_auto,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@router.post("/audio/cues/import-rekordbox")
def import_rekordbox_cues_endpoint(
    payload: RekordboxXmlImportRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Import Hot Cues, Memory Cues & Beatgrids from a Pioneer Rekordbox XML collection export."""
    from app.services.dj_cues import import_rekordbox_xml_cues

    try:
        return import_rekordbox_xml_cues(db, payload.xml_content)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# --- DJ Transition Graph (Learn from Mix-Series, .cue sheets, Pasted Tracklists & Last.fm) ---


class PasteTracklistRequest(BaseModel):
    set_name: str = Field(default="Custom DJ Set", max_length=120)
    tracklist_text: str = Field(..., min_length=5)


@router.get("/audio/transitions/stats")
def get_dj_transition_stats(db: Session = Depends(get_db)) -> dict[str, Any]:
    """Return DJ Transition Graph statistics and top learned track-to-track pairs."""
    from app.services.transition_graph import get_transition_graph_stats

    return get_transition_graph_stats(db)


@router.post("/audio/transitions/rebuild")
def rebuild_dj_transition_graph(db: Session = Depends(get_db)) -> dict[str, Any]:
    """Index all Mix-Series, Compilations, and .cue sheets into the local DJ Transition Graph."""
    from app.services.transition_graph import rebuild_library_transition_graph

    return rebuild_library_transition_graph(db)


@router.post("/audio/transitions/paste")
def paste_dj_tracklist(payload: PasteTracklistRequest, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Learn weighted DJ track transitions from a copy-pasted DJ tracklist (1001Tracklists, YouTube, SoundCloud)."""
    from app.services.transition_graph import ingest_pasted_tracklist

    try:
        return ingest_pasted_tracklist(db, payload.set_name, payload.tracklist_text)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.delete("/audio/transitions/pasted")
def clear_pasted_dj_transitions(db: Session = Depends(get_db)) -> dict[str, Any]:
    """Clear only manually pasted DJ sets (preserves transitions learned from your local Mix-Series)."""
    from app.models import DjTransitionEdge

    deleted = (
        db.query(DjTransitionEdge)
        .filter(DjTransitionEdge.source_kind == "pasted")
        .delete(synchronize_session=False)
    )
    db.commit()
    return {"ok": True, "deleted_edges": deleted}


# --- Artist Discography Browser (Discogs + MusicBrainz) & Direct Loose Track Search/Download ---


class AddDiscographyAlbumRequest(BaseModel):
    artist: str = Field(..., min_length=1)
    title: str = Field(..., min_length=1)
    year: Optional[int] = None
    label: str = ""
    cover_url: str = ""
    release_type: str = "Album"
    discogs_artist_id: Optional[int] = None
    musicbrainz_artist_id: Optional[str] = None
    discogs_master_id: Optional[int] = None
    discogs_release_id: Optional[int] = None
    musicbrainz_release_group_id: Optional[str] = None


@router.get("/artists/discography")
async def get_artist_discography(
    artist: str = Query(..., min_length=1, description="Artist name (e.g. from Loose Tracks)"),
    discogs_artist_id: Optional[int] = Query(None),
    musicbrainz_artist_id: Optional[str] = Query(None),
    refresh: bool = Query(False),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Fetch full Discogs + MusicBrainz discography (Albums, Singles/EPs, Remixes, Compilations) with local ownership status."""
    from app.services.metadata.discography import fetch_artist_discography

    try:
        return await fetch_artist_discography(
            db=db,
            artist_name=artist,
            discogs_artist_id=discogs_artist_id,
            musicbrainz_artist_id=musicbrainz_artist_id,
            force_refresh=refresh,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.exception("Artist discography lookup failed for '%s': %s", artist, exc)
        raise HTTPException(status_code=500, detail=f"Discography lookup failed: {exc}")


@router.get("/artists/discography/tracks")
async def get_discography_release_tracks(
    discogs_master_id: Optional[int] = Query(None),
    discogs_release_id: Optional[int] = Query(None),
    musicbrainz_release_group_id: Optional[str] = Query(None),
    artist: str = Query(""),
    title: str = Query(""),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Expand tracklist for a single/EP/remix/album from Discogs or MusicBrainz and flag tracks already in Loose Tracks."""
    from app.services.metadata.discography import fetch_discography_release_tracks

    return await fetch_discography_release_tracks(
        db=db,
        discogs_master_id=discogs_master_id,
        discogs_release_id=discogs_release_id,
        musicbrainz_release_group_id=musicbrainz_release_group_id,
        artist_name=artist,
        release_title=title,
    )


@router.post("/artists/discography/add-album")
def add_discography_album_to_library(
    payload: AddDiscographyAlbumRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Ensure Artist + Album exist in Artist Albums library so user can immediately search/download full albums."""
    from app.services.metadata.discography import ensure_artist_album_in_library

    try:
        return ensure_artist_album_in_library(
            db=db,
            artist_name=payload.artist,
            album_title=payload.title,
            year=payload.year,
            label=payload.label,
            cover_url=payload.cover_url,
            release_type=payload.release_type,
            discogs_artist_id=payload.discogs_artist_id,
            musicbrainz_artist_id=payload.musicbrainz_artist_id,
            discogs_master_id=payload.discogs_master_id,
            discogs_release_id=payload.discogs_release_id,
            musicbrainz_release_group_id=payload.musicbrainz_release_group_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/loose-tracks/search", response_model=list[SearchCandidateOut])
async def search_loose_track_endpoint(
    artist: str = Query(""),
    title: str = Query(""),
    q: str = Query(""),
    db: Session = Depends(get_db),
):
    """Interactive indexer search (Soulseek/slskd + Prowlarr/Torznab/Newznab) for an individual Loose Track / Single / EP / Remix."""
    from app.services.indexers.search_manager import search_loose_track_candidates

    candidates = await search_loose_track_candidates(db, artist=artist, track_title=title, custom_query=q)
    return [SearchCandidateOut(**c) for c in candidates]


@router.post("/loose-tracks/grab")
async def grab_loose_track_endpoint(
    payload: LooseTrackGrabRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Send a chosen Loose Track / Single / EP / Remix candidate to the download client for auto-import into Loose Tracks."""
    from app.services.indexers.search_manager import grab_loose_track_candidate

    try:
        dl = await grab_loose_track_candidate(
            db=db,
            artist=payload.artist,
            track_title=payload.title,
            candidate=payload.candidate.model_dump(),
        )
        return {"ok": True, "download_id": dl.id, "title": dl.title}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# --- Live Mix Recording (Studio Transcode + Automatic .cue Tracklist) ---


def _sanitize_mix_filename(raw: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', " ", (raw or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    return cleaned[:120] or f"Deckarr Live Mix {datetime.now(timezone.utc).strftime('%Y-%m-%d %H-%M')}"


def _format_cue_timestamp(sec: float) -> str:
    """Format seconds as standard CUE sheet MM:SS:FF (75 CD frames per second)."""
    s = max(0.0, float(sec or 0.0))
    total_frames = int(round(s * 75.0))
    frames = total_frames % 75
    total_secs = total_frames // 75
    secs = total_secs % 60
    mins = total_secs // 60
    return f"{mins:02d}:{secs:02d}:{frames:02d}"


def _cue_escape(text: str) -> str:
    return (text or "").replace('"', "'").replace("\r", " ").replace("\n", " ").strip()


def build_cue_sheet_text(
    mix_title: str,
    performer: str,
    audio_filename: str,
    tracks: list[dict[str, Any]],
) -> str:
    """Build a standards-compliant .cue sheet for Plexamp, foobar2000, and car audio players."""
    ext = Path(audio_filename).suffix.lower()
    file_type = "MP3" if ext == ".mp3" else "WAVE"
    year_str = datetime.now(timezone.utc).strftime("%Y")

    lines = [
        'REM GENRE "Electronic"',
        f"REM DATE {year_str}",
        'REM COMMENT "Recorded live with Deckarr Dual-Deck AI DJ"',
        f'PERFORMER "{_cue_escape(performer or "Deckarr Auto-DJ")}"',
        f'TITLE "{_cue_escape(mix_title or "Deckarr Live Mix")}"',
        f'FILE "{_cue_escape(audio_filename)}" {file_type}',
    ]

    valid_tracks = [t for t in (tracks or []) if isinstance(t, dict)]
    if not valid_tracks:
        valid_tracks = [{"artist": performer or "Deckarr Auto-DJ", "title": mix_title or "Live Mix", "start_sec": 0.0}]

    # Ensure monotonic timestamps and Track 01 anchored at 00:00:00
    last_sec = -1.0
    for idx, tr in enumerate(valid_tracks, start=1):
        raw_sec = 0.0 if idx == 1 else max(0.0, float(tr.get("start_sec") or 0.0))
        if raw_sec <= last_sec:
            raw_sec = last_sec + 1.0
        last_sec = raw_sec
        artist = _cue_escape(str(tr.get("artist") or "Unknown Artist"))
        title = _cue_escape(str(tr.get("title") or tr.get("label") or f"Track {idx:02d}"))
        lines.append(f"  TRACK {idx:02d} AUDIO")
        lines.append(f'    TITLE "{title}"')
        lines.append(f'    PERFORMER "{artist}"')
        lines.append(f"    INDEX 01 {_format_cue_timestamp(raw_sec)}")

    return "\n".join(lines) + "\n"


def _get_recorded_mixes_dir(db: Session) -> Path:
    from app.config import config as app_config
    from app.utils import get_setting

    music_root = Path(get_setting(db, "music_dir", str(app_config.music_dir)) or str(app_config.music_dir))
    target = music_root / "Recorded Mixes"
    try:
        target.mkdir(parents=True, exist_ok=True)
        return target.resolve()
    except OSError:
        fallback = Path(app_config.config_dir) / "recorded_mixes"
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback.resolve()


@router.post("/audio/recordings/save")
async def save_recorded_mix(
    audio: UploadFile = File(...),
    title: str = Form("Deckarr Live Mix"),
    performer: str = Form("Deckarr Auto-DJ"),
    format: str = Form("mp3"),
    tracks_json: str = Form("[]"),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """
    Receive a live-recorded DJ mix blob from the Web UI, transcode cleanly via FFmpeg into
    MP3 320 kbps / FLAC Lossless / M4A 256 kbps / WAV, embed tags, and write the matching
    .cue sheet & readable .txt tracklist into <Music Dir>/Recorded Mixes/.
    """
    from app.models import HistoryEvent

    fmt = (format or "mp3").strip().lower()
    if fmt not in {"mp3", "flac", "m4a", "wav"}:
        fmt = "mp3"

    try:
        tracks = json.loads(tracks_json or "[]")
        if not isinstance(tracks, list):
            tracks = []
    except Exception:
        tracks = []

    safe_title = _sanitize_mix_filename(title)
    safe_performer = (performer or "Deckarr Auto-DJ").strip()[:120]
    rec_root = _get_recorded_mixes_dir(db)

    # Ensure unique subfolder so repeated mixes never overwrite an existing recording
    mix_dir = rec_root / safe_title
    suffix_n = 2
    while mix_dir.exists():
        mix_dir = rec_root / f"{safe_title} ({suffix_n})"
        suffix_n += 1
    mix_dir.mkdir(parents=True, exist_ok=True)

    final_base = mix_dir.name
    audio_filename = f"{final_base}.{fmt}"
    cue_filename = f"{final_base}.cue"
    txt_filename = f"{final_base} - Tracklist.txt"
    out_audio_path = mix_dir / audio_filename
    out_cue_path = mix_dir / cue_filename
    out_txt_path = mix_dir / txt_filename

    # Stream upload to /tmp first (safe for non-root Docker containers & large 1-hour mixes)
    tmp_in = Path(tempfile.mkstemp(prefix="deckarr_rec_", suffix=".webm", dir=tempfile.gettempdir())[1])
    try:
        with tmp_in.open("wb") as fh:
            while True:
                chunk = await audio.read(1024 * 1024)
                if not chunk:
                    break
                fh.write(chunk)

        if not shutil.which("ffmpeg"):
            raise HTTPException(status_code=500, detail="FFmpeg is not installed on the server.")

        year_str = datetime.now(timezone.utc).strftime("%Y")
        cmd = [
            "ffmpeg",
            "-y",
            "-v", "error",
            "-i", str(tmp_in),
            "-vn",
            "-ar", "44100",
            "-ac", "2",
            "-metadata", f"title={safe_title}",
            "-metadata", f"artist={safe_performer}",
            "-metadata", f"album={safe_title}",
            "-metadata", "genre=Electronic",
            "-metadata", f"date={year_str}",
        ]
        if fmt == "mp3":
            cmd += ["-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3"]
        elif fmt == "flac":
            cmd += ["-c:a", "flac", "-compression_level", "5"]
        elif fmt == "m4a":
            cmd += ["-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"]
        else:
            cmd += ["-c:a", "pcm_s16le"]
        cmd.append(str(out_audio_path))

        proc = await asyncio.to_thread(
            subprocess.run,
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=900,
        )
        if proc.returncode != 0 or not out_audio_path.exists():
            err_msg = (proc.stderr or b"").decode("utf-8", errors="ignore").strip()
            raise HTTPException(status_code=500, detail=f"FFmpeg transcode failed: {err_msg or 'unknown error'}")
    finally:
        try:
            tmp_in.unlink(missing_ok=True)
        except OSError:
            pass

    cue_text = build_cue_sheet_text(safe_title, safe_performer, audio_filename, tracks)
    out_cue_path.write_text(cue_text, encoding="utf-8", newline="\n")

    txt_lines = [f"{safe_title} — {safe_performer}", "=" * 48, ""]
    for idx, tr in enumerate(tracks or [], start=1):
        ts = _format_cue_timestamp(0.0 if idx == 1 else float(tr.get("start_sec") or 0.0))[:5]
        art = str(tr.get("artist") or "Unknown Artist").strip()
        ttl = str(tr.get("title") or tr.get("label") or f"Track {idx:02d}").strip()
        txt_lines.append(f"{idx:02d}. [{ts}] {art} — {ttl}")
    out_txt_path.write_text("\n".join(txt_lines) + "\n", encoding="utf-8", newline="\n")

    size_bytes = out_audio_path.stat().st_size
    db.add(
        HistoryEvent(
            event_type="imported",
            title=f"Recorded DJ Mix: {safe_title}",
            details=f"Saved {audio_filename} ({round(size_bytes / (1024 * 1024), 1)} MB) + .cue ({len(tracks)} track(s)) to {mix_dir}",
        )
    )
    db.commit()

    from urllib.parse import quote

    return {
        "ok": True,
        "title": safe_title,
        "performer": safe_performer,
        "format": fmt.upper(),
        "folder": str(mix_dir),
        "audio_path": str(out_audio_path),
        "cue_path": str(out_cue_path),
        "audio_filename": audio_filename,
        "cue_filename": cue_filename,
        "size_bytes": size_bytes,
        "track_count": len(tracks),
        "cue_text": cue_text,
        "download_audio_url": f"/api/audio/recordings/download?path={quote(str(out_audio_path), safe='')}",
        "download_cue_url": f"/api/audio/recordings/download?path={quote(str(out_cue_path), safe='')}",
    }


@router.get("/audio/recordings")
def list_recorded_mixes(db: Session = Depends(get_db)) -> dict[str, Any]:
    """List previously saved mixes inside <Music Dir>/Recorded Mixes."""
    from urllib.parse import quote

    rec_root = _get_recorded_mixes_dir(db)
    items: list[dict[str, Any]] = []
    if rec_root.exists():
        for entry in sorted(rec_root.iterdir(), key=lambda p: p.stat().st_mtime if p.exists() else 0, reverse=True):
            if not entry.is_dir():
                continue
            audio_file = next(
                (f for f in sorted(entry.iterdir()) if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS),
                None,
            )
            if not audio_file:
                continue
            cue_file = audio_file.with_suffix(".cue")
            st = audio_file.stat()
            items.append({
                "title": entry.name,
                "audio_path": str(audio_file),
                "audio_filename": audio_file.name,
                "format": audio_file.suffix.lstrip(".").upper(),
                "size_bytes": st.st_size,
                "created_ts": st.st_mtime,
                "has_cue": cue_file.exists(),
                "cue_path": str(cue_file) if cue_file.exists() else "",
                "download_audio_url": f"/api/audio/recordings/download?path={quote(str(audio_file), safe='')}",
                "download_cue_url": f"/api/audio/recordings/download?path={quote(str(cue_file), safe='')}" if cue_file.exists() else "",
            })
    return {"folder": str(rec_root), "recordings": items}


@router.get("/audio/recordings/download")
def download_recorded_mix_file(
    path: str = Query(..., description="Absolute path inside Recorded Mixes folder"),
    db: Session = Depends(get_db),
):
    """Download a saved mix audio file or .cue sheet directly."""
    rec_root = _get_recorded_mixes_dir(db)
    target = Path(path).resolve()
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Recorded file not found")
    if rec_root not in target.parents:
        raise HTTPException(status_code=403, detail="Access denied outside Recorded Mixes folder")
    if target.suffix.lower() not in (AUDIO_EXTENSIONS | {".cue", ".txt"}):
        raise HTTPException(status_code=400, detail="Unsupported file type")
    return FileResponse(str(target), filename=target.name)


# --- Smart Crates & Rekordbox XML / M3U8 Export ---

_SMART_CRATES_SETTING_KEY = "smart_crates_json"

_DEFAULT_SMART_CRATES: list[dict[str, Any]] = [
    {
        "id": "peak-time-trance",
        "name": "Peak-Time Trance",
        "icon": "🔥",
        "search": "",
        "bpm_min": 136,
        "bpm_max": 144,
        "camelot_key": "",
        "energy_min": 8,
        "energy_max": 10,
        "flac_only": False,
        "ai_only": False,
        "exclude_transcodes": True,
        "set_arc": "peak_time",
    },
    {
        "id": "warm-up-deep",
        "name": "Warm-Up & Deep",
        "icon": "🌅",
        "search": "",
        "bpm_min": 118,
        "bpm_max": 129,
        "camelot_key": "",
        "energy_min": 4,
        "energy_max": 6,
        "flac_only": False,
        "ai_only": False,
        "exclude_transcodes": True,
        "set_arc": "warmup",
    },
    {
        "id": "ai-lossless-ready",
        "name": "AI TrackSense FLAC",
        "icon": "🧠",
        "search": "",
        "bpm_min": None,
        "bpm_max": None,
        "camelot_key": "",
        "energy_min": None,
        "energy_max": None,
        "flac_only": True,
        "ai_only": True,
        "exclude_transcodes": True,
        "set_arc": "auto",
    },
    {
        "id": "afterhours-chill",
        "name": "Afterhours Chill",
        "icon": "🌙",
        "search": "",
        "bpm_min": None,
        "bpm_max": None,
        "camelot_key": "",
        "energy_min": 1,
        "energy_max": 4,
        "flac_only": False,
        "ai_only": False,
        "exclude_transcodes": False,
        "set_arc": "afterhours",
    },
]


def _load_smart_crates(db: Session) -> list[dict[str, Any]]:
    from app.utils import get_setting, set_setting

    raw = get_setting(db, _SMART_CRATES_SETTING_KEY, "")
    if not raw:
        set_setting(db, _SMART_CRATES_SETTING_KEY, json.dumps(_DEFAULT_SMART_CRATES))
        db.commit()
        return [dict(c) for c in _DEFAULT_SMART_CRATES]
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [c for c in parsed if isinstance(c, dict) and c.get("id") and c.get("name")]
    except Exception:
        pass
    return [dict(c) for c in _DEFAULT_SMART_CRATES]


def _save_smart_crates(db: Session, crates: list[dict[str, Any]]) -> None:
    from app.utils import set_setting

    set_setting(db, _SMART_CRATES_SETTING_KEY, json.dumps(crates))
    db.commit()


class SmartCrateSaveRequest(BaseModel):
    id: Optional[str] = None
    name: str = Field(..., min_length=1, max_length=80)
    icon: str = Field(default="📦", max_length=8)
    search: str = ""
    bpm_min: Optional[float] = None
    bpm_max: Optional[float] = None
    camelot_key: str = ""
    energy_min: Optional[int] = Field(default=None, ge=1, le=10)
    energy_max: Optional[int] = Field(default=None, ge=1, le=10)
    flac_only: bool = False
    ai_only: bool = False
    exclude_transcodes: bool = False
    set_arc: str = "auto"


class ExportTracksRequest(BaseModel):
    file_paths: list[str] = Field(default_factory=list)
    playlist_name: str = Field(default="Deckarr Collection", max_length=120)
    path_prefix_from: str = ""
    path_prefix_to: str = ""
    include_smart_crates: bool = True
    harmonic_sort: bool = False


@router.get("/smart-crates")
def get_smart_crates_endpoint(db: Session = Depends(get_db)) -> dict[str, Any]:
    """List all saved Smart Crates (synced across Web UI & Desktop Player)."""
    return {"crates": _load_smart_crates(db)}


@router.post("/smart-crates")
def save_smart_crate_endpoint(
    payload: SmartCrateSaveRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Create or update a Smart Crate filter definition."""
    crates = _load_smart_crates(db)
    name_clean = payload.name.strip()
    if not name_clean:
        raise HTTPException(status_code=400, detail="Crate name cannot be empty.")

    slug_base = re.sub(r"[^a-z0-9]+", "-", name_clean.lower()).strip("-") or "crate"
    crate_id = (payload.id or "").strip()
    if not crate_id:
        existing_ids = {c.get("id") for c in crates}
        crate_id = slug_base
        n = 2
        while crate_id in existing_ids:
            crate_id = f"{slug_base}-{n}"
            n += 1

    arc = (payload.set_arc or "auto").strip().lower()
    if arc not in _VALID_SET_ARCS:
        arc = "auto"

    entry = {
        "id": crate_id,
        "name": name_clean,
        "icon": (payload.icon or "📦").strip()[:4] or "📦",
        "search": (payload.search or "").strip(),
        "bpm_min": payload.bpm_min,
        "bpm_max": payload.bpm_max,
        "camelot_key": (payload.camelot_key or "").strip(),
        "energy_min": payload.energy_min,
        "energy_max": payload.energy_max,
        "flac_only": bool(payload.flac_only),
        "ai_only": bool(payload.ai_only),
        "exclude_transcodes": bool(payload.exclude_transcodes),
        "set_arc": arc,
    }

    updated = False
    for i, c in enumerate(crates):
        if c.get("id") == crate_id:
            crates[i] = entry
            updated = True
            break
    if not updated:
        crates.append(entry)

    _save_smart_crates(db, crates)
    return {"ok": True, "crate": entry, "crates": crates}


@router.delete("/smart-crates/{crate_id}")
def delete_smart_crate_endpoint(
    crate_id: str,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Delete a saved Smart Crate."""
    crates = _load_smart_crates(db)
    remaining = [c for c in crates if c.get("id") != crate_id]
    if len(remaining) == len(crates):
        raise HTTPException(status_code=404, detail="Smart Crate not found.")
    _save_smart_crates(db, remaining)
    return {"ok": True, "crates": remaining}


@router.post("/audio/export/rekordbox")
def export_rekordbox_xml_endpoint(
    payload: ExportTracksRequest,
    db: Session = Depends(get_db),
) -> Response:
    """Export analyzed BPM, Camelot Keys, Energy Stars, AI Downbeats, IN/OUT Cues & Smart Crates as rekordbox.xml."""
    from app.services.dj_cues import export_rekordbox_xml

    crates = _load_smart_crates(db) if payload.include_smart_crates else []
    xml_text, count = export_rekordbox_xml(
        db=db,
        file_paths=payload.file_paths or None,
        playlist_name=payload.playlist_name or "Deckarr Collection",
        path_prefix_from=payload.path_prefix_from,
        path_prefix_to=payload.path_prefix_to,
        smart_crates=crates,
    )
    safe_name = re.sub(r"[^A-Za-z0-9._ -]+", "_", payload.playlist_name or "deckarr_rekordbox").strip(" _") or "deckarr_rekordbox"
    fname = f"{safe_name}.xml" if not safe_name.lower().endswith(".xml") else safe_name
    return Response(
        content=xml_text.encode("utf-8"),
        media_type="application/xml; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{fname}"',
            "X-Deckarr-Track-Count": str(count),
        },
    )


@router.post("/audio/export/m3u8")
def export_m3u8_endpoint(
    payload: ExportTracksRequest,
    db: Session = Depends(get_db),
) -> Response:
    """Export tracks as a UTF-8 #EXTM3U (.m3u8) playlist with optional harmonic sorting & path remapping."""
    from app.services.dj_cues import export_m3u8_playlist

    m3u_text, count = export_m3u8_playlist(
        db=db,
        file_paths=payload.file_paths or None,
        playlist_name=payload.playlist_name or "Deckarr Playlist",
        path_prefix_from=payload.path_prefix_from,
        path_prefix_to=payload.path_prefix_to,
        harmonic_sort=bool(payload.harmonic_sort),
    )
    safe_name = re.sub(r"[^A-Za-z0-9._ -]+", "_", payload.playlist_name or "deckarr_playlist").strip(" _") or "deckarr_playlist"
    fname = f"{safe_name}.m3u8" if not safe_name.lower().endswith(".m3u8") else safe_name
    return Response(
        content=m3u_text.encode("utf-8"),
        media_type="audio/x-mpegurl; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{fname}"',
            "X-Deckarr-Track-Count": str(count),
        },
    )
