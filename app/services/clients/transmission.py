"""Transmission JSON-RPC download client."""

from typing import Any, Optional

import httpx

from app.services.clients.base import BaseDownloadClient, ClientDownloadStatus


class TransmissionClient(BaseDownloadClient):
    def _rpc_url(self) -> str:
        if self.base_url.endswith("/rpc"):
            return self.base_url
        return f"{self.base_url}/transmission/rpc"

    async def _rpc_call(self, method: str, arguments: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        auth = (self.username, self.password) if self.username else None
        payload = {"method": method, "arguments": arguments or {}}
        headers: dict[str, str] = {}

        async with httpx.AsyncClient(timeout=20.0, auth=auth, follow_redirects=True) as client:
            resp = await client.post(self._rpc_url(), json=payload, headers=headers)
            if resp.status_code == 409:
                session_id = resp.headers.get("X-Transmission-Session-Id", "")
                headers["X-Transmission-Session-Id"] = session_id
                resp = await client.post(self._rpc_url(), json=payload, headers=headers)
            resp.raise_for_status()
            data = resp.json()
            if data.get("result") != "success":
                raise RuntimeError(f"Transmission RPC error: {data.get('result')}")
            return data.get("arguments") or {}

    async def test_connection(self) -> dict[str, Any]:
        args = await self._rpc_call("session-get")
        ver = args.get("version", "unknown")
        return {"ok": True, "message": f"Connected to Transmission {ver}"}

    async def add_download(
        self,
        download_url: str,
        title: str,
        extra: Optional[dict[str, Any]] = None,
    ) -> str:
        args = await self._rpc_call(
            "torrent-add",
            {"filename": download_url, "labels": [self.category]},
        )
        added = args.get("torrent-added") or args.get("torrent-duplicate") or {}
        return str(added.get("hashString") or added.get("id") or title).lower()

    async def get_downloads(self) -> list[ClientDownloadStatus]:
        args = await self._rpc_call(
            "torrent-get",
            {
                "fields": [
                    "id", "hashString", "name", "percentDone",
                    "status", "downloadDir", "errorString", "labels",
                ]
            },
        )
        results: list[ClientDownloadStatus] = []
        for t in args.get("torrents") or []:
            labels = t.get("labels") or []
            if self.category and labels and self.category not in labels:
                continue
            pct = round(float(t.get("percentDone", 0.0)) * 100.0, 1)
            t_status = int(t.get("status", 0))
            err = t.get("errorString") or ""
            if err:
                status = "failed"
            elif pct >= 100.0 or t_status in (5, 6):
                status = "completed"
            elif t_status in (0, 1, 2, 3):
                status = "queued"
            else:
                status = "downloading"

            dl_dir = t.get("downloadDir", "").rstrip("/")
            name = t.get("name", "")
            full_path = f"{dl_dir}/{name}" if dl_dir and name else dl_dir
            results.append(
                ClientDownloadStatus(
                    external_id=str(t.get("hashString") or t.get("id") or "").lower(),
                    title=name,
                    progress=pct,
                    status=status,
                    output_path=self.remap_path(full_path),
                    error_message=err,
                )
            )
        return results
