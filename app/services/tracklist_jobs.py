"""Background bulk official tracklist fetcher (per main folder or per series) with live progress."""

import asyncio
import json
import logging
from datetime import datetime, timezone
from typing import Any, Optional

from app.database import db_session
from app.models import HistoryEvent, Release, Series
from app.services.album_inspector import inspect_release_tracks
from app.services.metadata.aggregator import MetadataAggregator

logger = logging.getLogger(__name__)


class TracklistJobManager:
    """Runs one rate-limited background tracklist matching job at a time with live status."""

    def __init__(self) -> None:
        self._task: Optional[asyncio.Task] = None
        self._cancel_requested: bool = False
        self.state: dict[str, Any] = {
            "running": False,
            "scope": "",
            "scope_label": "",
            "total": 0,
            "processed": 0,
            "matched": 0,
            "skipped": 0,
            "failed": 0,
            "percent": 0,
            "current_album": "",
            "finished_at": None,
            "error": "",
        }

    def get_status(self) -> dict[str, Any]:
        return dict(self.state)

    def cancel(self) -> dict[str, Any]:
        if self.state["running"]:
            self._cancel_requested = True
            return {"ok": True, "message": "Cancellation requested..."}
        return {"ok": True, "message": "No running job."}

    def start(
        self,
        scope: str = "all",
        series_id: Optional[int] = None,
        only_missing: bool = True,
        force_rematch: bool = False,
    ) -> dict[str, Any]:
        if self._task is not None and not self._task.done():
            raise RuntimeError(
                f"A tracklist fetch job is already running ({self.state['scope_label']}: "
                f"{self.state['processed']}/{self.state['total']}). Wait or cancel it first."
            )

        scope_labels = {
            "artist": "Artist Albums",
            "series_mixed": "Series (Mixed)",
            "series_unmixed": "Series (Unmixed)",
            "compilation": "Compilations",
            "all": "All Library Folders",
            "series": f"Series #{series_id}",
        }
        label = scope_labels.get(scope, scope)

        # Collect target release IDs upfront
        with db_session() as db:
            q = db.query(Release).join(Series)
            if series_id is not None:
                ser = db.query(Series).filter(Series.id == series_id).first()
                if ser:
                    label = ser.title
                q = q.filter(Release.series_id == series_id)
            elif scope == "artist":
                q = q.filter(Series.entry_kind == "artist")
            elif scope == "series_mixed":
                q = q.filter(Series.entry_kind == "series", Release.edition == "mixed")
            elif scope == "series_unmixed":
                q = q.filter(Series.entry_kind == "series", Release.edition == "unmixed")
            elif scope == "compilation":
                q = q.filter(Series.entry_kind == "compilation")

            rows = q.order_by(Series.sort_title.asc(), Release.volume_sort_order.asc()).all()
            target_ids: list[int] = []
            skipped = 0
            for r in rows:
                if only_missing:
                    try:
                        existing_tracks = json.loads(r.tracks_json or "[]")
                    except Exception:
                        existing_tracks = []
                    if existing_tracks:
                        skipped += 1
                        continue
                target_ids.append(r.id)

        self._cancel_requested = False
        self.state = {
            "running": len(target_ids) > 0,
            "scope": scope,
            "scope_label": label,
            "total": len(target_ids),
            "processed": 0,
            "matched": 0,
            "skipped": skipped,
            "failed": 0,
            "percent": 0 if target_ids else 100,
            "current_album": "",
            "finished_at": None if target_ids else datetime.now(timezone.utc).isoformat(),
            "error": "",
        }

        if not target_ids:
            return {
                "started": False,
                "message": f"All {skipped} album(s) in {label} already have official tracklists!",
                **self.state,
            }

        self._task = asyncio.create_task(self._run_job(target_ids, label, force_rematch=force_rematch))
        return {
            "started": True,
            "message": f"Started fetching official tracklists for {len(target_ids)} album(s) in {label}...",
            **self.state,
        }

    async def _run_job(self, release_ids: list[int], label: str, force_rematch: bool = False) -> None:
        try:
            with db_session() as db:
                aggregator = MetadataAggregator.from_db(db)

            for idx, rid in enumerate(release_ids, start=1):
                if self._cancel_requested:
                    self.state["error"] = "Cancelled by user"
                    break

                with db_session() as db:
                    rel = db.query(Release).filter(Release.id == rid).first()
                    if rel is None:
                        self.state["processed"] = idx
                        continue

                    self.state["current_album"] = f"{rel.series.title} — {rel.title}" if rel.series else rel.title
                    try:
                        info = await aggregator.fetch_release_tracks(db, rel, force_rematch=force_rematch)
                        if info.get("tracks"):
                            inspect_release_tracks(db, rel)
                            self.state["matched"] += 1
                        else:
                            self.state["failed"] += 1
                    except Exception as exc:
                        logger.warning("Bulk tracklist fetch error for '%s': %s", rel.title, exc)
                        self.state["failed"] += 1

                self.state["processed"] = idx
                self.state["percent"] = round((idx / max(1, self.state["total"])) * 100)

            with db_session() as db:
                db.add(
                    HistoryEvent(
                        event_type="refreshed",
                        title=f"Bulk fetched tracklists ({label})",
                        details=(
                            f"Matched {self.state['matched']} / {self.state['total']} album(s), "
                            f"{self.state['failed']} unmatched, {self.state['skipped']} skipped."
                        ),
                    )
                )
        except Exception as exc:
            logger.exception("Bulk tracklist job crashed: %s", exc)
            self.state["error"] = str(exc)
        finally:
            self.state["running"] = False
            self.state["current_album"] = ""
            self.state["finished_at"] = datetime.now(timezone.utc).isoformat()


tracklist_job_manager = TracklistJobManager()
