"""Factory for instantiating the right download client from a DB model."""

from app.models import DownloadClient
from app.services.clients.base import BaseDownloadClient
from app.services.clients.nzbget import NZBGetClient
from app.services.clients.qbittorrent import QBittorrentClient
from app.services.clients.sabnzbd import SABnzbdClient
from app.services.clients.slskd_client import SlskdDownloadClient
from app.services.clients.transmission import TransmissionClient

CLIENT_MAP = {
    "qbittorrent": QBittorrentClient,
    "transmission": TransmissionClient,
    "sabnzbd": SABnzbdClient,
    "nzbget": NZBGetClient,
    "slskd": SlskdDownloadClient,
}


def build_download_client(record: DownloadClient) -> BaseDownloadClient:
    cls = CLIENT_MAP.get((record.client_type or "").lower())
    if cls is None:
        raise ValueError(f"Unsupported download client type: {record.client_type}")
    return cls(
        base_url=record.base_url,
        username=record.username,
        password=record.password,
        api_key=record.api_key,
        category=record.category,
        remote_path=record.remote_path,
        local_path=record.local_path,
    )
