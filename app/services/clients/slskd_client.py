"""Soulseek (slskd) download client for enqueuing and monitoring compilation folders."""

import ntpath
from typing import Any, Optional

import httpx

from app.services.clients.base import BaseDownloadClient, ClientDownloadStatus


class SlskdDownloadClient(BaseDownloadClient):
    def _headers(self) -> dict[str, str]:
        hdrs = {"Accept": "application/json", "Content-Type": "application/json"}
        if self.api_key:
            hdrs["X-API-Key"] = self.api_key
        return hdrs

    async def test_connection(self) -> dict[str, Any]:
        async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
            resp = await client.get(f"{self.base_url}/api/v0/application", headers=self._headers())
            resp.raise_for_status()
            data = resp.json()
            ver = (data.get("version") or {}).get("current", "unknown")
            return {"ok": True, "message": f"Connected to slskd {ver}"}

    async def add_download(
        self,
        download_url: str,
        title: str,
        extra: Optional[dict[str, Any]] = None,
    ) -> str:
        meta = extra or {}
        username = meta.get("slskd_username", "")
        directory = meta.get("slskd_directory", "")
        files = meta.get("slskd_files") or []
        if not username or not files:
            raise RuntimeError("slskd download requires slskd_username and slskd_files metadata")

        async with httpx.AsyncClient(timeout=25.0, follow_redirects=True) as client:
            resp = await client.post(
                f"{self.base_url}/api/v0/transfers/downloads/{username}",
                headers=self._headers(),
                json=files,
            )
            resp.raise_for_status()

        # Use username::directory as stable external identifier
        return f"{username}::{directory}"

    async def get_downloads(self) -> list[ClientDownloadStatus]:
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
            resp = await client.get(f"{self.base_url}/api/v0/transfers/downloads", headers=self._headers())
            resp.raise_for_status()
            users = resp.json() or []

        results: list[ClientDownloadStatus] = []
        for user_entry in users:
            username = user_entry.get("username", "")
            for dir_entry in user_entry.get("directories") or []:
                directory = dir_entry.get("directory", "")
                files = dir_entry.get("files") or []
                if not files:
                    continue

                total_bytes = sum(int(f.get("size", 0) or 0) for f in files)
                transferred = sum(int(f.get("bytesTransferred", 0) or 0) for f in files)
                pct = round((transferred / total_bytes) * 100.0, 1) if total_bytes > 0 else 0.0

                states = [(f.get("state") or "").lower() for f in files]
                if all("succeeded" in s or "completed" in s for s in states):
                    status = "completed"
                    pct = 100.0
                elif any("errored" in s or "rejected" in s or "timedout" in s for s in states) and not any("inprogress" in s or "queued" in s for s in states):
                    status = "failed"
                elif any("inprogress" in s for s in states):
                    status = "downloading"
                else:
                    status = "queued"

                folder_leaf = ntpath.basename(directory.rstrip("\\/")) or directory
                # slskd saves into `<downloads>/<folder_leaf>`
                raw_path = f"{self.remote_path.rstrip('/')}/{folder_leaf}" if self.remote_path else folder_leaf

                results.append(
                    ClientDownloadStatus(
                        external_id=f"{username}::{directory}",
                        title=folder_leaf,
                        progress=pct,
                        status=status,
                        output_path=self.remap_path(raw_path),
                    )
                )
        return results
