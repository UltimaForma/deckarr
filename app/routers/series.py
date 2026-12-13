"""Series, Compilation, and Electronic Artist management & metadata lookup endpoints."""

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import HistoryEvent, Release, Series
from app.schemas import (
    MetadataSeriesResult,
    ReleaseCreateManual,
    ReleaseOut,
    SeriesCreate,
    SeriesDetailOut,
    SeriesOut,
    SeriesUpdate,
)
from app.services.artwork import download_and_embed_cover
from app.services.indexers.search_manager import auto_search_and_grab
from app.services.metadata.aggregator import MetadataAggregator
from app.services.plex import trigger_plex_refresh_sync_best_effort
from app.utils import get_setting, normalize_text, parse_volume_number, slugify, sort_title

router = APIRouter(prefix="/api/series", tags=["series"])


def _release_to_out(rel: Release, series_title: str = "", entry_kind: str = "") -> ReleaseOut:
    tracks = []
    try:
        tracks = json.loads(rel.tracks_json or "[]")
    except Exception:
        tracks = []
    disc_mixers = {}
    try:
        disc_mixers = json.loads(rel.disc_mixers_json or "{}")
    except Exception:
        disc_mixers = {}

    return ReleaseOut(
        id=rel.id,
        series_id=rel.series_id,
        series_title=series_title or (rel.series.title if rel.series else ""),
        entry_kind=entry_kind or (rel.series.entry_kind if rel.series else "series"),
        volume_number=rel.volume_number,
        volume_sort_order=rel.volume_sort_order,
        edition=rel.edition or "standard",
        title=rel.title,
        mixer=rel.mixer,
        disc_mixers=disc_mixers,
        release_date=rel.release_date,
        year=rel.year,
        release_type=rel.release_type,
        label=rel.label,
        catalog_number=rel.catalog_number,
        cover_url=rel.cover_url,
        disc_count=rel.disc_count,
        track_count=rel.track_count or len(tracks),
        present_track_count=rel.present_track_count or 0,
        missing_track_count=rel.missing_track_count or 0,
        has_official_tracklist=len(tracks) > 0,
        tracks=tracks,
        musicbrainz_release_group_id=rel.musicbrainz_release_group_id,
        musicbrainz_release_id=rel.musicbrainz_release_id,
        discogs_master_id=rel.discogs_master_id,
        discogs_release_id=rel.discogs_release_id,
        monitored=rel.monitored,
        status=rel.status,
        quality_obtained=rel.quality_obtained,
        local_path=rel.local_path,
    )


def _edition_order(ed: str) -> int:
    return {"mixed": 0, "unmixed": 1, "standard": 2}.get((ed or "standard").lower(), 3)


def _series_to_out(series: Series, include_releases: bool = False) -> SeriesOut | SeriesDetailOut:
    releases = sorted(
        series.releases,
        key=lambda r: (r.volume_sort_order, r.year or 9999, r.title, _edition_order(r.edition)),
    )
    years = [r.year for r in releases if r.year]
    base_data = dict(
        id=series.id,
        title=series.title,
        sort_title=series.sort_title,
        slug=series.slug,
        description=series.description,
        cover_url=series.cover_url,
        genres=json.loads(series.genres or "[]"),
        entry_kind=series.entry_kind or "series",
        edition_mode=series.edition_mode or "both",
        series_type=series.series_type,
        musicbrainz_series_id=series.musicbrainz_series_id,
        musicbrainz_artist_id=series.musicbrainz_artist_id,
        discogs_query=series.discogs_query,
        discogs_label_id=series.discogs_label_id,
        discogs_artist_id=series.discogs_artist_id,
        monitored=series.monitored,
        auto_search=series.auto_search,
        quality_profile_id=series.quality_profile_id,
        root_folder=series.root_folder,
        folder_template=series.folder_template,
        plex_album_artist_mode=series.plex_album_artist_mode,
        total_releases=len(releases),
        monitored_releases=sum(1 for r in releases if r.monitored),
        imported_releases=sum(1 for r in releases if r.status == "imported"),
        curated_releases=sum(1 for r in releases if r.status == "curated"),
        downloading_releases=sum(1 for r in releases if r.status == "downloading"),
        mixed_total=sum(1 for r in releases if (r.edition or "standard") == "mixed"),
        mixed_imported=sum(1 for r in releases if (r.edition or "standard") == "mixed" and r.status in ("imported", "curated")),
        unmixed_total=sum(1 for r in releases if (r.edition or "standard") == "unmixed"),
        unmixed_imported=sum(1 for r in releases if (r.edition or "standard") == "unmixed" and r.status in ("imported", "curated")),
        incomplete_releases=sum(1 for r in releases if r.status == "imported" and (r.missing_track_count or 0) > 0),
        latest_year=max(years) if years else None,
        created_at=series.created_at,
        last_refreshed_at=series.last_refreshed_at,
    )
    if include_releases:
        return SeriesDetailOut(
            **base_data,
            releases=[_release_to_out(r, series.title, series.entry_kind or "series") for r in releases],
        )
    return SeriesOut(**base_data)


@router.get("", response_model=list[SeriesOut])
def list_series(
    q: str = Query("", description="Filter by title or genre"),
    entry_kind: str = Query("", description="Filter by series | compilation | artist"),
    monitored_only: bool = False,
    db: Session = Depends(get_db),
):
    query = db.query(Series)
    if monitored_only:
        query = query.filter(Series.monitored.is_(True))
    if entry_kind in ("series", "compilation", "artist"):
        query = query.filter(Series.entry_kind == entry_kind)
    items = query.order_by(Series.sort_title.asc()).all()
    if q.strip():
        needle = normalize_text(q)
        items = [
            s for s in items
            if needle in normalize_text(s.title) or needle in normalize_text(s.genres)
        ]
    return [_series_to_out(s, include_releases=False) for s in items]


@router.get("/lookup", response_model=list[MetadataSeriesResult])
async def lookup_series(
    q: str = Query(..., min_length=2),
    sources: str = Query("both", pattern="^(both|musicbrainz|discogs)$"),
    entry_kind: str = Query("series", pattern="^(series|compilation|artist)$"),
    db: Session = Depends(get_db),
):
    aggregator = MetadataAggregator.from_db(db)
    raw_results = await aggregator.search_series(q, sources=sources, entry_kind=entry_kind)

    existing_mb_series = {
        s.musicbrainz_series_id for s in db.query(Series.musicbrainz_series_id).all() if s.musicbrainz_series_id
    }
    existing_mb_artists = {
        s.musicbrainz_artist_id for s in db.query(Series.musicbrainz_artist_id).all() if s.musicbrainz_artist_id
    }
    existing_keys = {(normalize_text(s.title), s.entry_kind) for s in db.query(Series.title, Series.entry_kind).all()}

    out = []
    for r in raw_results:
        added = bool(
            (r.get("musicbrainz_series_id") and r["musicbrainz_series_id"] in existing_mb_series)
            or (r.get("musicbrainz_artist_id") and r["musicbrainz_artist_id"] in existing_mb_artists)
            or (normalize_text(r.get("title", "")), entry_kind) in existing_keys
        )
        out.append(MetadataSeriesResult(**r, already_added=added))
    return out


@router.get("/preview-editions")
async def preview_series_editions(
    q: str = Query(..., min_length=2),
    title: str = Query(""),
    musicbrainz_series_id: str | None = Query(None),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """
    Quickly probe Discogs & MusicBrainz BEFORE adding a Mix Series to check whether
    separate Unmixed editions actually exist (so the user can choose Mixed, Unmixed, or Both).
    """
    aggregator = MetadataAggregator.from_db(db)
    effective_title = (title or q).strip()
    mb_items: list[dict[str, Any]] = []
    dg_items: list[dict[str, Any]] = []
    try:
        if musicbrainz_series_id:
            mb_data = await aggregator.mb.get_series_with_releases(
                musicbrainz_series_id,
                series_title=effective_title,
                only_compilations_and_mixes=True,
            )
            mb_items = mb_data.get("releases", [])
        else:
            mb_items = await aggregator.mb.search_series_release_groups(
                query=q,
                series_title=effective_title,
                limit=30,
            )
    except Exception:
        mb_items = []

    try:
        dg_items = await aggregator.discogs.get_series_releases(
            query=q,
            series_title=effective_title,
            max_pages=1,
        )
    except Exception:
        dg_items = []

    from app.services.metadata.aggregator import _enrich_authoritative_mb_with_discogs, _merge_release_lists
    if musicbrainz_series_id and mb_items:
        merged = _enrich_authoritative_mb_with_discogs(mb_items, dg_items, series_title=effective_title)
    else:
        merged = _merge_release_lists(mb_items, dg_items)

    unmixed_titles = [
        item["title"]
        for item in merged
        if item.get("has_unmixed_edition")
        or any(w in (item.get("title") or "").lower() for w in ("unmixed", "extended mixes", "full length", "dj edition"))
    ]
    mixed_count = sum(1 for item in merged if item.get("has_mixed_edition", True))
    has_unmixed = len(unmixed_titles) > 0

    return {
        "total_found": len(merged),
        "mixed_count": mixed_count,
        "unmixed_count": len(unmixed_titles),
        "has_unmixed": has_unmixed,
        "unmixed_samples": unmixed_titles[:5],
        "sample_titles": [item["title"] for item in merged[:12]],
        "recommended_edition_mode": "both" if has_unmixed else "mixed",
    }


@router.post("", response_model=SeriesDetailOut)
async def create_series(payload: SeriesCreate, db: Session = Depends(get_db)):
    base_slug = slugify(payload.title)
    slug = base_slug
    counter = 2
    while db.query(Series).filter(Series.slug == slug).first() is not None:
        slug = f"{base_slug}-{counter}"
        counter += 1

    kind = payload.entry_kind if payload.entry_kind in ("series", "compilation", "artist") else "series"
    if payload.edition_mode:
        ed_mode = payload.edition_mode
    elif kind == "series":
        ed_mode = get_setting(db, "default_series_edition_mode", "mixed")
    else:
        ed_mode = "any"

    if payload.folder_template:
        tpl = payload.folder_template
    elif kind == "artist":
        tpl = get_setting(db, "artist_folder_template", "{Artist}/{Year} - {Title}")
    else:
        tpl = get_setting(db, "folder_template", "{Series}/{Volume} - {Title} ({Year})")

    series = Series(
        title=payload.title.strip(),
        sort_title=sort_title(payload.title),
        slug=slug,
        description=payload.description,
        cover_url=payload.cover_url,
        genres=json.dumps(payload.genres),
        entry_kind=kind,
        edition_mode=ed_mode,
        series_type=payload.series_type,
        musicbrainz_series_id=payload.musicbrainz_series_id,
        musicbrainz_artist_id=payload.musicbrainz_artist_id,
        discogs_query=payload.discogs_query or payload.title.strip(),
        discogs_label_id=payload.discogs_label_id,
        discogs_artist_id=payload.discogs_artist_id,
        monitored=payload.monitored,
        auto_search=payload.auto_search,
        quality_profile_id=payload.quality_profile_id,
        root_folder=payload.root_folder or get_setting(db, "root_folder", "./music"),
        folder_template=tpl,
        plex_album_artist_mode=payload.plex_album_artist_mode or get_setting(db, "plex_album_artist_mode", "mixer_per_disc"),
    )
    db.add(series)
    db.commit()
    db.refresh(series)

    aggregator = MetadataAggregator.from_db(db)
    await aggregator.refresh_series(db, series, monitor_mode=payload.monitor_mode or "all")
    db.refresh(series)

    if payload.search_on_add:
        wanted = [r for r in series.releases if r.monitored and r.status == "wanted"][:5]
        for rel in wanted:
            try:
                await auto_search_and_grab(db, rel)
            except Exception:
                pass
        db.refresh(series)

    return _series_to_out(series, include_releases=True)


@router.get("/{series_id}", response_model=SeriesDetailOut)
def get_series(series_id: int, db: Session = Depends(get_db)):
    series = db.query(Series).filter(Series.id == series_id).first()
    if series is None:
        raise HTTPException(status_code=404, detail="Series not found")
    return _series_to_out(series, include_releases=True)


@router.patch("/{series_id}", response_model=SeriesDetailOut)
def update_series(series_id: int, payload: SeriesUpdate, db: Session = Depends(get_db)):
    series = db.query(Series).filter(Series.id == series_id).first()
    if series is None:
        raise HTTPException(status_code=404, detail="Series not found")

    data = payload.model_dump(exclude_unset=True)
    cleanup_editions = bool(data.pop("cleanup_unwanted_editions", False))
    for field, val in data.items():
        if field == "genres" and val is not None:
            series.genres = json.dumps(val)
        elif field == "title" and val is not None:
            series.title = val.strip()
            series.sort_title = sort_title(val)
        else:
            setattr(series, field, val)

    # Optionally clean up wanted/unmonitored rows of the disabled edition (never touches imported/curated albums!)
    if cleanup_editions and series.entry_kind == "series":
        ed_mode = (series.edition_mode or "").lower()
        drop_edition = "unmixed" if ed_mode == "mixed" else ("mixed" if ed_mode == "unmixed" else None)
        if drop_edition:
            (
                db.query(Release)
                .filter(
                    Release.series_id == series.id,
                    Release.edition == drop_edition,
                    Release.status.in_(["wanted", "unmonitored", "searching"]),
                )
                .delete(synchronize_session=False)
            )

    db.commit()
    db.refresh(series)
    return _series_to_out(series, include_releases=True)


@router.delete("/{series_id}")
def delete_series(series_id: int, db: Session = Depends(get_db)):
    series = db.query(Series).filter(Series.id == series_id).first()
    if series is None:
        raise HTTPException(status_code=404, detail="Series not found")
    db.delete(series)
    db.commit()
    return {"ok": True, "deleted_id": series_id}


class MatchOfficialSeriesRequest(BaseModel):
    musicbrainz_series_id: str | None = None
    musicbrainz_artist_id: str | None = None
    discogs_artist_id: int | None = None
    discogs_query: str = ""
    official_title: str = ""
    prune_non_matching_wanted: bool = True
    rename_series: bool = False


@router.post("/{series_id}/match-official")
async def match_official_series(
    series_id: int,
    payload: MatchOfficialSeriesRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """
    Bind an existing (e.g. disk-imported) Series/Compilation/Artist to a specific curated
    MusicBrainz Series (or Discogs query), optionally pruning all old spin-off/sampler
    WANTED rows (never touching imported/curated albums!) and refreshing cleanly.
    """
    series = db.query(Series).filter(Series.id == series_id).first()
    if series is None:
        raise HTTPException(status_code=404, detail="Series not found")

    if series.entry_kind == "artist":
        if payload.musicbrainz_artist_id:
            series.musicbrainz_artist_id = payload.musicbrainz_artist_id.strip()
        if payload.discogs_artist_id is not None:
            series.discogs_artist_id = payload.discogs_artist_id
    else:
        series.musicbrainz_series_id = (payload.musicbrainz_series_id or "").strip() or None

    if payload.discogs_query and payload.discogs_query.strip():
        series.discogs_query = payload.discogs_query.strip()
    elif payload.official_title and payload.official_title.strip():
        series.discogs_query = payload.official_title.strip()

    if payload.rename_series and payload.official_title and payload.official_title.strip():
        series.title = payload.official_title.strip()
        series.sort_title = sort_title(series.title)

    removed_wanted = 0
    if payload.prune_non_matching_wanted:
        stale_rows = [
            r for r in list(series.releases)
            if r.status in ("wanted", "searching", "unmonitored") and not r.local_path
        ]
        for r in stale_rows:
            db.delete(r)
            removed_wanted += 1
        db.flush()

    db.add(
        HistoryEvent(
            event_type="updated",
            series_id=series.id,
            title=f"Matched official series: {payload.official_title or series.title}",
            details=(
                f"Linked MB Series={series.musicbrainz_series_id or 'none'}, "
                f"query='{series.discogs_query}', pruned {removed_wanted} old wanted row(s)."
            ),
        )
    )
    db.commit()

    aggregator = MetadataAggregator.from_db(db)
    stats = await aggregator.refresh_series(db, series)
    return {
        "ok": True,
        "series_id": series.id,
        "title": series.title,
        "musicbrainz_series_id": series.musicbrainz_series_id,
        "removed_wanted": removed_wanted,
        **stats,
    }


@router.post("/{series_id}/refresh")
async def refresh_series(series_id: int, db: Session = Depends(get_db)) -> dict[str, Any]:
    series = db.query(Series).filter(Series.id == series_id).first()
    if series is None:
        raise HTTPException(status_code=404, detail="Series not found")
    aggregator = MetadataAggregator.from_db(db)
    stats = await aggregator.refresh_series(db, series)
    return {"ok": True, **stats}


@router.post("/{series_id}/search-missing")
async def search_missing_in_series(
    series_id: int,
    limit: int = Query(10, ge=1, le=50),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    series = db.query(Series).filter(Series.id == series_id).first()
    if series is None:
        raise HTTPException(status_code=404, detail="Series not found")

    wanted = [r for r in series.releases if r.monitored and r.status == "wanted"][:limit]
    grabbed = 0
    checked = 0
    results = []
    for rel in wanted:
        checked += 1
        try:
            res = await auto_search_and_grab(db, rel)
            if res.get("grabbed"):
                grabbed += 1
            results.append({"release_id": rel.id, "title": rel.title, "edition": rel.edition, **res})
        except Exception as exc:
            results.append({"release_id": rel.id, "title": rel.title, "edition": rel.edition, "grabbed": False, "error": str(exc)})

    return {"ok": True, "checked": checked, "grabbed": grabbed, "results": results}


@router.post("/{series_id}/fetch-covers")
async def fetch_series_covers(
    series_id: int,
    embed: bool = Query(True),
    only_missing: bool = Query(True),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Download & embed high-res cover art for albums in this series."""
    series = db.query(Series).filter(Series.id == series_id).first()
    if series is None:
        raise HTTPException(status_code=404, detail="Series not found")
    downloaded = 0
    embedded_files = 0
    skipped = 0
    for rel in series.releases:
        if only_missing and rel.cover_url and rel.cover_url.startswith("/api/image/local"):
            skipped += 1
            continue
        res = await download_and_embed_cover(db, rel, embed_in_files=embed)
        if res.get("ok"):
            downloaded += 1
            embedded_files += int(res.get("embedded_count", 0))
    if downloaded > 0:
        trigger_plex_refresh_sync_best_effort(db)
    return {"ok": True, "downloaded": downloaded, "embedded_files": embedded_files, "skipped": skipped}


@router.post("/{series_id}/releases", response_model=ReleaseOut)
def add_manual_release(series_id: int, payload: ReleaseCreateManual, db: Session = Depends(get_db)):
    series = db.query(Series).filter(Series.id == series_id).first()
    if series is None:
        raise HTTPException(status_code=404, detail="Series not found")

    vol_str, vol_sort = parse_volume_number(
        explicit_number=payload.volume_number,
        title=payload.title,
        series_title=series.title,
        year=payload.year,
    )
    editions_to_add = ["mixed", "unmixed"] if (payload.edition or "").lower() == "both" else [payload.edition or "standard"]
    created_rels: list[Release] = []
    for ed in editions_to_add:
        rel = Release(
            series_id=series.id,
            volume_number=vol_str,
            volume_sort_order=vol_sort,
            edition=ed,
            title=payload.title.strip(),
            mixer=payload.mixer.strip() or ("Various Artists" if series.entry_kind != "artist" else series.title),
            disc_mixers_json=json.dumps(payload.disc_mixers or {}),
            release_date=str(payload.year) if payload.year else "",
            year=payload.year,
            release_type=payload.release_type,
            label=payload.label,
            monitored=payload.monitored,
            status="wanted" if payload.monitored else "unmonitored",
        )
        db.add(rel)
        created_rels.append(rel)
    db.commit()
    db.refresh(created_rels[0])
    return _release_to_out(created_rels[0], series.title, series.entry_kind or "series")
