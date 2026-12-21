"""Activity queue, history, and manual folder import endpoints."""

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import DownloadClient, DownloadItem, HistoryEvent, Release, Series
from app.routers.series import _release_to_out
from app.schemas import (
    DownloadItemOut,
    HistoryEventOut,
    ManualImportCandidate,
    ManualImportRequest,
)
from app.services.importer import import_release_folder, scan_directory_for_imports
from app.services.scheduler import poll_download_clients_job
from app.utils import get_setting

router = APIRouter(prefix="/api", tags=["activity"])


@router.get("/queue", response_model=list[DownloadItemOut])
def list_queue(db: Session = Depends(get_db)):
    items = (
        db.query(DownloadItem)
        .filter(DownloadItem.status.in_(["queued", "downloading", "completed", "importing", "failed"]))
        .order_by(DownloadItem.created_at.desc())
        .all()
    )
    clients = {c.id: c.name for c in db.query(DownloadClient).all()}
    out = []
    for item in items:
        rel = item.release
        ser = rel.series if rel else None
        rel_title = rel.title if rel else ""
        ser_title = ser.title if ser else ""
        if rel is None:
            meta: dict[str, Any] = {}
            try:
                import json as _json
                meta = _json.loads(item.metadata_json or "{}")
            except Exception:
                meta = {}
            ser_title = "Loose Tracks"
            art = (meta.get("loose_artist") or "").strip()
            ttl = (meta.get("loose_title") or "").strip()
            rel_title = f"{art} — {ttl}" if (art and ttl) else (ttl or art or "Single / EP")
        out.append(
            DownloadItemOut(
                id=item.id,
                release_id=item.release_id,
                release_title=rel_title,
                series_id=ser.id if ser else 0,
                series_title=ser_title,
                download_client_id=item.download_client_id,
                client_name=clients.get(item.download_client_id, "") if item.download_client_id else "",
                external_id=item.external_id,
                title=item.title,
                protocol=item.protocol,
                indexer_name=item.indexer_name,
                quality=item.quality,
                size_bytes=item.size_bytes,
                progress=item.progress,
                status=item.status,
                download_path=item.download_path,
                error_message=item.error_message,
                created_at=item.created_at,
            )
        )
    return out


@router.post("/queue/poll")
async def trigger_queue_poll() -> dict[str, Any]:
    await poll_download_clients_job()
    return {"ok": True, "message": "Polled download clients and processed completed items."}


@router.delete("/queue/{item_id}")
def delete_queue_item(item_id: int, db: Session = Depends(get_db)):
    item = db.query(DownloadItem).filter(DownloadItem.id == item_id).first()
    if item is None:
        raise HTTPException(status_code=404, detail="Queue item not found")
    if item.release and item.release.status == "downloading":
        item.release.status = "wanted" if item.release.monitored else "unmonitored"
    db.delete(item)
    db.commit()
    return {"ok": True}


@router.get("/history", response_model=list[HistoryEventOut])
def list_history(limit: int = Query(100, ge=1, le=500), db: Session = Depends(get_db)):
    rows = db.query(HistoryEvent).order_by(HistoryEvent.created_at.desc()).limit(limit).all()
    return [
        HistoryEventOut(
            id=r.id,
            event_type=r.event_type,
            series_id=r.series_id,
            release_id=r.release_id,
            title=r.title,
            details=r.details,
            created_at=r.created_at,
        )
        for r in rows
    ]


@router.get("/import/scan", response_model=list[ManualImportCandidate])
def scan_manual_import(
    folder: str = Query("", description="Directory to scan; defaults to configured downloads folder"),
    db: Session = Depends(get_db),
):
    target = folder.strip() or get_setting(db, "downloads_folder", "./downloads")
    proposals = scan_directory_for_imports(db, target)
    return [ManualImportCandidate(**p) for p in proposals]


@router.post("/import/execute")
def execute_manual_import(payload: ManualImportRequest, db: Session = Depends(get_db)) -> dict[str, Any]:
    rel = db.query(Release).filter(Release.id == payload.release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Target release not found")
    try:
        return import_release_folder(db, payload.folder_path, rel, import_mode=payload.import_mode)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/calendar")
def get_release_calendar(
    years_back: int = Query(2, ge=0, le=10),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Release Calendar / New Releases across all monitored Series, Compilations, and Artists."""
    now_year = datetime.now(timezone.utc).year
    min_year = now_year - years_back

    rows = (
        db.query(Release)
        .join(Series)
        .filter(
            Series.monitored.is_(True),
            Release.year.is_not(None),
            Release.year >= min_year,
        )
        .order_by(Release.year.desc(), Release.release_date.desc(), Release.volume_sort_order.desc())
        .limit(200)
        .all()
    )

    upcoming: list[dict[str, Any]] = []
    this_year: list[dict[str, Any]] = []
    recent: list[dict[str, Any]] = []

    today_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    for r in rows:
        item = _release_to_out(r).model_dump()
        rdate = (r.release_date or "").strip()
        if (r.year and r.year > now_year) or (len(rdate) >= 10 and rdate > today_str):
            upcoming.append(item)
        elif r.year == now_year:
            this_year.append(item)
        else:
            recent.append(item)

    return {
        "current_year": now_year,
        "upcoming": upcoming,
        "this_year": this_year,
        "recent": recent,
    }
