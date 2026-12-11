"""Search & Grab orchestrator across Torznab, Newznab, Prowlarr, and slskd indexers."""

import asyncio
import json
import logging
from typing import Any

from sqlalchemy.orm import Session

from app.models import DownloadClient, DownloadItem, HistoryEvent, Indexer, QualityProfile, Release, Series
from app.services.clients.factory import build_download_client
from app.services.indexers.slskd_search import search_slskd
from app.services.indexers.torznab import search_torznab_newznab
from app.services.parser import build_search_queries, score_candidate

logger = logging.getLogger(__name__)


async def search_release_candidates(
    db: Session,
    release: Release,
    max_queries: int = 2,
) -> list[dict[str, Any]]:
    """
    Search all enabled indexers for a compilation/mix release, deduplicate results,
    and score each candidate using Compilarr's compilation-aware parser.
    """
    series: Series = release.series
    profile = db.query(QualityProfile).filter(QualityProfile.id == series.quality_profile_id).first()
    indexers = (
        db.query(Indexer)
        .filter(Indexer.enabled.is_(True))
        .order_by(Indexer.priority.asc())
        .all()
    )
    if not indexers:
        return []

    queries = build_search_queries(series, release)[:max_queries]
    tasks = []
    for idx in indexers:
        for q in queries:
            if idx.protocol in ("torznab", "newznab"):
                tasks.append(
                    _safe_search(
                        search_torznab_newznab(
                            base_url=idx.base_url,
                            api_key=idx.api_key,
                            query=q,
                            categories=idx.categories,
                            protocol=idx.protocol,
                            indexer_name=idx.name,
                            indexer_id=idx.id,
                        ),
                        idx.name,
                    )
                )
            elif idx.protocol == "slskd":
                # Only run primary query against slskd to keep response time snappy
                if q == queries[0]:
                    tasks.append(
                        _safe_search(
                            search_slskd(
                                base_url=idx.base_url,
                                api_key=idx.api_key,
                                query=q,
                                indexer_name=idx.name,
                                indexer_id=idx.id,
                            ),
                            idx.name,
                        )
                    )

    raw_batches = await asyncio.gather(*tasks)

    dedup: dict[str, dict[str, Any]] = {}
    for batch in raw_batches:
        for item in batch:
            key = f"{item['indexer_name']}::{item['title']}::{item['size_bytes']}"
            if key not in dedup:
                dedup[key] = item

    scored_results: list[dict[str, Any]] = []
    for item in dedup.values():
        scored = score_candidate(
            candidate_title=item["title"],
            series=series,
            release=release,
            profile=profile,
            size_bytes=item.get("size_bytes", 0),
            seeders=item.get("seeders"),
            protocol=item.get("protocol", "torrent"),
        )
        scored_results.append({
            **item,
            "quality": scored.quality,
            "score": scored.score,
            "rejected": scored.rejected,
            "rejection_reasons": scored.rejection_reasons,
            "score_breakdown": scored.score_breakdown,
        })

    scored_results.sort(key=lambda c: (not c["rejected"], c["score"], c.get("size_bytes", 0)), reverse=True)
    return scored_results


async def grab_candidate(
    db: Session,
    release: Release,
    candidate: dict[str, Any],
) -> DownloadItem:
    """Dispatch a chosen search candidate to the highest-priority matching DownloadClient."""
    protocol = candidate.get("protocol", "torrent")
    client_row = (
        db.query(DownloadClient)
        .filter(DownloadClient.enabled.is_(True), DownloadClient.protocol == protocol)
        .order_by(DownloadClient.priority.asc())
        .first()
    )
    if client_row is None:
        raise RuntimeError(
            f"No enabled download client configured for protocol '{protocol}'. "
            "Add one in Settings → Download Clients."
        )

    client_impl = build_download_client(client_row)
    external_id = await client_impl.add_download(
        download_url=candidate["download_url"],
        title=candidate["title"],
        extra=candidate.get("extra"),
    )

    dl_item = DownloadItem(
        release_id=release.id,
        download_client_id=client_row.id,
        external_id=external_id,
        title=candidate["title"],
        protocol=protocol,
        indexer_name=candidate.get("indexer_name", ""),
        quality=candidate.get("quality", ""),
        size_bytes=int(candidate.get("size_bytes", 0) or 0),
        progress=0.0,
        status="queued",
        metadata_json=json.dumps(candidate.get("extra") or {}),
    )
    release.status = "downloading"
    db.add(dl_item)
    db.add(
        HistoryEvent(
            event_type="grabbed",
            series_id=release.series_id,
            release_id=release.id,
            title=f"Grabbed {release.title}",
            details=f"[{candidate.get('quality', '?')}] via {candidate.get('indexer_name', '')} → {client_row.name}",
        )
    )
    db.commit()
    db.refresh(dl_item)
    return dl_item


async def auto_search_and_grab(db: Session, release: Release) -> dict[str, Any]:
    """Search indexers for a release and automatically grab the top non-rejected match."""
    candidates = await search_release_candidates(db, release)
    valid = [c for c in candidates if not c["rejected"]]
    if not valid:
        return {
            "grabbed": False,
            "candidates_found": len(candidates),
            "message": "No matching compilation releases passed quality & volume checks.",
        }

    best = valid[0]
    dl = await grab_candidate(db, release, best)
    return {
        "grabbed": True,
        "download_id": dl.id,
        "title": best["title"],
        "quality": best["quality"],
        "score": best["score"],
        "indexer": best["indexer_name"],
        "candidates_found": len(candidates),
    }


async def _safe_search(coro, indexer_name: str) -> list[dict[str, Any]]:
    try:
        return await coro
    except Exception as exc:
        logger.warning("Indexer '%s' search failed: %s", indexer_name, exc)
        return []
