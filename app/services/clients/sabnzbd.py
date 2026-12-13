"""SABnzbd Usenet download client."""

from typing import Any, Optional

import httpx

from app.services.clients.base import BaseDownloadClient, ClientDownloadStatus


class SABnzbdClient(BaseDownloadClient):
    async def _api(self, mode: str, extra_params: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        params: dict[str, Any] = {
            "mode": mode,
            "apikey": self.api_key,
            "output": "json",
        }
        if extra_params:
            params.update(extra_params)
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
            resp = await client.get(f"{self.base_url}/api", params=params)
            resp.raise_for_status()
            data = resp.json()
            if data.get("status") is False and data.get("error"):
                raise RuntimeError(f"SABnzbd error: {data['error']}")
            return data

    async def test_connection(self) -> dict[str, Any]:
        data = await self._api("version")
        return {"ok": True, "message": f"Connected to SABnzbd {data.get('version', 'unknown')}"}

    async def add_download(
        self,
        download_url: str,
        title: str,
        extra: Optional[dict[str, Any]] = None,
    ) -> str:
        data = await self._api(
            "addurl",
            {
                "name": download_url,
                "nzbname": title,
                "cat": self.category,
            },
        )
        nzo_ids = data.get("nzo_ids") or []
        if not nzo_ids:
            raise RuntimeError("SABnzbd did not return an nzo_id")
        return str(nzo_ids[0])

    async def get_downloads(self) -> list[ClientDownloadStatus]:
        results: list[ClientDownloadStatus] = []

        # Active queue (fetch across all categories so nzo_id matching never misses category casing)
        q_data = await self._api("queue")
        for slot in (q_data.get("queue") or {}).get("slots") or []:
            pct = float(slot.get("percentage", 0) or 0)
            raw_status = (slot.get("status") or "").lower()
            status = "queued" if raw_status in {"queued", "paused"} else "downloading"
            results.append(
                ClientDownloadStatus(
                    external_id=str(slot.get("nzo_id", "")),
                    title=slot.get("filename", ""),
                    progress=pct,
                    status=status,
                    output_path="",
                )
            )

        # Recent history (completed / failed / incomplete)
        h_data = await self._api("history", {"limit": 80})
        for slot in (h_data.get("history") or {}).get("slots") or []:
            raw_status = (slot.get("status") or "").lower()
            fail_msg = (slot.get("fail_message") or "").strip()

            # Inspect SABnzbd stage_log for incomplete repair / unpack / missing articles even if status looks ambiguous
            stage_fail = ""
            for st_entry in slot.get("stage_log") or []:
                st_name = (st_entry.get("name") or "").lower()
                st_actions = " ".join(str(a) for a in (st_entry.get("actions") or []))
                st_low = st_actions.lower()
                if any(
                    bad in st_low
                    for bad in (
                        "repair failed",
                        "unpacking failed",
                        "encrypted",
                        "aborted",
                        "missing articles",
                        "out of your server",
                        "not enough repair blocks",
                        "crc error",
                    )
                ):
                    stage_fail = f"{st_name}: {st_actions[:180]}"
                    break

            if raw_status in {"failed", "aborted", "deleted"} or fail_msg or stage_fail:
                status = "failed"
                pct = 0.0
                if not fail_msg:
                    fail_msg = stage_fail or f"SABnzbd reported status '{raw_status}'"
            elif raw_status == "completed":
                status = "completed"
                pct = 100.0
            else:
                status = "downloading"
                pct = 95.0

            storage = slot.get("storage") or ""
            results.append(
                ClientDownloadStatus(
                    external_id=str(slot.get("nzo_id", "")),
                    title=slot.get("name", ""),
                    progress=pct,
                    status=status,
                    output_path=self.remap_path(storage),
                    error_message=fail_msg,
                )
            )
        return results

    async def remove_download(self, external_id: str, delete_files: bool = True) -> bool:
        """Delete a completed download entry from SABnzbd history (and optionally leftover download files)."""
        if not external_id:
            return False
        data = await self._api(
            "history",
            {
                "name": "delete",
                "value": external_id,
                "del_files": 1 if delete_files else 0,
            },
        )
        return bool(data.get("status", True))
