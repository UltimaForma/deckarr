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
from app.utils import get_setting, normalize_text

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
                if matched.external_id and item.external_id != matched.external_id:
                    item.external_id = matched.external_id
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
                    resolved_src = _resolve_completed_download_path(
                        db=db,
                        raw_output_path=item.download_path or matched.output_path or "",
                        item_title=matched.title or item.title or "",
                        client_category=client_row.category or "",
                    )
                    if resolved_src is not None and item.release:
                        try:
                            item.status = "importing"
                            item.download_path = str(resolved_src)
                            db.flush()
                            imp_res = import_release_folder(db, resolved_src, item.release)
                            item.status = "imported"
                            item.error_message = ""
                            logger.info(
                                "Auto-imported '%s' (%d files) → %s",
                                item.title,
                                imp_res.get("imported_files", 0),
                                imp_res.get("destination", ""),
                            )
                            remove_enabled = get_setting(db, "remove_completed_downloads", "true").lower() == "true"
                            if remove_enabled and matched.external_id and imp_res.get("imported_files", 0) > 0:
                                try:
                                    removed = await impl.remove_download(matched.external_id, delete_files=True)
                                    if removed:
                                        logger.info(
                                            "Removed completed download '%s' (%s) from %s",
                                            item.title,
                                            matched.external_id,
                                            client_row.name,
                                        )
                                except Exception as rem_exc:
                                    logger.warning(
                                        "Imported '%s' OK, but could not remove from %s: %s",
                                        item.title,
                                        client_row.name,
                                        rem_exc,
                                    )
                        except Exception as exc:
                            logger.warning("Auto-import failed for '%s' (%s): %s", item.title, resolved_src, exc)
                            item.status = "completed"
                            item.error_message = f"Auto-import pending: {exc}"
                    elif item.release:
                        msg = (
                            f"Completed in {client_row.name}, but folder not reachable at "
                            f"'{item.download_path or matched.title}' — check Downloads Folder or Remote→Local Path Mapping"
                        )
                        if item.error_message != msg:
                            logger.warning("Auto-import waiting for '%s': %s", item.title, msg)
                            item.error_message = msg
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


def _resolve_completed_download_path(
    db,
    raw_output_path: str,
    item_title: str,
    client_category: str = "",
) -> Path | None:
    """
    Locate a completed SABnzbd / qBittorrent download on Deckarr's filesystem even when
    container mount paths differ (e.g. client reports /downloads/complete/cat/Album while
    Deckarr's configured Downloads Folder is /data/downloads/complete).
    """
    candidates: list[Path] = []
    if raw_output_path:
        p_raw = Path(raw_output_path)
        if p_raw.exists():
            return p_raw

    dl_root_str = get_setting(db, "downloads_folder", "").strip()
    dl_roots: list[Path] = []
    if dl_root_str:
        dl_roots.append(Path(dl_root_str))
    for common in ("/downloads/complete", "/downloads", "/data/downloads/complete", "/data/downloads"):
        cp = Path(common)
        if cp not in dl_roots and cp.exists():
            dl_roots.append(cp)

    names_to_try: list[str] = []
    if raw_output_path:
        bn = Path(raw_output_path.replace("\\", "/")).name
        if bn:
            names_to_try.append(bn)
    if item_title:
        t_clean = item_title.strip()
        if t_clean and t_clean not in names_to_try:
            names_to_try.append(t_clean)

    # 1) Exact folder/file match under Downloads Folder (+ category / complete subfolders)
    for root in dl_roots:
        if not root.exists() or not root.is_dir():
            continue
        search_bases = [root]
        if client_category:
            search_bases.append(root / client_category)
            search_bases.append(root / "complete" / client_category)
        search_bases.append(root / "complete")
        for base in search_bases:
            if not base.exists() or not base.is_dir():
                continue
            for nm in names_to_try:
                cand = base / nm
                if cand.exists():
                    return cand

    # 2) Normalized name fallback inside Downloads Folder (+ category subfolder)
    norm_targets = {normalize_text(nm) for nm in names_to_try if normalize_text(nm)}
    if norm_targets:
        for root in dl_roots:
            search_bases = [root]
            if client_category and (root / client_category).is_dir():
                search_bases.append(root / client_category)
            for base in search_bases:
                if not base.exists() or not base.is_dir():
                    continue
                try:
                    for entry in base.iterdir():
                        if normalize_text(entry.name) in norm_targets:
                            return entry
                except PermissionError:
                    continue
    return None


def _match_remote_status(item: DownloadItem, statuses):
    ext_lower = (item.external_id or "").lower()
    title_norm = normalize_text(item.title)
    for st in statuses:
        if ext_lower and st.external_id.lower() == ext_lower:
            return st
    for st in statuses:
        if title_norm and normalize_text(st.title) == title_norm:
            return st
    # Fuzzy token fallback (handles minor naming differences between indexer & torrent/NZB name)
    item_tokens = {t for t in title_norm.split() if len(t) > 1}
    if len(item_tokens) >= 2:
        for st in statuses:
            st_tokens = {t for t in normalize_text(st.title).split() if len(t) > 1}
            if st_tokens:
                overlap = len(item_tokens & st_tokens) / max(len(item_tokens), len(st_tokens))
                if overlap >= 0.78:
                    return st
    return None


def start_scheduler() -> None:
    if scheduler.running:
        return
    scheduler.add_job(
        poll_download_clients_job,
        "interval",
        seconds=30,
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
