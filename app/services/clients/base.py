"""Abstract download client interface and normalized status structures."""

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any, Optional


@dataclass
class ClientDownloadStatus:
    external_id: str
    title: str
    progress: float          # 0.0 to 100.0
    status: str              # queued | downloading | completed | failed
    output_path: str = ""
    error_message: str = ""


class BaseDownloadClient(ABC):
    """Common interface implemented by all torrent, usenet, and Soulseek clients."""

    def __init__(
        self,
        base_url: str,
        username: str = "",
        password: str = "",
        api_key: str = "",
        category: str = "compilarr",
        remote_path: str = "",
        local_path: str = "",
    ):
        self.base_url = base_url.strip().rstrip("/")
        self.username = username
        self.password = password
        self.api_key = api_key
        self.category = category or "compilarr"
        self.remote_path = remote_path.strip()
        self.local_path = local_path.strip()

    def remap_path(self, path: str) -> str:
        """Translate container/remote download path to Compilarr's local path if configured."""
        if not path or not self.remote_path or not self.local_path:
            return path
        norm_remote = self.remote_path.replace("\\", "/").rstrip("/")
        norm_path = path.replace("\\", "/")
        if norm_path.startswith(norm_remote):
            suffix = norm_path[len(norm_remote):].lstrip("/")
            base_local = self.local_path.replace("\\", "/").rstrip("/")
            return f"{base_local}/{suffix}" if suffix else base_local
        return path

    @abstractmethod
    async def test_connection(self) -> dict[str, Any]:
        """Return {'ok': True, 'message': '...'} or raise an exception."""

    @abstractmethod
    async def add_download(
        self,
        download_url: str,
        title: str,
        extra: Optional[dict[str, Any]] = None,
    ) -> str:
        """Enqueue a release and return an external tracking ID (hash, nzo_id, or folder key)."""

    @abstractmethod
    async def get_downloads(self) -> list[ClientDownloadStatus]:
        """Return active and recently completed downloads managed by this client."""

    async def remove_download(self, external_id: str, delete_files: bool = True) -> bool:
        """Remove a completed download from the client (optionally deleting its download-folder files)."""
        return False
