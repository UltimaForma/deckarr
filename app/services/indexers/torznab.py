"""Torznab & Newznab XML search client (also powers Prowlarr-proxied indexers)."""

import logging
import xml.etree.ElementTree as ET
from typing import Any

import httpx

logger = logging.getLogger(__name__)


async def test_torznab_newznab(base_url: str, api_key: str) -> dict[str, Any]:
    """Verify connectivity via `?t=caps`."""
    url = _normalize_api_url(base_url)
    params = {"t": "caps"}
    if api_key:
        params["apikey"] = api_key
    async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
        resp = await client.get(url, params=params)
        resp.raise_for_status()
        root = ET.fromstring(resp.text)
        server_el = root.find("server")
        title = server_el.attrib.get("title", "Indexer") if server_el is not None else "Indexer"
        return {"ok": True, "message": f"Connected to {title}"}


async def search_torznab_newznab(
    base_url: str,
    api_key: str,
    query: str,
    categories: str = "3000,3010,3040",
    protocol: str = "torznab",
    indexer_name: str = "Indexer",
    indexer_id: int | None = None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    """Query a Torznab or Newznab endpoint for audio compilations."""
    url = _normalize_api_url(base_url)
    params: dict[str, Any] = {
        "t": "search",
        "q": query,
        "limit": limit,
    }
    if categories:
        params["cat"] = categories
    if api_key:
        params["apikey"] = api_key

    async with httpx.AsyncClient(timeout=25.0, follow_redirects=True) as client:
        resp = await client.get(url, params=params)
        resp.raise_for_status()
        return _parse_rss_results(
            xml_text=resp.text,
            protocol="torrent" if protocol == "torznab" else "usenet",
            indexer_name=indexer_name,
            indexer_id=indexer_id,
        )


def _normalize_api_url(base_url: str) -> str:
    cleaned = base_url.strip().rstrip("/")
    if cleaned.endswith("/api"):
        return cleaned
    # Prowlarr URLs like http://prowlarr:9696/1/api already end in /api
    if "/api" in cleaned:
        return cleaned
    return f"{cleaned}/api"


def _parse_rss_results(
    xml_text: str,
    protocol: str,
    indexer_name: str,
    indexer_id: int | None,
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as exc:
        logger.warning("Failed to parse XML from %s: %s", indexer_name, exc)
        return results

    channel = root.find("channel")
    if channel is None:
        return results

    for item in channel.findall("item"):
        title = (item.findtext("title") or "").strip()
        if not title:
            continue

        link = (item.findtext("link") or "").strip()
        comments = (item.findtext("comments") or item.findtext("guid") or "").strip()
        pub_date = (item.findtext("pubDate") or "").strip()

        size_bytes = 0
        enclosure = item.find("enclosure")
        if enclosure is not None:
            if not link and enclosure.attrib.get("url"):
                link = enclosure.attrib["url"]
            try:
                size_bytes = int(enclosure.attrib.get("length", "0") or 0)
            except ValueError:
                size_bytes = 0

        if not size_bytes:
            size_text = item.findtext("size")
            if size_text and size_text.isdigit():
                size_bytes = int(size_text)

        seeders: int | None = None
        leechers: int | None = None
        magnet_url = ""
        infohash = ""

        # Parse torznab:attr and newznab:attr elements regardless of namespace URI
        for child in item:
            tag_local = child.tag.split("}")[-1].lower()
            if tag_local != "attr":
                continue
            attr_name = (child.attrib.get("name") or "").lower()
            attr_val = child.attrib.get("value") or ""
            if attr_name == "seeders" and attr_val.isdigit():
                seeders = int(attr_val)
            elif attr_name == "peers" and attr_val.isdigit():
                leechers = int(attr_val)
            elif attr_name == "size" and attr_val.isdigit() and not size_bytes:
                size_bytes = int(attr_val)
            elif attr_name == "magneturl" and attr_val:
                magnet_url = attr_val
            elif attr_name == "infohash" and attr_val:
                infohash = attr_val

        download_url = link or magnet_url
        if not download_url:
            continue

        results.append({
            "title": title,
            "indexer_name": indexer_name,
            "indexer_id": indexer_id,
            "protocol": protocol,
            "download_url": download_url,
            "info_url": comments,
            "size_bytes": size_bytes,
            "seeders": seeders,
            "leechers": leechers,
            "publish_date": pub_date,
            "extra": {
                "magnet_url": magnet_url,
                "infohash": infohash,
            },
        })

    return results
