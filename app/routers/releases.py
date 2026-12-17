"""Release-level endpoints: wanted list, monitor & per-disc DJ editing, tracklists, search & grab."""

import asyncio
import json
import re
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import AudioAnalysisCache, HistoryEvent, Release, Series
from app.routers.series import _release_to_out
from app.schemas import GrabRequest, ReleaseOut, ReleaseUpdate, SearchCandidateOut
from app.services.album_inspector import inspect_release_tracks
from app.services.artwork import download_and_embed_cover
from app.services.audio_analyzer import analyze_audio_file, write_bpm_key_tags
from app.services.importer import _collect_audio_files, tag_audio_file
from app.services.plex import trigger_plex_refresh_sync_best_effort
from app.services.indexers.search_manager import (
    auto_search_and_grab,
    grab_candidate,
    search_release_candidates,
)
from app.services.metadata.aggregator import MetadataAggregator
from app.services.tracklist_jobs import tracklist_job_manager
from app.utils import get_setting, parse_volume_number

router = APIRouter(prefix="/api/releases", tags=["releases"])


@router.post("/tracklists/fetch-bulk")
async def start_bulk_tracklist_fetch(
    scope: str = Query("all", pattern="^(all|artist|series_mixed|series_unmixed|compilation|series)$"),
    series_id: int | None = Query(None),
    only_missing: bool = Query(True),
    force_rematch: bool = Query(False),
) -> dict[str, Any]:
    """Start a background job fetching official Discogs/MusicBrainz tracklists for an entire folder or series."""
    try:
        return tracklist_job_manager.start(
            scope=scope,
            series_id=series_id,
            only_missing=only_missing and not force_rematch,
            force_rematch=force_rematch,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc))


@router.get("/tracklists/job")
def get_bulk_tracklist_job_status() -> dict[str, Any]:
    """Return live progress of the background bulk tracklist fetch job."""
    return tracklist_job_manager.get_status()


@router.post("/tracklists/job/cancel")
def cancel_bulk_tracklist_job() -> dict[str, Any]:
    return tracklist_job_manager.cancel()


@router.get("/wanted", response_model=list[ReleaseOut])
def list_wanted_releases(
    series_id: Optional[int] = Query(None),
    edition: str = Query(""),
    q: str = Query(""),
    limit: int = Query(250, ge=1, le=500),
    db: Session = Depends(get_db),
):
    query = (
        db.query(Release)
        .join(Series)
        .filter(
            Series.monitored.is_(True),
            Release.monitored.is_(True),
            Release.status.in_(["wanted", "searching"]),
        )
    )
    if series_id is not None:
        query = query.filter(Release.series_id == series_id)
    if edition in ("mixed", "unmixed", "standard"):
        query = query.filter(Release.edition == edition)
    rows = (
        query.order_by(Series.sort_title.asc(), Release.volume_sort_order.asc(), Release.edition.asc())
        .all()
    )
    if q.strip():
        needle = q.strip().lower()
        rows = [
            r for r in rows
            if needle in (r.title or "").lower()
            or needle in (r.mixer or "").lower()
            or needle in ((r.series.title if r.series else "") or "").lower()
        ]
    return [_release_to_out(r) for r in rows[:limit]]


class WantedCleanupRequest(BaseModel):
    deduplicate_imported: bool = True
    remove_wrong_series_hits: bool = True
    prune_unwanted_unmixed: bool = True
    unmonitor_remaining: bool = False
    dry_run: bool = True


class WantedBulkActionRequest(BaseModel):
    release_ids: list[int] = Field(default_factory=list)
    action: str = Field(..., pattern="^(unmonitor|delete)$")


@router.post("/wanted/cleanup")
def cleanup_wanted_releases(
    payload: WantedCleanupRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """
    Safe cleanup for bloated Wanted lists:
    1) Deduplicate wanted rows that match an already-imported/curated album in the same series (merging metadata first).
    2) Remove wrong-number Discogs/MB mismatches (e.g. '10 Years Of Anjunabeats' inside '20 Years of Anjuna').
    3) Prune phantom 'unmixed' wanted rows for Mixed-only series (and switch their edition_mode from 'both' -> 'mixed').
    4) Optionally mark remaining wanted rows as unmonitored.
    NEVER touches imported, curated, or downloading albums on disk!
    """
    from app.services.metadata.aggregator import _titles_refer_to_same_release
    from app.utils import normalize_text, parse_volume_number, title_belongs_to_series

    all_series = db.query(Series).all()
    to_delete_ids: set[int] = set()
    dup_imported_count = 0
    wrong_series_count = 0
    phantom_unmixed_count = 0
    repaired_volumes_count = 0
    series_switched_to_mixed: list[str] = []
    sample_removed: list[dict[str, Any]] = []

    for series in all_series:
        rels = list(series.releases)
        imported = [r for r in rels if r.status in ("imported", "curated")]
        wanted = [r for r in rels if r.status in ("wanted", "searching")]

        # Self-heal imported rows whose volume_number was mistakenly parsed from a leading folder year (e.g. "2012")
        if series.entry_kind != "artist":
            seen_slots = {(r.title, r.volume_number, r.edition) for r in rels}
            for imp in imported:
                folder_name = Path(imp.local_path).name if imp.local_path else ""
                new_vol, new_sort = parse_volume_number(
                    title=folder_name or imp.title or "",
                    series_title=series.title or "",
                    year=imp.year,
                )
                if new_vol and new_vol != (imp.volume_number or ""):
                    new_slot = (imp.title, new_vol, imp.edition)
                    if new_slot not in seen_slots:
                        seen_slots.add(new_slot)
                        repaired_volumes_count += 1
                        if not payload.dry_run:
                            imp.volume_number = new_vol
                            imp.volume_sort_order = new_sort

        if not wanted:
            continue

        # Defining numbers in series title (e.g. "20" in "20 Years of Anjuna")
        series_nums = re.findall(r"\b(\d+)\b", normalize_text(series.title or ""))

        # Check if this Mix Series only has Mixed albums on disk (0 Unmixed on disk)
        has_mixed_on_disk = any((r.edition or "") == "mixed" for r in imported)
        has_unmixed_on_disk = any((r.edition or "") == "unmixed" for r in imported)
        is_mixed_only_on_disk = (
            series.entry_kind == "series"
            and has_mixed_on_disk
            and not has_unmixed_on_disk
            and (series.edition_mode or "both").lower() == "both"
        )
        if payload.prune_unwanted_unmixed and is_mixed_only_on_disk:
            series_switched_to_mixed.append(series.title)
            if not payload.dry_run:
                series.edition_mode = "mixed"

        for w in wanted:
            reason = ""
            # 1) Phantom unmixed on a Mixed-only disk series
            if payload.prune_unwanted_unmixed and is_mixed_only_on_disk and (w.edition or "") == "unmixed":
                reason = "Unmixed edition on Mixed-only series"
                phantom_unmixed_count += 1
            # 2) Duplicate of an album already imported/curated on disk (same edition OR any edition if title matches)
            elif payload.deduplicate_imported and imported:
                matched_imp = None
                for imp in imported:
                    if (imp.edition or "standard") != (w.edition or "standard"):
                        continue
                    folder_name = Path(imp.local_path).name if imp.local_path else ""
                    if _titles_refer_to_same_release(
                        title_a=imp.title or "",
                        mixer_a=imp.mixer or "",
                        vol_a=imp.volume_number or "",
                        title_b=w.title or "",
                        mixer_b=w.mixer or "",
                        vol_b=w.volume_number or "",
                        series_title=series.title or "",
                        folder_a=folder_name,
                    ):
                        matched_imp = imp
                        break
                if matched_imp is not None:
                    reason = f"Already owned as '{matched_imp.title}'"
                    dup_imported_count += 1
                    if not payload.dry_run:
                        # Preserve any Discogs/MB IDs & cover onto the owned album before deleting the duplicate
                        if not matched_imp.discogs_master_id and w.discogs_master_id:
                            matched_imp.discogs_master_id = w.discogs_master_id
                        if not matched_imp.discogs_release_id and w.discogs_release_id:
                            matched_imp.discogs_release_id = w.discogs_release_id
                        if not matched_imp.musicbrainz_release_group_id and w.musicbrainz_release_group_id:
                            matched_imp.musicbrainz_release_group_id = w.musicbrainz_release_group_id
                        if not matched_imp.cover_url and w.cover_url:
                            matched_imp.cover_url = w.cover_url
            # 3) Spin-off / label-sampler / wrong-number Discogs/MB mismatch
            # (e.g. 'Anjunadeep Explorations 22', 'Anjunadeep The Yearbook', 'Anjunabeats Sampler', '10 Years Of Anjunabeats')
            if not reason and payload.remove_wrong_series_hits and series.entry_kind != "artist":
                if series_nums:
                    cand_nums = set(re.findall(r"\b(\d+)\b", normalize_text(w.title or "")))
                    if not all(sn in cand_nums for sn in series_nums):
                        reason = f"Wrong series number (expected {', '.join(series_nums)})"
                        wrong_series_count += 1
                if not reason and not title_belongs_to_series(w.title or "", series.title or ""):
                    reason = f"Spin-off / label sampler (not part of '{series.title}')"
                    wrong_series_count += 1

            if reason:
                to_delete_ids.add(w.id)
                if len(sample_removed) < 25:
                    sample_removed.append({
                        "series": series.title,
                        "edition": w.edition,
                        "title": w.title,
                        "reason": reason,
                    })

    total_wanted_before = (
        db.query(Release)
        .join(Series)
        .filter(
            Series.monitored.is_(True),
            Release.monitored.is_(True),
            Release.status.in_(["wanted", "searching"]),
        )
        .count()
    )

    unmonitored_count = 0
    if not payload.dry_run:
        if to_delete_ids:
            db.query(Release).filter(Release.id.in_(list(to_delete_ids))).delete(synchronize_session=False)
        if payload.unmonitor_remaining:
            rem_rows = (
                db.query(Release)
                .filter(Release.status.in_(["wanted", "searching"]))
                .all()
            )
            for r in rem_rows:
                r.monitored = False
                r.status = "unmonitored"
                unmonitored_count += 1
        db.commit()
    else:
        if payload.unmonitor_remaining:
            unmonitored_count = max(0, total_wanted_before - len(to_delete_ids))

    total_wanted_after = max(0, total_wanted_before - len(to_delete_ids) - unmonitored_count)
    return {
        "ok": True,
        "dry_run": payload.dry_run,
        "total_wanted_before": total_wanted_before,
        "total_wanted_after": total_wanted_after,
        "total_to_remove": len(to_delete_ids),
        "dup_imported_count": dup_imported_count,
        "repaired_volumes_count": repaired_volumes_count,
        "wrong_series_count": wrong_series_count,
        "phantom_unmixed_count": phantom_unmixed_count,
        "unmonitored_count": unmonitored_count,
        "series_switched_to_mixed": series_switched_to_mixed,
        "sample_removed": sample_removed,
    }


@router.post("/wanted/bulk-action")
def bulk_wanted_action(
    payload: WantedBulkActionRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Unmonitor or remove selected Wanted releases (never touches imported/curated/downloading albums)."""
    if not payload.release_ids:
        return {"ok": True, "affected": 0}
    rows = (
        db.query(Release)
        .filter(
            Release.id.in_(payload.release_ids),
            Release.status.in_(["wanted", "searching", "unmonitored"]),
        )
        .all()
    )
    affected = len(rows)
    if payload.action == "unmonitor":
        for r in rows:
            r.monitored = False
            r.status = "unmonitored"
    elif payload.action == "delete":
        for r in rows:
            db.delete(r)
    db.commit()
    return {"ok": True, "action": payload.action, "affected": affected}


@router.patch("/{release_id}", response_model=ReleaseOut)
def update_release(release_id: int, payload: ReleaseUpdate, db: Session = Depends(get_db)):
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")

    data = payload.model_dump(exclude_unset=True)
    if "monitored" in data and data["monitored"] is not None:
        rel.monitored = data["monitored"]
        if rel.status in ("wanted", "unmonitored"):
            rel.status = "wanted" if rel.monitored else "unmonitored"
    if "volume_number" in data and data["volume_number"] is not None:
        vol_str, vol_sort = parse_volume_number(
            explicit_number=data["volume_number"],
            title=rel.title,
            series_title=rel.series.title if rel.series else "",
            year=rel.year,
        )
        rel.volume_number = vol_str
        rel.volume_sort_order = vol_sort
    if "mixer" in data and data["mixer"] is not None:
        rel.mixer = data["mixer"].strip() or "Various Artists"
    if "disc_mixers" in data and data["disc_mixers"] is not None:
        cleaned = {str(k).strip(): str(v).strip() for k, v in data["disc_mixers"].items() if str(v).strip()}
        rel.disc_mixers_json = json.dumps(cleaned)
        if cleaned and (not rel.mixer or rel.mixer == "Various Artists"):
            rel.mixer = ", ".join(dict.fromkeys(cleaned.values()))
    if "edition" in data and data["edition"] is not None:
        rel.edition = data["edition"]
    if "status" in data and data["status"] is not None:
        rel.status = data["status"]

    db.commit()
    db.refresh(rel)
    return _release_to_out(rel)


@router.delete("/{release_id}")
def delete_release(release_id: int, db: Session = Depends(get_db)):
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    db.delete(rel)
    db.commit()
    return {"ok": True, "deleted_id": release_id}


@router.get("/{release_id}/inspect")
def inspect_release(release_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Lidarr-style track inspector: local files + official tracklist comparison & completeness."""
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    return inspect_release_tracks(db, rel)


@router.post("/{release_id}/tracks")
async def load_release_tracks(
    release_id: int,
    force_rematch: bool = Query(False),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    aggregator = MetadataAggregator.from_db(db)
    info = await aggregator.fetch_release_tracks(db, rel, force_rematch=force_rematch)
    inspection = inspect_release_tracks(db, rel)
    return {"ok": True, "track_count": len(info["tracks"]), **info, "inspection": inspection}


@router.post("/{release_id}/retag")
def retag_release_files(release_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Re-write audio tags (incl. per-disc DJ ALBUMARTIST) on all local files of this release."""
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    if not rel.local_path or not Path(rel.local_path).exists():
        raise HTTPException(status_code=400, detail="Release folder not found on disk")
    append_ed = get_setting(db, "append_edition_to_album_tag", "true").lower() == "true"
    files = _collect_audio_files(Path(rel.local_path))
    for f in files:
        tag_audio_file(f, rel.series, rel, append_edition_to_album=append_ed)
    trigger_plex_refresh_sync_best_effort(db)
    return {"ok": True, "tagged_count": len(files)}


@router.post("/{release_id}/analyze-bpm")
async def analyze_release_bpm(release_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Measure and cache BPM, Camelot Key, waveform & Fake-FLAC check for every track in an album."""
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    if not rel.local_path or not Path(rel.local_path).exists():
        raise HTTPException(status_code=400, detail="Release folder not found on disk")

    files = _collect_audio_files(Path(rel.local_path))
    measured = 0
    transcodes = 0
    for f in files:
        try:
            res = await asyncio.to_thread(analyze_audio_file, db, f, False)
            if res.get("bpm") is not None:
                measured += 1
            if res.get("is_transcode") is True:
                transcodes += 1
        except Exception:
            pass
    inspection = inspect_release_tracks(db, rel)
    return {
        "ok": True,
        "total_files": len(files),
        "measured_count": measured,
        "transcode_count": transcodes,
        "inspection": inspection,
    }


@router.post("/{release_id}/write-bpm-key")
async def write_release_bpm_key_tags(release_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Measure (if needed) and permanently write BPM + Camelot Key tags into all audio files in an album."""
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    if not rel.local_path or not Path(rel.local_path).exists():
        raise HTTPException(status_code=400, detail="Release folder not found on disk")

    files = _collect_audio_files(Path(rel.local_path))
    written = 0
    for f in files:
        try:
            res = await asyncio.to_thread(analyze_audio_file, db, f, False)
            if write_bpm_key_tags(f, res.get("bpm"), res.get("camelot_key", "")):
                written += 1
                try:
                    st = f.stat()
                    arow = db.query(AudioAnalysisCache).filter(
                        AudioAnalysisCache.file_path.in_([str(f), str(f.resolve())])
                    ).first()
                    if arow is not None:
                        arow.file_size = st.st_size
                        arow.file_mtime = st.st_mtime
                        db.commit()
                except Exception:
                    pass
        except Exception:
            pass
    trigger_plex_refresh_sync_best_effort(db)
    return {"ok": True, "written_count": written, "total_files": len(files)}


@router.post("/{release_id}/fetch-cover")
async def fetch_release_cover(
    release_id: int,
    embed: bool = Query(True),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Download high-res cover art from Discogs / Cover Art Archive, save cover.jpg, and embed in tags."""
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    res = await download_and_embed_cover(db, rel, embed_in_files=embed)
    if res.get("ok"):
        trigger_plex_refresh_sync_best_effort(db)
    return res


@router.get("/{release_id}/search", response_model=list[SearchCandidateOut])
async def interactive_search_release(release_id: int, db: Session = Depends(get_db)):
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    candidates = await search_release_candidates(db, rel)
    return [SearchCandidateOut(**c) for c in candidates]


@router.post("/{release_id}/auto-search")
async def auto_search_release(release_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    try:
        return await auto_search_and_grab(db, rel)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class LinkFolderRequest(BaseModel):
    folder_path: str = Field(..., min_length=1)
    update_title_from_folder: bool = False


def _resolve_series_base_folder(db: Session, rel: Release) -> Path:
    """Find the most helpful starting directory for the Lidarr-style Link Folder picker."""
    from app.routers.filesystem import resolve_library_folder
    from app.utils import get_setting

    if rel.local_path:
        p = Path(rel.local_path)
        if p.parent.exists():
            return p.parent
    series = rel.series
    if series:
        for sib in series.releases:
            if sib.local_path:
                sp = Path(sib.local_path)
                if sp.parent.exists():
                    return sp.parent
        root = get_setting(db, "root_folder", "/allmusic")
        if series.entry_kind == "artist":
            cat = resolve_library_folder(root, get_setting(db, "folder_artist_albums", "Artist Albums"), "Artist Albums")
        elif series.entry_kind == "compilation":
            cat = resolve_library_folder(root, get_setting(db, "folder_compilations", "Compilations"), "Compilations")
        elif (rel.edition or "") == "unmixed":
            cat = resolve_library_folder(root, get_setting(db, "folder_series_unmixed", "Series (Unmixed)"), "Series (Unmixed)")
        else:
            cat = resolve_library_folder(root, get_setting(db, "folder_series_mixed", "Series (Mixed)"), "Series (Mixed)")
        candidate = cat / series.title
        if candidate.exists() and candidate.is_dir():
            return candidate
        if cat.exists() and cat.is_dir():
            return cat
        if series.root_folder and Path(series.root_folder).exists():
            return Path(series.root_folder)
    root_fb = Path(get_setting(db, "root_folder", "/allmusic"))
    return root_fb if root_fb.exists() else Path("/")


@router.get("/{release_id}/suggest-folder")
def suggest_release_folder(release_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Return the smart starting directory + sibling album folders with link status for 1-click Lidarr-style folder linking."""
    from app.services.importer import detect_folder_quality

    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")

    base_dir = _resolve_series_base_folder(db, rel)

    # Map existing local_paths in this series so the UI clearly shows which folders are already linked vs unlinked!
    path_owner: dict[str, dict[str, Any]] = {}
    if rel.series:
        for sib in rel.series.releases:
            if sib.local_path:
                path_owner[str(Path(sib.local_path))] = {
                    "release_id": sib.id,
                    "title": sib.title,
                    "volume_number": sib.volume_number or "",
                }

    sibling_folders: list[dict[str, Any]] = []
    if base_dir.exists() and base_dir.is_dir():
        try:
            for d in sorted((x for x in base_dir.iterdir() if x.is_dir() and not x.name.startswith(".")), key=lambda x: x.name.lower()):
                quality, audio_count, total_size = detect_folder_quality(d)
                if audio_count <= 0:
                    continue
                owner = path_owner.get(str(d))
                sibling_folders.append({
                    "name": d.name,
                    "path": str(d),
                    "audio_count": audio_count,
                    "quality": quality,
                    "size_bytes": total_size,
                    "is_current": bool(rel.local_path and Path(rel.local_path) == d),
                    "linked_to": owner,
                })
        except PermissionError:
            pass

    return {
        "release_id": rel.id,
        "title": rel.title,
        "volume_number": rel.volume_number or "",
        "current_local_path": rel.local_path or "",
        "suggested_dir": str(base_dir),
        "sibling_folders": sibling_folders,
    }


@router.post("/{release_id}/link-folder")
def link_release_folder(
    release_id: int,
    payload: LinkFolderRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Lidarr-style manual folder link: attach an existing folder on disk directly to this release without moving files."""
    from app.services.importer import detect_folder_quality
    from app.services.library_scanner import _find_local_cover_url, _read_folder_sample_tags
    from app.utils import extract_year

    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")

    folder = Path(payload.folder_path.strip())
    if not folder.exists() or not folder.is_dir():
        raise HTTPException(status_code=400, detail=f"Folder not found on disk: {folder}")

    quality, audio_count, _total_size = detect_folder_quality(folder)
    if audio_count == 0:
        raise HTTPException(status_code=400, detail="Selected folder contains no audio files (FLAC/MP3/WAV/M4A/etc.)")

    # If another release row was pointing to this exact same folder, cleanly unlink that row so there are no path collisions
    prev_owners = (
        db.query(Release)
        .filter(Release.id != rel.id, Release.local_path == str(folder))
        .all()
    )
    unlinked_others: list[str] = []
    for old in prev_owners:
        old.local_path = ""
        old.quality_obtained = ""
        old.status = "wanted" if old.monitored else "unmonitored"
        unlinked_others.append(old.title)

    tags = _read_folder_sample_tags(folder)
    cover_url = _find_local_cover_url(folder)
    year = tags.get("year") or extract_year(folder.name)

    rel.local_path = str(folder)
    rel.status = "imported"
    rel.quality_obtained = quality
    rel.track_count = audio_count
    rel.disc_count = max(rel.disc_count or 1, tags.get("disc_count", 1))
    if not rel.cover_url and cover_url:
        rel.cover_url = cover_url
    if not rel.year and year:
        rel.year = year
    if payload.update_title_from_folder:
        rel.title = tags.get("album") or folder.name

    db.add(
        HistoryEvent(
            event_type="imported",
            series_id=rel.series_id,
            release_id=rel.id,
            title=f"Linked folder to {rel.title}",
            details=f"Manually linked to {folder} ({audio_count} track(s), {quality}).",
        )
    )
    db.commit()
    return {
        "ok": True,
        "release_id": rel.id,
        "local_path": str(folder),
        "quality": quality,
        "track_count": audio_count,
        "unlinked_others": unlinked_others,
    }


@router.post("/{release_id}/unlink-folder")
def unlink_release_folder(release_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Detach a local folder link from a release without deleting any files on disk."""
    rel = db.query(Release).filter(Release.id == release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    old_path = rel.local_path or ""
    rel.local_path = ""
    rel.quality_obtained = ""
    rel.status = "wanted" if rel.monitored else "unmonitored"
    db.add(
        HistoryEvent(
            event_type="updated",
            series_id=rel.series_id,
            release_id=rel.id,
            title=f"Unlinked folder from {rel.title}",
            details=f"Detached {old_path} (files on disk were untouched).",
        )
    )
    db.commit()
    return {"ok": True, "release_id": rel.id}


@router.post("/grab")
async def manual_grab_candidate(payload: GrabRequest, db: Session = Depends(get_db)) -> dict[str, Any]:
    rel = db.query(Release).filter(Release.id == payload.release_id).first()
    if rel is None:
        raise HTTPException(status_code=404, detail="Release not found")
    try:
        dl = await grab_candidate(db, rel, payload.candidate.model_dump())
        return {"ok": True, "download_id": dl.id, "title": dl.title}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))
