"""Settings, Indexers (incl. Prowlarr sync, Edit, Test-Before-Save), Download Clients, Quality Profiles, System Status."""

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app import __version__
from app.database import get_db
from app.models import DownloadClient, DownloadItem, Indexer, QualityProfile, Release, Series
from app.schemas import (
    DownloadClientCreate,
    DownloadClientOut,
    DownloadClientUpdate,
    IndexerCreate,
    IndexerOut,
    QualityProfileCreate,
    QualityProfileOut,
)
from app.services.clients.factory import build_download_client
from app.services.indexers.prowlarr import sync_prowlarr_indexers
from app.services.indexers.slskd_search import test_slskd_connection
from app.services.indexers.torznab import test_torznab_newznab
from app.services.plex import list_plex_music_libraries, trigger_plex_refresh
from app.utils import get_setting, get_settings_map, set_setting

router = APIRouter(prefix="/api", tags=["settings"])


def _client_to_out(r: DownloadClient) -> DownloadClientOut:
    return DownloadClientOut(
        id=r.id,
        name=r.name,
        client_type=r.client_type,
        protocol=r.protocol,
        base_url=r.base_url,
        username=r.username,
        category=r.category,
        remote_path=r.remote_path,
        local_path=r.local_path,
        enabled=r.enabled,
        priority=r.priority,
        has_password=bool(r.password),
        has_api_key=bool(r.api_key),
    )


def _indexer_to_out(r: Indexer) -> IndexerOut:
    return IndexerOut(
        id=r.id,
        name=r.name,
        protocol=r.protocol,
        base_url=r.base_url,
        api_key=r.api_key,
        categories=r.categories,
        enabled=r.enabled,
        priority=r.priority,
        prowlarr_id=r.prowlarr_id,
    )


def _profile_to_out(r: QualityProfile) -> QualityProfileOut:
    return QualityProfileOut(
        id=r.id,
        name=r.name,
        cutoff=r.cutoff,
        allowed_qualities=json.loads(r.allowed_qualities or "[]"),
        preferred_words=json.loads(r.preferred_words or "[]"),
        rejected_words=json.loads(r.rejected_words or "[]"),
        min_score=r.min_score,
    )


# --- System Status ---

@router.get("/system/status")
def system_status(db: Session = Depends(get_db)) -> dict[str, Any]:
    all_mix_series = db.query(Series).filter(Series.entry_kind == "series").all()
    mixed_series_count = sum(
        1 for s in all_mix_series
        if (s.edition_mode or "").lower() in ("mixed", "both", "both_force")
        or any((r.edition or "") == "mixed" for r in s.releases)
    )
    unmixed_series_count = sum(
        1 for s in all_mix_series
        if (s.edition_mode or "").lower() in ("unmixed", "both", "both_force")
        or any((r.edition or "") == "unmixed" for r in s.releases)
    )
    wanted_count = (
        db.query(Release)
        .join(Series)
        .filter(
            Series.monitored.is_(True),
            Release.monitored.is_(True),
            Release.status.in_(["wanted", "searching"]),
        )
        .count()
    )
    return {
        "app": "Deckarr",
        "version": __version__,
        "series_count": db.query(Series).count(),
        "artists_count": db.query(Series).filter(Series.entry_kind == "artist").count(),
        "mix_series_count": len(all_mix_series),
        "mix_series_mixed_count": mixed_series_count,
        "mix_series_unmixed_count": unmixed_series_count,
        "compilations_count": db.query(Series).filter(Series.entry_kind == "compilation").count(),
        "releases_count": db.query(Release).count(),
        "imported_count": db.query(Release).filter(Release.status.in_(["imported", "curated"])).count(),
        "wanted_count": wanted_count,
        "queue_count": db.query(DownloadItem).filter(DownloadItem.status.in_(["queued", "downloading", "importing"])).count(),
        "indexers_count": db.query(Indexer).filter(Indexer.enabled.is_(True)).count(),
        "clients_count": db.query(DownloadClient).filter(DownloadClient.enabled.is_(True)).count(),
    }


@router.get("/system/logs")
def get_system_logs(
    level: str = "",
    q: str = "",
    limit: int = 400,
) -> dict[str, Any]:
    from app.services.log_buffer import get_log_file_path, get_recent_logs

    return {
        "logs": get_recent_logs(level=level, q=q, limit=limit),
        "log_file": str(get_log_file_path()),
    }


@router.get("/system/logs/download")
def download_system_logs():
    from fastapi.responses import FileResponse, PlainTextResponse
    from app.services.log_buffer import get_log_file_path, get_recent_logs

    p = get_log_file_path()
    if p.exists():
        return FileResponse(str(p), filename="deckarr.log", media_type="text/plain")
    lines = [f"{r['ts']} [{r['level']}] {r['logger']}: {r['message']}" for r in reversed(get_recent_logs(limit=1000))]
    return PlainTextResponse("\n".join(lines))


@router.post("/system/logs/clear")
def clear_system_logs() -> dict[str, Any]:
    from app.services.log_buffer import clear_logs

    clear_logs()
    return {"ok": True}


# --- Global App Settings ---

@router.get("/settings")
def get_settings(db: Session = Depends(get_db)) -> dict[str, str]:
    return get_settings_map(db)


@router.put("/settings")
def update_settings(payload: dict[str, str], db: Session = Depends(get_db)) -> dict[str, str]:
    for key, val in payload.items():
        set_setting(db, str(key), str(val))
    db.commit()
    return get_settings_map(db)


# --- Indexers & Prowlarr Sync ---

@router.get("/indexers", response_model=list[IndexerOut])
def list_indexers(db: Session = Depends(get_db)):
    rows = db.query(Indexer).order_by(Indexer.priority.asc(), Indexer.name.asc()).all()
    return [_indexer_to_out(r) for r in rows]


@router.post("/indexers", response_model=IndexerOut)
def create_indexer(payload: IndexerCreate, db: Session = Depends(get_db)):
    row = Indexer(**payload.model_dump())
    db.add(row)
    db.commit()
    db.refresh(row)
    return _indexer_to_out(row)


@router.put("/indexers/{indexer_id}", response_model=IndexerOut)
def update_indexer(indexer_id: int, payload: IndexerCreate, db: Session = Depends(get_db)):
    row = db.query(Indexer).filter(Indexer.id == indexer_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Indexer not found")
    row.name = payload.name
    row.protocol = payload.protocol
    row.base_url = payload.base_url
    if payload.api_key:
        row.api_key = payload.api_key
    row.categories = payload.categories
    row.enabled = payload.enabled
    row.priority = payload.priority
    db.commit()
    db.refresh(row)
    return _indexer_to_out(row)


@router.delete("/indexers/{indexer_id}")
def delete_indexer(indexer_id: int, db: Session = Depends(get_db)):
    row = db.query(Indexer).filter(Indexer.id == indexer_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Indexer not found")
    db.delete(row)
    db.commit()
    return {"ok": True}


@router.post("/indexers/test-config")
async def test_indexer_config(payload: IndexerCreate) -> dict[str, Any]:
    """Test an indexer connection BEFORE saving it."""
    try:
        if payload.protocol == "slskd":
            return await test_slskd_connection(payload.base_url, payload.api_key)
        return await test_torznab_newznab(payload.base_url, payload.api_key)
    except Exception as exc:
        return {"ok": False, "message": str(exc)}


@router.post("/indexers/{indexer_id}/test")
async def test_indexer(indexer_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    row = db.query(Indexer).filter(Indexer.id == indexer_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Indexer not found")
    try:
        if row.protocol == "slskd":
            return await test_slskd_connection(row.base_url, row.api_key)
        return await test_torznab_newznab(row.base_url, row.api_key)
    except Exception as exc:
        return {"ok": False, "message": str(exc)}


@router.post("/indexers/prowlarr-sync")
async def prowlarr_sync(payload: dict[str, str], db: Session = Depends(get_db)) -> dict[str, Any]:
    url = (payload.get("prowlarr_url") or "").strip()
    api_key = (payload.get("prowlarr_api_key") or "").strip()
    if not url or not api_key:
        raise HTTPException(status_code=400, detail="prowlarr_url and prowlarr_api_key are required")

    set_setting(db, "prowlarr_url", url)
    set_setting(db, "prowlarr_api_key", api_key)
    db.commit()

    try:
        return await sync_prowlarr_indexers(db, url, api_key)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Prowlarr sync failed: {exc}")


# --- Download Clients ---

@router.get("/download-clients", response_model=list[DownloadClientOut])
def list_download_clients(db: Session = Depends(get_db)):
    rows = db.query(DownloadClient).order_by(DownloadClient.priority.asc(), DownloadClient.name.asc()).all()
    return [_client_to_out(r) for r in rows]


@router.post("/download-clients", response_model=DownloadClientOut)
def create_download_client(payload: DownloadClientCreate, db: Session = Depends(get_db)):
    row = DownloadClient(**payload.model_dump())
    db.add(row)
    db.commit()
    db.refresh(row)
    return _client_to_out(row)


@router.put("/download-clients/{client_id}", response_model=DownloadClientOut)
def update_download_client(client_id: int, payload: DownloadClientUpdate, db: Session = Depends(get_db)):
    row = db.query(DownloadClient).filter(DownloadClient.id == client_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Download client not found")

    if payload.name is not None:
        row.name = payload.name
    if payload.client_type is not None:
        row.client_type = payload.client_type
    if payload.protocol is not None:
        row.protocol = payload.protocol
    if payload.base_url is not None:
        row.base_url = payload.base_url
    if payload.username is not None:
        row.username = payload.username
    if payload.clear_password:
        row.password = ""
    elif payload.password:
        row.password = payload.password
    if payload.clear_api_key:
        row.api_key = ""
    elif payload.api_key:
        row.api_key = payload.api_key
    if payload.category is not None:
        row.category = payload.category
    if payload.remote_path is not None:
        row.remote_path = payload.remote_path
    if payload.local_path is not None:
        row.local_path = payload.local_path
    if payload.enabled is not None:
        row.enabled = payload.enabled
    if payload.priority is not None:
        row.priority = payload.priority

    db.commit()
    db.refresh(row)
    return _client_to_out(row)


@router.delete("/download-clients/{client_id}")
def delete_download_client(client_id: int, db: Session = Depends(get_db)):
    row = db.query(DownloadClient).filter(DownloadClient.id == client_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Download client not found")
    db.delete(row)
    db.commit()
    return {"ok": True}


@router.post("/download-clients/test-config")
async def test_download_client_config(payload: DownloadClientCreate) -> dict[str, Any]:
    """Test a download client connection BEFORE saving it."""
    temp_record = DownloadClient(**payload.model_dump())
    try:
        impl = build_download_client(temp_record)
        return await impl.test_connection()
    except Exception as exc:
        return {"ok": False, "message": str(exc)}


@router.post("/download-clients/{client_id}/test")
async def test_download_client(client_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    row = db.query(DownloadClient).filter(DownloadClient.id == client_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Download client not found")
    try:
        impl = build_download_client(row)
        return await impl.test_connection()
    except Exception as exc:
        return {"ok": False, "message": str(exc)}


# --- Quality Profiles ---

@router.get("/quality-profiles", response_model=list[QualityProfileOut])
def list_quality_profiles(db: Session = Depends(get_db)):
    rows = db.query(QualityProfile).order_by(QualityProfile.id.asc()).all()
    return [_profile_to_out(r) for r in rows]


@router.post("/quality-profiles", response_model=QualityProfileOut)
def create_quality_profile(payload: QualityProfileCreate, db: Session = Depends(get_db)):
    row = QualityProfile(
        name=payload.name.strip(),
        cutoff=payload.cutoff,
        allowed_qualities=json.dumps(payload.allowed_qualities),
        preferred_words=json.dumps(payload.preferred_words),
        rejected_words=json.dumps(payload.rejected_words),
        min_score=payload.min_score,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return _profile_to_out(row)


@router.put("/quality-profiles/{profile_id}", response_model=QualityProfileOut)
def update_quality_profile(profile_id: int, payload: QualityProfileCreate, db: Session = Depends(get_db)):
    row = db.query(QualityProfile).filter(QualityProfile.id == profile_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Quality profile not found")
    row.name = payload.name.strip()
    row.cutoff = payload.cutoff
    row.allowed_qualities = json.dumps(payload.allowed_qualities)
    row.preferred_words = json.dumps(payload.preferred_words)
    row.rejected_words = json.dumps(payload.rejected_words)
    row.min_score = payload.min_score
    db.commit()
    db.refresh(row)
    return _profile_to_out(row)


@router.delete("/quality-profiles/{profile_id}")
def delete_quality_profile(profile_id: int, db: Session = Depends(get_db)):
    row = db.query(QualityProfile).filter(QualityProfile.id == profile_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Quality profile not found")
    if db.query(Series).filter(Series.quality_profile_id == profile_id).count() > 0:
        raise HTTPException(status_code=400, detail="Cannot delete profile currently in use by a series")
    db.delete(row)
    db.commit()
    return {"ok": True}


# --- Plex Connect (Test, List Music Libraries, Trigger Refresh) ---

@router.post("/plex/test")
async def test_plex_connection(payload: dict[str, str]) -> dict[str, Any]:
    url = (payload.get("plex_url") or "").strip()
    token = (payload.get("plex_token") or "").strip()
    try:
        return await list_plex_music_libraries(url, token)
    except Exception as exc:
        return {"ok": False, "message": str(exc), "libraries": []}


@router.post("/plex/refresh")
async def refresh_plex_now(db: Session = Depends(get_db)) -> dict[str, Any]:
    url = get_setting(db, "plex_url", "")
    token = get_setting(db, "plex_token", "")
    section_id = get_setting(db, "plex_library_section_id", "")
    try:
        return await trigger_plex_refresh(url, token, section_id)
    except Exception as exc:
        return {"ok": False, "message": str(exc)}
