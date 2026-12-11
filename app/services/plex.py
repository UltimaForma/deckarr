"""Plex Media Server integration (Plex Connect: test, list music libraries, auto-refresh)."""

import logging
import xml.etree.ElementTree as ET
from typing import Any, Optional

import httpx
from sqlalchemy.orm import Session

from app.utils import get_setting

logger = logging.getLogger(__name__)


async def list_plex_music_libraries(plex_url: str, plex_token: str) -> dict[str, Any]:
    """Test Plex connectivity and return all Music (type='artist') library sections."""
    base = plex_url.strip().rstrip("/")
    token = plex_token.strip()
    if not base or not token:
        raise ValueError("Plex URL and X-Plex-Token are required")

    headers = {"X-Plex-Token": token, "Accept": "application/xml"}
    async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
        resp = await client.get(f"{base}/library/sections", headers=headers)
        resp.raise_for_status()

    root = ET.fromstring(resp.text)
    server_name = root.attrib.get("friendlyName", "Plex Media Server")
    libraries: list[dict[str, Any]] = []
    for d in root.findall("Directory"):
        if (d.attrib.get("type") or "").lower() != "artist":
            continue
        locations = [loc.attrib.get("path", "") for loc in d.findall("Location") if loc.attrib.get("path")]
        libraries.append({
            "id": d.attrib.get("key", ""),
            "title": d.attrib.get("title", "Music"),
            "locations": locations,
        })

    return {
        "ok": True,
        "message": f"Connected to {server_name} ({len(libraries)} music library/libraries found)",
        "libraries": libraries,
    }


async def trigger_plex_refresh(
    plex_url: str,
    plex_token: str,
    section_id: str,
    folder_path: Optional[str] = None,
) -> dict[str, Any]:
    """Trigger a Plex library scan (optionally targeted to a specific subfolder path)."""
    base = plex_url.strip().rstrip("/")
    token = plex_token.strip()
    if not base or not token or not section_id:
        return {"ok": False, "message": "Plex URL, Token, and Library Section ID are required"}

    params: dict[str, str] = {"X-Plex-Token": token}
    if folder_path:
        params["path"] = folder_path

    async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
        resp = await client.get(f"{base}/library/sections/{section_id}/refresh", params=params)
        resp.raise_for_status()

    return {"ok": True, "message": f"Plex scan triggered for section #{section_id}"}


def trigger_plex_refresh_sync_best_effort(db: Session) -> None:
    """
    Synchronous best-effort Plex refresh called after imports, re-tags, cover embeds,
    or Loose Tracks curation when `plex_auto_sync == 'true'`.
    """
    if get_setting(db, "plex_auto_sync", "false").lower() != "true":
        return
    base = get_setting(db, "plex_url", "").strip().rstrip("/")
    token = get_setting(db, "plex_token", "").strip()
    section_id = get_setting(db, "plex_library_section_id", "").strip()
    if not base or not token or not section_id:
        return
    try:
        with httpx.Client(timeout=8.0, follow_redirects=True) as client:
            client.get(f"{base}/library/sections/{section_id}/refresh", params={"X-Plex-Token": token})
        logger.info("Triggered automatic Plex library refresh for section %s", section_id)
    except Exception as exc:
        logger.warning("Automatic Plex refresh failed: %s", exc)
