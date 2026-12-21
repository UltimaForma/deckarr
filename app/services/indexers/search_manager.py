"""Search & Grab orchestrator across Torznab, Newznab, Prowlarr, and slskd indexers."""

import asyncio
import json
import logging
from typing import Any

from sqlalchemy.orm import Session

from app.models import DownloadClient, DownloadItem, HistoryEvent, Indexer, QualityProfile, Release, Series
from app.services.clients.factory import build_download_client
from app.services.indexers.slskd_search import search_slskd, search_slskd_tracks
from app.services.indexers.torznab import search_torznab_newznab
from app.services.parser import build_search_queries, score_candidate, score_loose_track_candidate
from app.utils import normalize_text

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

    # Build automatic blocklist from previously failed / incomplete downloads for this release
    failed_rows = (
        db.query(DownloadItem.title, DownloadItem.size_bytes, DownloadItem.indexer_name)
        .filter(DownloadItem.release_id == release.id, DownloadItem.status == "failed")
        .all()
    )
    failed_norm_titles = {normalize_text(r[0]) for r in failed_rows if r[0]}
    failed_exact_keys = {
        (normalize_text(r[0]), int(r[1] or 0))
        for r in failed_rows
        if r[0]
    }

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
        cand_norm = normalize_text(item["title"])
        cand_size = int(item.get("size_bytes", 0) or 0)
        is_blocklisted = bool(
            cand_norm
            and (
                (cand_norm, cand_size) in failed_exact_keys
                or cand_norm in failed_norm_titles
            )
        )
        rejected = scored.rejected or is_blocklisted
        rej_reasons = list(scored.rejection_reasons)
        if is_blocklisted:
            rej_reasons.append("Previously failed / incomplete (blocklisted)")
        scored_results.append({
            **item,
            "quality": scored.quality,
            "score": scored.score,
            "rejected": rejected,
            "rejection_reasons": rej_reasons,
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


async def auto_search_and_grab(
    db: Session,
    release: Release,
    failed_protocol: str = "",
) -> dict[str, Any]:
    """
    Search ALL enabled indexers (Usenet/SABnzbd + Torrent/qBittorrent + slskd) for a release
    and automatically grab the top non-rejected, non-blocklisted candidate that has an enabled client.
    """
    candidates = await search_release_candidates(db, release)
    enabled_protocols = {
        c.protocol
        for c in db.query(DownloadClient.protocol).filter(DownloadClient.enabled.is_(True)).all()
    }
    valid = [
        c for c in candidates
        if not c["rejected"] and c.get("protocol", "torrent") in enabled_protocols
    ]
    if not valid:
        return {
            "grabbed": False,
            "candidates_found": len(candidates),
            "message": "No working alternative releases passed quality, client & blocklist checks.",
        }

    # Try candidates in ranked order (if one client rejects an NZB/magnet, seamlessly try the next!)
    last_err = ""
    for cand in valid[:5]:
        try:
            dl = await grab_candidate(db, release, cand)
            return {
                "grabbed": True,
                "download_id": dl.id,
                "title": cand["title"],
                "quality": cand["quality"],
                "protocol": cand.get("protocol", ""),
                "score": cand["score"],
                "indexer": cand["indexer_name"],
                "candidates_found": len(candidates),
            }
        except Exception as exc:
            last_err = str(exc)
            logger.warning("Candidate grab failed for '%s' (%s): %s", cand["title"], cand.get("protocol"), exc)
            continue

    return {
        "grabbed": False,
        "candidates_found": len(candidates),
        "message": f"All top alternatives failed to enqueue: {last_err}",
    }


async def _safe_search(coro, indexer_name: str) -> list[dict[str, Any]]:
    try:
        return await coro
    except Exception as exc:
        logger.warning("Indexer '%s' search failed: %s", indexer_name, exc)
        return []


async def search_loose_track_candidates(
    db: Session,
    artist: str,
    track_title: str,
    custom_query: str = "",
) -> list[dict[str, Any]]:
    """
    Search all enabled indexers (Soulseek/slskd single-track + Torznab + Newznab + Prowlarr)
    for an individual Loose Track, Single, EP, or Remix.
    """
    indexers = (
        db.query(Indexer)
        .filter(Indexer.enabled.is_(True))
        .order_by(Indexer.priority.asc())
        .all()
    )
    if not indexers:
        return []

    clean_artist = (artist or "").strip()
    clean_title = (track_title or "").strip()
    query = (custom_query or f"{clean_artist} {clean_title}").strip()
    if not query:
        return []

    tasks = []
    for idx in indexers:
        if idx.protocol in ("torznab", "newznab"):
            tasks.append(
                _safe_search(
                    search_torznab_newznab(
                        base_url=idx.base_url,
                        api_key=idx.api_key,
                        query=query,
                        categories=idx.categories,
                        protocol=idx.protocol,
                        indexer_name=idx.name,
                        indexer_id=idx.id,
                    ),
                    idx.name,
                )
            )
        elif idx.protocol == "slskd":
            tasks.append(
                _safe_search(
                    search_slskd_tracks(
                        base_url=idx.base_url,
                        api_key=idx.api_key,
                        query=query,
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
        scored = score_loose_track_candidate(
            candidate_title=item["title"],
            artist=clean_artist,
            track_title=clean_title,
            size_bytes=item.get("size_bytes", 0),
            seeders=item.get("seeders"),
            protocol=item.get("protocol", "torrent"),
            extra=item.get("extra"),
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


async def grab_loose_track_candidate(
    db: Session,
    artist: str,
    track_title: str,
    candidate: dict[str, Any],
) -> DownloadItem:
    """
    Dispatch a chosen single-track / EP / remix candidate to the matching DownloadClient
    and register it for automatic import straight into the Loose Tracks folder.
    """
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

    meta = dict(candidate.get("extra") or {})
    meta["target"] = "loose_tracks"
    meta["loose_artist"] = (artist or "").strip()
    meta["loose_title"] = (track_title or "").strip()

    dl_item = DownloadItem(
        release_id=None,
        download_client_id=client_row.id,
        external_id=external_id,
        title=candidate["title"],
        protocol=protocol,
        indexer_name=candidate.get("indexer_name", ""),
        quality=candidate.get("quality", ""),
        size_bytes=int(candidate.get("size_bytes", 0) or 0),
        progress=0.0,
        status="queued",
        metadata_json=json.dumps(meta),
    )
    db.add(dl_item)
    db.add(
        HistoryEvent(
            event_type="grabbed",
            title=f"Grabbed Loose Track: {artist} — {track_title}" if artist else f"Grabbed Loose Track: {track_title}",
            details=f"[{candidate.get('quality', '?')}] via {candidate.get('indexer_name', '')} → {client_row.name} (target: Loose Tracks)",
        )
    )
    db.commit()
    db.refresh(dl_item)
    return dl_item
