"""Background scheduler for download queue polling, series refresh, and wanted auto-search."""

import json
import logging
from pathlib import Path

from apscheduler.schedulers.asyncio import AsyncIOScheduler

from app.database import db_session
from app.models import DownloadClient, DownloadItem, HistoryEvent, Release, Series
from app.services.clients.factory import build_download_client
from app.services.importer import AUDIO_EXTENSIONS, _collect_audio_files, import_release_folder
from app.services.indexers.search_manager import auto_search_and_grab
from app.services.loose_tracks import import_loose_track_download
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
                    fail_reason = matched.error_message or f"Reported failed / incomplete by {client_row.name}"
                    await _handle_failed_download_and_retry(db, item, client_row, impl, fail_reason)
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
                        # Verify the completed download is genuinely complete (not empty, corrupt, or half-unpacked!)
                        is_complete, incomplete_reason = _verify_downloaded_album_complete(resolved_src, item.release)
                        if not is_complete:
                            logger.warning(
                                "Incomplete download detected for '%s' (%s): %s",
                                item.title,
                                client_row.name,
                                incomplete_reason,
                            )
                            await _handle_failed_download_and_retry(db, item, client_row, impl, incomplete_reason)
                            continue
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
                    elif item.release is None:
                        meta = {}
                        try:
                            meta = json.loads(item.metadata_json or "{}")
                        except Exception:
                            meta = {}
                        if meta.get("target") == "loose_tracks":
                            if resolved_src is not None:
                                try:
                                    item.status = "importing"
                                    item.download_path = str(resolved_src)
                                    db.flush()
                                    imp_res = import_loose_track_download(
                                        db=db,
                                        source_path=resolved_src,
                                        expected_artist=meta.get("loose_artist", ""),
                                        expected_title=meta.get("loose_title", ""),
                                    )
                                    item.status = "imported"
                                    item.error_message = ""
                                    logger.info(
                                        "Auto-imported Loose Track '%s' (%d file(s)) → %s",
                                        item.title,
                                        imp_res.get("imported_files", 0),
                                        imp_res.get("destination", ""),
                                    )
                                    remove_enabled = get_setting(db, "remove_completed_downloads", "true").lower() == "true"
                                    if remove_enabled and matched.external_id and imp_res.get("imported_files", 0) > 0:
                                        try:
                                            await impl.remove_download(matched.external_id, delete_files=True)
                                        except Exception as rem_exc:
                                            logger.warning("Loose track imported OK, could not remove from %s: %s", client_row.name, rem_exc)
                                except Exception as exc:
                                    logger.warning("Loose track auto-import failed for '%s' (%s): %s", item.title, resolved_src, exc)
                                    item.status = "completed"
                                    item.error_message = f"Auto-import pending: {exc}"
                            else:
                                msg = (
                                    f"Completed in {client_row.name}, but file/folder not reachable at "
                                    f"'{item.download_path or matched.title}' — check Downloads Folder or Path Mapping"
                                )
                                if item.error_message != msg:
                                    logger.warning("Loose track auto-import waiting for '%s': %s", item.title, msg)
                                    item.error_message = msg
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


def _verify_downloaded_album_complete(src: Path, release: Release) -> tuple[bool, str]:
    """
    Verify that a completed download folder actually contains complete, valid audio files
    (catches failed RAR unpacks, empty folders, corrupt 0-byte files, and partial Usenet rips).
    Allows continuous single-file DJ mixes (e.g. 1-4 large CD FLAC/MP3 files or .cue sheets).
    """
    if src.is_file():
        if src.suffix.lower() not in AUDIO_EXTENSIONS:
            return False, f"Incomplete download: '{src.name}' is not a supported audio file"
        try:
            if src.stat().st_size < 32 * 1024:
                return False, f"Incomplete download: '{src.name}' is corrupt/truncated (<32 KB)"
        except OSError:
            return False, f"Incomplete download: cannot read '{src.name}'"
        return True, ""

    audio_files = _collect_audio_files(src)
    if not audio_files:
        return False, "Incomplete download: 0 audio files found (broken/encrypted archive or missing articles)"

    # Reject corrupt 0-byte / truncated stubs
    total_bytes = 0
    for f in audio_files:
        try:
            sz = f.stat().st_size
            if sz < 32 * 1024:
                return False, f"Incomplete download: corrupt audio file '{f.name}' ({sz} bytes)"
            total_bytes += sz
        except OSError:
            return False, f"Incomplete download: unreadable file '{f.name}'"

    # Check against official tracklist when known (allowing continuous single-file mix CDs!)
    expected_tracks = 0
    if release.tracks_json and release.tracks_json != "[]":
        try:
            parsed = json.loads(release.tracks_json)
            if isinstance(parsed, list):
                expected_tracks = len(parsed)
        except Exception:
            expected_tracks = 0

    if expected_tracks >= 6:
        has_cue = any(src.rglob("*.cue"))
        avg_mb = (total_bytes / (1024 * 1024)) / max(1, len(audio_files))
        is_continuous_mix = len(audio_files) <= 4 and (has_cue or avg_mb >= 45.0)
        if not is_continuous_mix:
            min_required = max(2, int(expected_tracks * 0.60))
            if len(audio_files) < min_required:
                return (
                    False,
                    f"Incomplete download: only {len(audio_files)}/{expected_tracks} expected tracks found",
                )

    return True, ""


async def _handle_failed_download_and_retry(
    db,
    item: DownloadItem,
    client_row: DownloadClient,
    client_impl,
    reason: str,
) -> None:
    """
    Sonarr/Lidarr-style failed download handling:
    1) Mark item as failed (automatically adds it to the release's blocklist).
    2) Remove the broken download & partial files from SABnzbd / qBittorrent.
    3) Automatically search ALL enabled indexers (Usenet/SABnzbd + Torrent/qBittorrent) for a working alternative!
    """
    item.status = "failed"
    item.error_message = reason
    db.flush()

    db.add(
        HistoryEvent(
            event_type="failed",
            series_id=item.release.series_id if item.release else None,
            release_id=item.release_id,
            title=f"Download failed/incomplete: {item.title}",
            details=f"{client_row.name}: {reason}",
        )
    )

    # Remove the failed / partial download from SABnzbd or qBittorrent so it doesn't clutter the client
    if item.external_id:
        try:
            removed = await client_impl.remove_download(item.external_id, delete_files=True)
            if removed:
                logger.info("Removed failed download '%s' (%s) from %s", item.title, item.external_id, client_row.name)
        except Exception as rem_exc:
            logger.warning("Could not remove failed download '%s' from %s: %s", item.title, client_row.name, rem_exc)

    release = item.release
    if release is None:
        return

    auto_retry = get_setting(db, "auto_retry_failed_downloads", "true").lower() == "true"
    if not auto_retry:
        release.status = "wanted"
        return

    failed_count = (
        db.query(DownloadItem)
        .filter(DownloadItem.release_id == release.id, DownloadItem.status == "failed")
        .count()
    )
    if failed_count >= 5:
        release.status = "wanted"
        logger.warning("Stopping auto-retry for '%s' after %d failed attempts.", release.title, failed_count)
        db.add(
            HistoryEvent(
                event_type="failed",
                series_id=release.series_id,
                release_id=release.id,
                title=f"Auto-retry limit reached: {release.title}",
                details=f"Stopped after {failed_count} failed attempts; returned to Wanted.",
            )
        )
        return

    logger.info(
        "Searching for alternative release (SABnzbd + qBittorrent) for '%s' (attempt #%d)...",
        release.title,
        failed_count + 1,
    )
    try:
        retry_res = await auto_search_and_grab(db, release, failed_protocol=item.protocol or "")
        if retry_res.get("grabbed"):
            logger.info(
                "Auto-retry grabbed alternative '%s' [%s] via %s (%s)!",
                retry_res.get("title"),
                retry_res.get("quality"),
                retry_res.get("indexer"),
                retry_res.get("protocol"),
            )
            db.add(
                HistoryEvent(
                    event_type="grabbed",
                    series_id=release.series_id,
                    release_id=release.id,
                    title=f"Auto-retry alternative: {release.title}",
                    details=(
                        f"Previous {client_row.name} download failed ({reason[:90]}). "
                        f"Grabbed [{retry_res.get('quality')}] via {retry_res.get('indexer')} ({retry_res.get('protocol')})."
                    ),
                )
            )
        else:
            release.status = "wanted"
            logger.info("No working alternative found for '%s': %s", release.title, retry_res.get("message", ""))
    except Exception as retry_exc:
        release.status = "wanted"
        logger.warning("Auto-retry search failed for '%s': %s", release.title, retry_exc)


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


async def check_dj_set_subscriptions_job() -> None:
    """Poll followed SoundCloud / Mixcloud / YouTube DJ set & radio show subscriptions."""
    import asyncio
    from app.services.dj_sets import check_all_subscriptions_sync

    try:
        await asyncio.to_thread(check_all_subscriptions_sync)
    except Exception as exc:
        logger.debug("DJ set subscription job error: %s", exc)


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
    scheduler.add_job(
        check_dj_set_subscriptions_job,
        "interval",
        hours=6,
        id="check_dj_sets",
        replace_existing=True,
    )
    scheduler.start()
    logger.info("Compilarr background scheduler started.")


def stop_scheduler() -> None:
    if scheduler.running:
        scheduler.shutdown(wait=False)
