"""Background scheduler for download queue polling, series refresh, and wanted auto-search."""

import logging
from pathlib import Path

from apscheduler.schedulers.asyncio import AsyncIOScheduler

from app.database import db_session
from app.models import DownloadClient, DownloadItem, HistoryEvent, Release, Series
from app.services.clients.factory import build_download_client
from app.services.importer import import_release_folder
from app.services.indexers.search_manager import auto_search_and_grab
from app.services.metadata.aggregator import MetadataAggregator
from app.utils import normalize_text

logger = logging.getLogger(__name__)

scheduler = AsyncIOScheduler()


async def poll_download_clients_job() -> None:
    """Sync download progress across all enabled clients and auto-import completed releases."""
    with db_session() as db:
        active_items = (
            db.query(DownloadItem)
            .filter(DownloadItem.status.in_(["queued", "downloading", "completed"]))
            .all()
        )
        if not active_items:
            return

        clients = db.query(DownloadClient).filter(DownloadClient.enabled.is_(True)).all()
        client_by_id = {c.id: c for c in clients}

        # Group active items by client_id
        by_client: dict[int, list[DownloadItem]] = {}
        for item in active_items:
            if item.download_client_id and item.download_client_id in client_by_id:
                by_client.setdefault(item.download_client_id, []).append(item)

        for client_id, tracked_items in by_client.items():
            client_row = client_by_id[client_id]
            try:
                impl = build_download_client(client_row)
                remote_statuses = await impl.get_downloads()
            except Exception as exc:
                logger.warning("Failed polling download client '%s': %s", client_row.name, exc)
                continue

            for item in tracked_items:
                matched = _match_remote_status(item, remote_statuses)
                if matched is None:
                    continue

                item.progress = matched.progress
                if matched.output_path:
                    item.download_path = matched.output_path
                if matched.error_message:
                    item.error_message = matched.error_message

                if matched.status == "failed":
                    item.status = "failed"
                    if item.release:
                        item.release.status = "wanted"
                    db.add(
                        HistoryEvent(
                            event_type="failed",
                            series_id=item.release.series_id if item.release else None,
                            release_id=item.release_id,
                            title=f"Download failed: {item.title}",
                            details=matched.error_message or f"Reported failed by {client_row.name}",
                        )
                    )
                elif matched.status == "completed":
                    item.status = "completed"
                    item.progress = 100.0
                    if item.download_path and Path(item.download_path).exists() and item.release:
                        try:
                            item.status = "importing"
                            db.flush()
                            import_release_folder(db, item.download_path, item.release)
                            item.status = "imported"
                        except Exception as exc:
                            logger.warning("Auto-import failed for '%s': %s", item.title, exc)
                            item.status = "completed"
                            item.error_message = f"Auto-import pending: {exc}"
                else:
                    item.status = matched.status


async def refresh_monitored_series_job() -> None:
    """Refresh MusicBrainz & Discogs metadata for all monitored series."""
    with db_session() as db:
        aggregator = MetadataAggregator.from_db(db)
        series_list = db.query(Series).filter(Series.monitored.is_(True)).all()
        for series in series_list:
            try:
                await aggregator.refresh_series(db, series)
            except Exception as exc:
                logger.warning("Scheduled refresh failed for '%s': %s", series.title, exc)


async def auto_search_wanted_job(max_per_run: int = 5) -> None:
    """Automatically search & grab up to `max_per_run` wanted volumes from auto-search series."""
    with db_session() as db:
        wanted = (
            db.query(Release)
            .join(Series)
            .filter(
                Series.monitored.is_(True),
                Series.auto_search.is_(True),
                Release.monitored.is_(True),
                Release.status == "wanted",
            )
            .order_by(Release.year.desc().nullslast(), Release.volume_sort_order.desc())
            .limit(max_per_run)
            .all()
        )
        for release in wanted:
            try:
                res = await auto_search_and_grab(db, release)
                logger.info("Auto-search '%s': %s", release.title, res)
            except Exception as exc:
                logger.warning("Auto-search failed for '%s': %s", release.title, exc)


def _match_remote_status(item: DownloadItem, statuses):
    ext_lower = (item.external_id or "").lower()
    title_norm = normalize_text(item.title)
    for st in statuses:
        if ext_lower and st.external_id.lower() == ext_lower:
            return st
    for st in statuses:
        if title_norm and normalize_text(st.title) == title_norm:
            return st
    return None


def start_scheduler() -> None:
    if scheduler.running:
        return
    scheduler.add_job(
        poll_download_clients_job,
        "interval",
        seconds=60,
        id="poll_downloads",
        replace_existing=True,
    )
    scheduler.add_job(
        refresh_monitored_series_job,
        "interval",
        hours=24,
        id="refresh_series",
        replace_existing=True,
    )
    scheduler.add_job(
        auto_search_wanted_job,
        "interval",
        minutes=60,
        id="auto_search_wanted",
        replace_existing=True,
    )
    scheduler.start()
    logger.info("Compilarr background scheduler started.")


def stop_scheduler() -> None:
    if scheduler.running:
        scheduler.shutdown(wait=False)
