"""API routes for DJ Sets & Radio Shows Downloader (yt-dlp + Auto-.cue), Set Tracklist Remake & Electronic Charts."""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import DjSetItem, DjSetSubscription
from app.services.charts import get_electronic_chart
from app.services.dj_sets import (
    POPULAR_RADIO_PRESETS,
    check_subscription_now,
    detect_platform,
    extract_tracklist_from_text,
    get_dj_sets_dir,
    inspect_set_tracklist,
    queue_dj_set_download,
    serialize_dj_set,
    serialize_subscription,
    update_dj_set_tracklist,
)
from app.services.transition_graph import ingest_pasted_tracklist

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["dj-sets-charts"])


class DjSetDownloadRequest(BaseModel):
    url: str = Field(..., min_length=8, max_length=1024)
    audio_format: str = Field(default="mp3", pattern="^(mp3|m4a|flac|opus)$")
    manual_tracklist: str = ""


class DjSetTracklistRequest(BaseModel):
    raw_tracklist: str = Field(..., min_length=4)


class InspectTracklistRequest(BaseModel):
    set_title: str = Field(default="Pasted DJ Set", max_length=200)
    raw_tracklist: str = Field(..., min_length=4)
    train_brain: bool = False


class DjSetSubscriptionCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=255)
    source_url: str = Field(..., min_length=8, max_length=1024)
    audio_format: str = Field(default="mp3", pattern="^(mp3|m4a|flac|opus)$")
    auto_download: bool = True
    max_episodes: int = Field(default=3, ge=1, le=15)
    check_now: bool = True


class MissingTrackItem(BaseModel):
    artist: str = ""
    title: str = ""


class BatchGrabMissingRequest(BaseModel):
    tracks: list[MissingTrackItem] = Field(default_factory=list)


@router.get("/dj-sets")
def list_dj_sets(db: Session = Depends(get_db)) -> dict[str, Any]:
    """List all DJ Sets & Radio Shows, followed subscriptions, and popular radio show presets."""
    items = (
        db.query(DjSetItem)
        .order_by(DjSetItem.created_at.desc(), DjSetItem.id.desc())
        .limit(200)
        .all()
    )
    subs = db.query(DjSetSubscription).order_by(DjSetSubscription.name.asc()).all()
    counts_raw = (
        db.query(DjSetItem.subscription_id, func.count(DjSetItem.id))
        .filter(DjSetItem.subscription_id.isnot(None))
        .group_by(DjSetItem.subscription_id)
        .all()
    )
    sub_counts = {sid: cnt for sid, cnt in counts_raw}

    return {
        "sets": [serialize_dj_set(it) for it in items],
        "subscriptions": [serialize_subscription(s, sub_counts.get(s.id, 0)) for s in subs],
        "presets": POPULAR_RADIO_PRESETS,
        "dj_sets_folder": str(get_dj_sets_dir(db)),
    }


@router.post("/dj-sets/download")
def download_dj_set(payload: DjSetDownloadRequest, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Queue a SoundCloud / Mixcloud / YouTube DJ set download with automatic metadata, cover art & .cue generation."""
    try:
        item = queue_dj_set_download(
            db=db,
            source_url=payload.url,
            audio_format=payload.audio_format,
            manual_tracklist=payload.manual_tracklist,
        )
        return {"ok": True, "set": serialize_dj_set(item)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/dj-sets/{set_id}/retry")
def retry_dj_set_download(set_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    item = db.query(DjSetItem).filter(DjSetItem.id == set_id).first()
    if item is None:
        raise HTTPException(status_code=404, detail="DJ Set niet gevonden.")
    updated = queue_dj_set_download(
        db=db,
        source_url=item.source_url,
        audio_format=item.audio_format or "mp3",
        subscription_id=item.subscription_id,
    )
    return {"ok": True, "set": serialize_dj_set(updated)}


@router.post("/dj-sets/{set_id}/tracklist")
def save_dj_set_tracklist(
    set_id: int,
    payload: DjSetTracklistRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Attach/edit a pasted tracklist on a DJ set, regenerate its .cue chapters, and train the DJ Transition Brain."""
    try:
        return update_dj_set_tracklist(db, set_id, payload.raw_tracklist)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/dj-sets/{set_id}/inspect")
def inspect_downloaded_dj_set(set_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Inspect ownership of every track in a downloaded DJ set + build a Local FLAC Remake queue."""
    item = db.query(DjSetItem).filter(DjSetItem.id == set_id).first()
    if item is None:
        raise HTTPException(status_code=404, detail="DJ Set niet gevonden.")

    try:
        tracks = json.loads(item.tracklist_json or "[]")
    except Exception:
        tracks = []

    if not tracks and item.local_cue_path and Path(item.local_cue_path).exists():
        from app.services.cue_parser import parse_cue_file

        cue = parse_cue_file(Path(item.local_cue_path))
        tracks = [
            {
                "number": i + 1,
                "start_sec": ch.get("start_sec"),
                "artist": ch.get("artist") or "",
                "title": ch.get("title") or "",
                "is_id": False,
            }
            for i, ch in enumerate(cue.get("tracks", []))
        ]

    res = inspect_set_tracklist(db, tracks, set_title=item.title)
    res["set"] = serialize_dj_set(item)
    return res


@router.delete("/dj-sets/{set_id}")
def delete_dj_set(
    set_id: int,
    delete_files: bool = Query(False, description="Only delete audio files from disk when explicitly confirmed"),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    item = db.query(DjSetItem).filter(DjSetItem.id == set_id).first()
    if item is None:
        raise HTTPException(status_code=404, detail="DJ Set niet gevonden.")

    deleted_files = False
    if delete_files and item.local_audio_path:
        dj_root = get_dj_sets_dir(db).resolve()
        audio_p = Path(item.local_audio_path).resolve()
        # Safety guardrail: strictly only delete inside configured DJ Sets directory
        if dj_root in audio_p.parents:
            parent_dir = audio_p.parent
            for f in (audio_p, Path(item.local_cue_path) if item.local_cue_path else None, Path(item.local_cover_path) if item.local_cover_path else None):
                if f and f.exists() and f.is_file() and dj_root in f.resolve().parents:
                    try:
                        f.unlink()
                        deleted_files = True
                    except Exception:
                        pass
            # Clean up now-empty set subfolder
            if parent_dir != dj_root and dj_root in parent_dir.parents:
                try:
                    if not any(parent_dir.iterdir()):
                        shutil.rmtree(parent_dir, ignore_errors=True)
                except Exception:
                    pass

    db.delete(item)
    db.commit()
    return {"ok": True, "deleted_files": deleted_files}


@router.post("/dj-sets/inspect-tracklist")
def inspect_pasted_tracklist_endpoint(
    payload: InspectTracklistRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Inspect any pasted 1001Tracklists / SoundCloud / YouTube tracklist for local ownership & Local FLAC Remake."""
    tracks = extract_tracklist_from_text(payload.raw_tracklist)
    if not tracks:
        raise HTTPException(
            status_code=400,
            detail="Kon geen 'Artist - Title' regels herkennen. Plak bijv. '00:00 Armin van Buuren - Shivers'.",
        )
    brain_result: Optional[dict[str, Any]] = None
    if payload.train_brain:
        try:
            brain_result = ingest_pasted_tracklist(db, payload.set_title or "Pasted DJ Set", payload.raw_tracklist)
        except Exception:
            brain_result = None

    res = inspect_set_tracklist(db, tracks, set_title=payload.set_title or "Pasted DJ Set")
    if brain_result:
        res["brain_result"] = brain_result
    return res


@router.post("/dj-sets/grab-missing")
async def batch_grab_missing_tracks(
    payload: BatchGrabMissingRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Auto-search & grab the best matching Soulseek/Prowlarr/Usenet candidate for up to 10 missing tracks into Loose Tracks."""
    from app.services.indexers.search_manager import grab_loose_track_candidate, search_loose_track_candidates

    targets = [t for t in payload.tracks if (t.artist.strip() or t.title.strip())][:10]
    if not targets:
        raise HTTPException(status_code=400, detail="Geen tracks opgegeven.")

    grabbed: list[dict[str, Any]] = []
    not_found: list[str] = []

    for tr in targets:
        artist = tr.artist.strip()
        title = tr.title.strip()
        label = f"{artist} — {title}" if artist else title
        try:
            cands = await search_loose_track_candidates(db, artist=artist, track_title=title)
            best = next((c for c in cands if not c.get("rejected")), None)
            if best is None:
                not_found.append(label)
                continue
            dl = await grab_loose_track_candidate(db=db, artist=artist, track_title=title, candidate=best)
            grabbed.append({"label": label, "download_id": dl.id, "candidate": dl.title, "quality": best.get("quality", "")})
        except Exception as exc:
            logger.debug("Batch grab failed for '%s': %s", label, exc)
            not_found.append(label)

    return {
        "ok": True,
        "requested": len(targets),
        "grabbed_count": len(grabbed),
        "grabbed": grabbed,
        "not_found": not_found,
    }


@router.post("/dj-sets/subscriptions")
async def create_subscription(
    payload: DjSetSubscriptionCreateRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Follow a SoundCloud artist, Mixcloud profile, or YouTube DJ/radio channel."""
    clean_url = payload.source_url.strip()
    if not clean_url.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Ongeldige URL.")

    existing = db.query(DjSetSubscription).filter(DjSetSubscription.source_url == clean_url).first()
    if existing is not None:
        raise HTTPException(status_code=409, detail="Deze feed wordt al gevolgd.")

    sub = DjSetSubscription(
        name=payload.name.strip()[:250],
        source_url=clean_url[:1000],
        platform=detect_platform(clean_url),
        auto_download=bool(payload.auto_download),
        audio_format=payload.audio_format,
        max_episodes=payload.max_episodes,
    )
    db.add(sub)
    db.commit()
    db.refresh(sub)

    check_res: Optional[dict[str, Any]] = None
    if payload.check_now:
        try:
            check_res = await asyncio.to_thread(check_subscription_now, db, sub.id)
        except Exception as exc:
            check_res = {"ok": False, "error": str(exc)}

    return {
        "ok": True,
        "subscription": serialize_subscription(sub),
        "check": check_res,
    }


@router.post("/dj-sets/subscriptions/{sub_id}/check")
async def trigger_subscription_check(sub_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Manually poll a followed SoundCloud / Mixcloud / YouTube feed for new DJ sets."""
    try:
        return await asyncio.to_thread(check_subscription_now, db, sub_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@router.delete("/dj-sets/subscriptions/{sub_id}")
def delete_subscription(sub_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    sub = db.query(DjSetSubscription).filter(DjSetSubscription.id == sub_id).first()
    if sub is None:
        raise HTTPException(status_code=404, detail="Subscription niet gevonden.")
    db.delete(sub)
    db.commit()
    return {"ok": True}


@router.get("/charts")
async def get_electronic_charts_endpoint(
    genre: str = Query("trance", description="trance | progressive_house | melodic_techno | deep_house | techno | psytrance"),
    refresh: bool = Query(False),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Return genre-focused Electronic Charts & Discover tracks with live local ownership badges."""
    return await get_electronic_chart(db, genre_id=genre, force_refresh=refresh)
