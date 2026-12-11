"""NZBGet JSON-RPC Usenet download client."""

from typing import Any, Optional

import httpx

from app.services.clients.base import BaseDownloadClient, ClientDownloadStatus


class NZBGetClient(BaseDownloadClient):
    async def _rpc(self, method: str, params: Optional[list[Any]] = None) -> Any:
        auth = (self.username, self.password) if self.username else None
        payload = {"version": "1.1", "id": 1, "method": method, "params": params or []}
        async with httpx.AsyncClient(timeout=20.0, auth=auth, follow_redirects=True) as client:
            resp = await client.post(f"{self.base_url}/jsonrpc", json=payload)
            resp.raise_for_status()
            data = resp.json()
            if data.get("error"):
                raise RuntimeError(f"NZBGet error: {data['error']}")
            return data.get("result")

    async def test_connection(self) -> dict[str, Any]:
        ver = await self._rpc("version")
        return {"ok": True, "message": f"Connected to NZBGet {ver}"}

    async def add_download(
        self,
        download_url: str,
        title: str,
        extra: Optional[dict[str, Any]] = None,
    ) -> str:
        # NZBGet append(NZBFilename, Content/URL, Category, Priority, AddToTop, AddPaused, DupeKey, DupeScore, DupeMode)
        nzb_id = await self._rpc(
            "append",
            [f"{title}.nzb", download_url, self.category, 0, False, False, "", 0, "SCORE"],
        )
        if not nzb_id or int(nzb_id) <= 0:
            raise RuntimeError("NZBGet failed to enqueue NZB")
        return str(nzb_id)

    async def get_downloads(self) -> list[ClientDownloadStatus]:
        results: list[ClientDownloadStatus] = []

        groups = await self._rpc("listgroups") or []
        for g in groups:
            if self.category and (g.get("Category") or "").lower() != self.category.lower():
                continue
            total_mb = float(g.get("FileSizeMB", 0) or 0)
            rem_mb = float(g.get("RemainingSizeMB", 0) or 0)
            pct = round(((total_mb - rem_mb) / total_mb) * 100.0, 1) if total_mb > 0 else 0.0
            raw_status = (g.get("Status") or "").upper()
            status = "queued" if raw_status in {"QUEUED", "PAUSED"} else "downloading"
            results.append(
                ClientDownloadStatus(
                    external_id=str(g.get("NZBID", "")),
                    title=g.get("NZBName", ""),
                    progress=pct,
                    status=status,
                    output_path=self.remap_path(g.get("DestDir") or ""),
                )
            )

        history = await self._rpc("history", [False]) or []
        for h in history[:50]:
            if self.category and (h.get("Category") or "").lower() != self.category.lower():
                continue
            raw_status = (h.get("Status") or "").upper()
            if raw_status.startswith("SUCCESS"):
                status = "completed"
                pct = 100.0
            elif raw_status.startswith("FAILURE"):
                status = "failed"
                pct = 0.0
            else:
                status = "downloading"
                pct = 90.0
            results.append(
                ClientDownloadStatus(
                    external_id=str(h.get("NZBID", "")),
                    title=h.get("Name", ""),
                    progress=pct,
                    status=status,
                    output_path=self.remap_path(h.get("FinalDir") or h.get("DestDir") or ""),
                    error_message="" if status != "failed" else raw_status,
                )
            )
        return results
