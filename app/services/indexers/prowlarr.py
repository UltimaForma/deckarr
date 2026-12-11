"""Prowlarr API v1 integration to sync audio-capable indexers directly into Compilarr."""

import logging
from typing import Any

import httpx
from sqlalchemy.orm import Session

from app.models import Indexer

logger = logging.getLogger(__name__)


async def sync_prowlarr_indexers(
    db: Session,
    prowlarr_url: str,
    prowlarr_api_key: str,
    categories: str = "3000,3010,3040",
) -> dict[str, Any]:
    """
    Fetch enabled indexers from Prowlarr (`/api/v1/indexer`) that support
    Audio (3000-series) categories and create/update corresponding Compilarr indexers.
    """
    base = prowlarr_url.strip().rstrip("/")
    headers = {"X-Api-Key": prowlarr_api_key.strip()}

    async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
        resp = await client.get(f"{base}/api/v1/indexer", headers=headers)
        resp.raise_for_status()
        prowlarr_indexers = resp.json()

    created = 0
    updated = 0
    skipped = 0

    for item in prowlarr_indexers:
        if not item.get("enable", False):
            skipped += 1
            continue

        pid = item.get("id")
        name = item.get("name", f"Prowlarr #{pid}")
        raw_proto = (item.get("protocol") or "").lower()
        if raw_proto == "torrent":
            proto = "torznab"
        elif raw_proto == "usenet":
            proto = "newznab"
        else:
            skipped += 1
            continue

        # Check if indexer supports audio categories (3000..3999) when capability data is present
        caps = item.get("capabilities") or {}
        cat_list = caps.get("categories") or []
        if cat_list:
            supports_audio = False
            for cat in cat_list:
                cid = cat.get("id", 0)
                if 3000 <= cid < 4000:
                    supports_audio = True
                    break
                for sub in cat.get("subCategories") or []:
                    if 3000 <= sub.get("id", 0) < 4000:
                        supports_audio = True
                        break
            if not supports_audio:
                skipped += 1
                continue

        endpoint_url = f"{base}/{pid}/api"
        existing = db.query(Indexer).filter(Indexer.prowlarr_id == pid).first()
        if existing is None:
            db.add(
                Indexer(
                    name=f"{name} (Prowlarr)",
                    protocol=proto,
                    base_url=endpoint_url,
                    api_key=prowlarr_api_key.strip(),
                    categories=categories,
                    enabled=True,
                    priority=item.get("priority", 25),
                    prowlarr_id=pid,
                )
            )
            created += 1
        else:
            existing.name = f"{name} (Prowlarr)"
            existing.protocol = proto
            existing.base_url = endpoint_url
            existing.api_key = prowlarr_api_key.strip()
            existing.priority = item.get("priority", existing.priority)
            updated += 1

    db.commit()
    return {
        "ok": True,
        "created": created,
        "updated": updated,
        "skipped": skipped,
    }
