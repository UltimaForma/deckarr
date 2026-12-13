"""qBittorrent WebUI API v2 client with CSRF headers and v5.2+ Bearer API Key support."""

from typing import Any, Optional

import httpx

from app.services.clients.base import BaseDownloadClient, ClientDownloadStatus


class QBittorrentClient(BaseDownloadClient):
    async def _authed_client(self) -> httpx.AsyncClient:
        headers: dict[str, str] = {
            "Referer": f"{self.base_url}/",
            "Origin": self.base_url,
        }
        # qBittorrent v5.2+ stateless API Key authentication (`Authorization: Bearer qbt_...`)
        if self.api_key and self.api_key.strip():
            headers["Authorization"] = f"Bearer {self.api_key.strip()}"
            return httpx.AsyncClient(timeout=20.0, headers=headers, follow_redirects=True)

        client = httpx.AsyncClient(timeout=20.0, headers=headers, follow_redirects=True)
        if self.username or self.password:
            resp = await client.post(
                f"{self.base_url}/api/v2/auth/login",
                data={"username": self.username, "password": self.password},
            )
            if resp.status_code >= 400:
                await client.aclose()
                raise RuntimeError(f"qBittorrent login HTTP {resp.status_code}: {resp.text.strip()[:120]}")
            if resp.text.strip().lower() != "ok.":
                await client.aclose()
                raise RuntimeError(
                    f"qBittorrent authentication failed ({resp.text.strip() or 'invalid credentials / IP ban'})"
                )
        return client

    async def test_connection(self) -> dict[str, Any]:
        client = await self._authed_client()
        try:
            resp = await client.get(f"{self.base_url}/api/v2/app/version")
            if resp.status_code == 403:
                raise RuntimeError(
                    "qBittorrent returned 403 Forbidden (check API Key, Secure cookie flag over HTTP, or IP whitelist)"
                )
            resp.raise_for_status()
            mode = "API Key" if self.api_key.strip() else ("login" if self.username else "whitelist bypass")
            return {"ok": True, "message": f"Connected to qBittorrent {resp.text.strip()} ({mode})"}
        finally:
            await client.aclose()

    async def add_download(
        self,
        download_url: str,
        title: str,
        extra: Optional[dict[str, Any]] = None,
    ) -> str:
        client = await self._authed_client()
        try:
            try:
                await client.post(
                    f"{self.base_url}/api/v2/torrents/createCategory",
                    data={"category": self.category, "savePath": ""},
                )
            except Exception:
                pass

            resp = await client.post(
                f"{self.base_url}/api/v2/torrents/add",
                data={
                    "urls": download_url,
                    "category": self.category,
                    "tags": "compilarr",
                },
            )
            resp.raise_for_status()
            if resp.text.strip().lower() == "fails.":
                raise RuntimeError("qBittorrent rejected the torrent URL/magnet")

            infohash = (extra or {}).get("infohash", "")
            return infohash.lower() if infohash else title
        finally:
            await client.aclose()

    async def get_downloads(self) -> list[ClientDownloadStatus]:
        client = await self._authed_client()
        try:
            resp = await client.get(
                f"{self.base_url}/api/v2/torrents/info",
                params={"category": self.category},
            )
            resp.raise_for_status()
            items = resp.json() or []
            if not items:
                # Fallback without category filter in case torrent category was renamed or blank
                resp_all = await client.get(f"{self.base_url}/api/v2/torrents/info")
                if resp_all.status_code == 200:
                    items = resp_all.json() or []
            results: list[ClientDownloadStatus] = []
            for t in items:
                state = (t.get("state") or "").lower()
                progress = round(float(t.get("progress", 0.0)) * 100.0, 1)
                if state in {"error", "missingfiles"}:
                    status = "failed"
                elif progress >= 100.0 or state in {"uploading", "stalledup", "pausedup", "stoppedup", "queuedup", "forcedup"}:
                    status = "completed"
                elif state in {"queueddl", "metadl", "allocating"}:
                    status = "queued"
                else:
                    status = "downloading"

                raw_path = t.get("content_path") or t.get("save_path") or ""
                results.append(
                    ClientDownloadStatus(
                        external_id=(t.get("hash") or "").lower(),
                        title=t.get("name", ""),
                        progress=progress,
                        status=status,
                        output_path=self.remap_path(raw_path),
                    )
                )
            return results
        finally:
            await client.aclose()

    async def remove_download(self, external_id: str, delete_files: bool = True) -> bool:
        """Remove a completed torrent from qBittorrent (and optionally delete downloaded data)."""
        if not external_id:
            return False
        client = await self._authed_client()
        try:
            resp = await client.post(
                f"{self.base_url}/api/v2/torrents/delete",
                data={
                    "hashes": external_id.lower(),
                    "deleteFiles": "true" if delete_files else "false",
                },
            )
            resp.raise_for_status()
            return True
        finally:
            await client.aclose()
