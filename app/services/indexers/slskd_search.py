"""Soulseek search adapter using the slskd REST API (groups tracks into compilation folders)."""

import asyncio
import logging
import ntpath
from collections import defaultdict
from typing import Any

import httpx

logger = logging.getLogger(__name__)

AUDIO_EXTENSIONS = {".flac", ".mp3", ".m4a", ".alac", ".wav", ".ogg", ".opus", ".aiff", ".ape"}


def _headers(api_key: str) -> dict[str, str]:
    hdrs = {"Accept": "application/json", "Content-Type": "application/json"}
    if api_key:
        hdrs["X-API-Key"] = api_key
    return hdrs


async def test_slskd_connection(base_url: str, api_key: str) -> dict[str, Any]:
    url = base_url.strip().rstrip("/")
    async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
        resp = await client.get(f"{url}/api/v0/application", headers=_headers(api_key))
        resp.raise_for_status()
        data = resp.json()
        ver = (data.get("version") or {}).get("current", "unknown")
        return {"ok": True, "message": f"Connected to slskd {ver}"}


async def search_slskd(
    base_url: str,
    api_key: str,
    query: str,
    indexer_name: str = "Soulseek (slskd)",
    indexer_id: int | None = None,
    wait_seconds: float = 5.0,
    max_results: int = 25,
) -> list[dict[str, Any]]:
    """
    Launch a slskd search, wait briefly for Soulseek peers to respond,
    and group returned audio files into album-folder candidates.
    """
    url = base_url.strip().rstrip("/")
    hdrs = _headers(api_key)

    async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
        create_resp = await client.post(
            f"{url}/api/v0/searches",
            headers=hdrs,
            json={
                "searchText": query,
                "searchTimeout": int(max(10000, wait_seconds * 2000)),
                "filterResponses": True,
                "maximumPeerQueueLength": 500,
                "minimumPeerUploadSpeed": 0,
            },
        )
        create_resp.raise_for_status()
        search_obj = create_resp.json()
        search_id = search_obj.get("id")
        if not search_id:
            return []

        await asyncio.sleep(wait_seconds)

        res_resp = await client.get(
            f"{url}/api/v0/searches/{search_id}/responses",
            headers=hdrs,
        )
        res_resp.raise_for_status()
        peer_responses = res_resp.json() or []

        # Clean up search state on slskd
        try:
            await client.delete(f"{url}/api/v0/searches/{search_id}", headers=hdrs)
        except Exception:
            pass

    # Group files by (username, album_directory)
    folder_candidates: list[dict[str, Any]] = []
    for peer in peer_responses:
        username = peer.get("username", "")
        has_free_slot = bool(peer.get("hasFreeUploadSlot", True))
        upload_speed = int(peer.get("uploadSpeed", 0) or 0)
        files = peer.get("files") or []

        dirs: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for f in files:
            fname = f.get("filename", "")
            ext = ntpath.splitext(fname)[1].lower()
            if ext not in AUDIO_EXTENSIONS:
                continue
            parent_dir = ntpath.dirname(fname)
            dirs[parent_dir].append(f)

        for folder_path, audio_files in dirs.items():
            # Compilations / mix albums generally have either >= 4 tracks OR a single long continuous DJ mix (> 35MB)
            total_size = sum(int(f.get("size", 0) or 0) for f in audio_files)
            if len(audio_files) < 3 and total_size < 35 * 1024 * 1024:
                continue

            folder_name = ntpath.basename(folder_path) or folder_path
            parent_name = ntpath.basename(ntpath.dirname(folder_path))
            # Include parent folder if folder_name is just "CD1" or "FLAC"
            if folder_name.lower() in {"cd1", "cd2", "cd 1", "cd 2", "disc 1", "flac", "mp3"} and parent_name:
                display_title = f"{parent_name} - {folder_name}"
            else:
                display_title = folder_name

            # Infer audio format suffix if not already in folder name
            exts = {ntpath.splitext(f.get("filename", ""))[1].lower() for f in audio_files}
            bitrates = [int(f.get("bitRate", 0) or 0) for f in audio_files if f.get("bitRate")]
            bit_depths = [int(f.get("bitDepth", 0) or 0) for f in audio_files if f.get("bitDepth")]
            format_hint = ""
            if ".flac" in exts:
                format_hint = "FLAC 24bit" if any(bd >= 24 for bd in bit_depths) else "FLAC"
            elif ".mp3" in exts:
                avg_br = sum(bitrates) / len(bitrates) if bitrates else 0
                if avg_br >= 310:
                    format_hint = "MP3 320"
                elif avg_br >= 230:
                    format_hint = "MP3 V0"
                else:
                    format_hint = "MP3"
            elif ".wav" in exts:
                format_hint = "WAV"

            if format_hint and format_hint.lower() not in display_title.lower():
                display_title = f"{display_title} [{format_hint}]"

            file_payload = [
                {"filename": f["filename"], "size": int(f.get("size", 0) or 0)}
                for f in audio_files
            ]

            folder_candidates.append({
                "title": f"{display_title} ({len(audio_files)} tracks | @{username})",
                "indexer_name": indexer_name,
                "indexer_id": indexer_id,
                "protocol": "soulseek",
                "download_url": f"slskd://{username}/{folder_path}",
                "info_url": "",
                "size_bytes": total_size,
                "seeders": 1 if has_free_slot else 0,
                "leechers": int(peer.get("queueLength", 0) or 0),
                "publish_date": "",
                "extra": {
                    "slskd_username": username,
                    "slskd_directory": folder_path,
                    "slskd_files": file_payload,
                    "upload_speed": upload_speed,
                    "has_free_slot": has_free_slot,
                },
            })

    folder_candidates.sort(
        key=lambda c: (c["extra"]["has_free_slot"], c["extra"]["upload_speed"], c["size_bytes"]),
        reverse=True,
    )
    return folder_candidates[:max_results]


async def search_slskd_tracks(
    base_url: str,
    api_key: str,
    query: str,
    indexer_name: str = "Soulseek (slskd)",
    indexer_id: int | None = None,
    wait_seconds: float = 5.0,
    max_results: int = 35,
) -> list[dict[str, Any]]:
    """
    Search Soulseek (slskd) for individual Loose Tracks, Singles, EPs, and Remixes.
    Returns individual audio file candidates (ideal for grabbing 1 track straight into Loose Tracks!)
    plus compact Single/EP folders (2-10 tracks).
    """
    url = base_url.strip().rstrip("/")
    hdrs = _headers(api_key)

    async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
        create_resp = await client.post(
            f"{url}/api/v0/searches",
            headers=hdrs,
            json={
                "searchText": query,
                "searchTimeout": int(max(10000, wait_seconds * 2000)),
                "filterResponses": True,
                "maximumPeerQueueLength": 500,
                "minimumPeerUploadSpeed": 0,
            },
        )
        create_resp.raise_for_status()
        search_obj = create_resp.json()
        search_id = search_obj.get("id")
        if not search_id:
            return []

        await asyncio.sleep(wait_seconds)

        res_resp = await client.get(
            f"{url}/api/v0/searches/{search_id}/responses",
            headers=hdrs,
        )
        res_resp.raise_for_status()
        peer_responses = res_resp.json() or []

        try:
            await client.delete(f"{url}/api/v0/searches/{search_id}", headers=hdrs)
        except Exception:
            pass

    candidates: list[dict[str, Any]] = []
    for peer in peer_responses:
        username = peer.get("username", "")
        has_free_slot = bool(peer.get("hasFreeUploadSlot", True))
        upload_speed = int(peer.get("uploadSpeed", 0) or 0)
        queue_len = int(peer.get("queueLength", 0) or 0)
        files = peer.get("files") or []

        dirs: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for f in files:
            fname = f.get("filename", "")
            ext = ntpath.splitext(fname)[1].lower()
            if ext not in AUDIO_EXTENSIONS:
                continue
            size = int(f.get("size", 0) or 0)
            if size < 1_500_000:
                continue
            parent_dir = ntpath.dirname(fname)
            dirs[parent_dir].append(f)

            # Emit direct single-file candidate
            base_name = ntpath.basename(fname)
            br = int(f.get("bitRate", 0) or 0)
            bd = int(f.get("bitDepth", 0) or 0)
            fmt_hint = _infer_slskd_format({ext}, [br] if br else [], [bd] if bd else [])
            display = base_name
            if fmt_hint and fmt_hint.lower() not in display.lower():
                display = f"{display} [{fmt_hint}]"
            candidates.append({
                "title": f"{display} (1 track | @{username})",
                "indexer_name": indexer_name,
                "indexer_id": indexer_id,
                "protocol": "soulseek",
                "download_url": f"slskd://{username}/{fname}",
                "info_url": "",
                "size_bytes": size,
                "seeders": 1 if has_free_slot else 0,
                "leechers": queue_len,
                "publish_date": "",
                "extra": {
                    "slskd_username": username,
                    "slskd_directory": parent_dir,
                    "slskd_files": [{"filename": fname, "size": size}],
                    "upload_speed": upload_speed,
                    "has_free_slot": has_free_slot,
                    "single_file": True,
                },
            })

        # Also offer compact Single/EP folders (2..10 tracks) if a peer returned a whole Single/Remix EP
        for folder_path, audio_files in dirs.items():
            if not (2 <= len(audio_files) <= 10):
                continue
            total_size = sum(int(f.get("size", 0) or 0) for f in audio_files)
            folder_name = ntpath.basename(folder_path) or folder_path
            exts = {ntpath.splitext(f.get("filename", ""))[1].lower() for f in audio_files}
            bitrates = [int(f.get("bitRate", 0) or 0) for f in audio_files if f.get("bitRate")]
            bit_depths = [int(f.get("bitDepth", 0) or 0) for f in audio_files if f.get("bitDepth")]
            fmt_hint = _infer_slskd_format(exts, bitrates, bit_depths)
            display = folder_name
            if fmt_hint and fmt_hint.lower() not in display.lower():
                display = f"{display} [{fmt_hint}]"
            file_payload = [{"filename": f["filename"], "size": int(f.get("size", 0) or 0)} for f in audio_files]
            candidates.append({
                "title": f"{display} ({len(audio_files)} tracks EP/Single | @{username})",
                "indexer_name": indexer_name,
                "indexer_id": indexer_id,
                "protocol": "soulseek",
                "download_url": f"slskd://{username}/{folder_path}",
                "info_url": "",
                "size_bytes": total_size,
                "seeders": 1 if has_free_slot else 0,
                "leechers": queue_len,
                "publish_date": "",
                "extra": {
                    "slskd_username": username,
                    "slskd_directory": folder_path,
                    "slskd_files": file_payload,
                    "upload_speed": upload_speed,
                    "has_free_slot": has_free_slot,
                    "single_file": False,
                },
            })

    candidates.sort(
        key=lambda c: (
            c["extra"]["has_free_slot"],
            "flac" in c["title"].lower(),
            c["extra"]["upload_speed"],
            c["size_bytes"],
        ),
        reverse=True,
    )
    return candidates[:max_results]


def _infer_slskd_format(exts: set[str], bitrates: list[int], bit_depths: list[int]) -> str:
    if ".flac" in exts:
        return "FLAC 24bit" if any(bd >= 24 for bd in bit_depths) else "FLAC"
    if ".mp3" in exts:
        avg_br = sum(bitrates) / len(bitrates) if bitrates else 0
        if avg_br >= 310:
            return "MP3 320"
        if avg_br >= 230:
            return "MP3 V0"
        return "MP3"
    if ".wav" in exts:
        return "WAV"
    if ".alac" in exts:
        return "ALAC"
    if ".aiff" in exts:
        return "WAV"
    return ""
