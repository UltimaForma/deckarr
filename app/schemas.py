"""Pydantic schemas for Compilarr v1.1 API requests and responses."""

from datetime import datetime
from typing import Any, Optional
from pydantic import BaseModel, Field


class TrackSchema(BaseModel):
    disc: int = 1
    number: str = ""
    artist: str = ""
    title: str = ""
    duration_ms: Optional[int] = None


class ReleaseOut(BaseModel):
    id: int
    series_id: int
    series_title: str = ""
    entry_kind: str = "series"
    volume_number: str
    volume_sort_order: float
    edition: str = "standard"
    title: str
    mixer: str
    disc_mixers: dict[str, str] = Field(default_factory=dict)
    release_date: str
    year: Optional[int] = None
    release_type: str
    label: str
    catalog_number: str
    cover_url: str
    disc_count: int
    track_count: int
    present_track_count: int = 0
    missing_track_count: int = 0
    has_official_tracklist: bool = False
    tracks: list[TrackSchema] = Field(default_factory=list)
    musicbrainz_release_group_id: Optional[str] = None
    musicbrainz_release_id: Optional[str] = None
    discogs_master_id: Optional[int] = None
    discogs_release_id: Optional[int] = None
    monitored: bool
    status: str
    quality_obtained: str
    local_path: str


class ReleaseUpdate(BaseModel):
    monitored: Optional[bool] = None
    volume_number: Optional[str] = None
    mixer: Optional[str] = None
    disc_mixers: Optional[dict[str, str]] = None
    edition: Optional[str] = None
    status: Optional[str] = None


class ReleaseCreateManual(BaseModel):
    title: str
    volume_number: str = ""
    edition: str = "standard"
    mixer: str = "Various Artists"
    disc_mixers: dict[str, str] = Field(default_factory=dict)
    year: Optional[int] = None
    release_type: str = "DJ-mix"
    label: str = ""
    monitored: bool = True


class SeriesOut(BaseModel):
    id: int
    title: str
    sort_title: str
    slug: str
    description: str
    cover_url: str
    genres: list[str] = Field(default_factory=list)
    entry_kind: str = "series"       # series | compilation | artist
    edition_mode: str = "both"       # both | mixed | unmixed | any
    series_type: str
    musicbrainz_series_id: Optional[str] = None
    musicbrainz_artist_id: Optional[str] = None
    discogs_query: str
    discogs_label_id: Optional[int] = None
    discogs_artist_id: Optional[int] = None
    monitored: bool
    auto_search: bool
    quality_profile_id: int
    root_folder: str
    folder_template: str
    plex_album_artist_mode: str
    total_releases: int = 0
    monitored_releases: int = 0
    imported_releases: int = 0
    curated_releases: int = 0
    downloading_releases: int = 0
    mixed_total: int = 0
    mixed_imported: int = 0
    unmixed_total: int = 0
    unmixed_imported: int = 0
    incomplete_releases: int = 0
    latest_year: Optional[int] = None
    created_at: datetime
    last_refreshed_at: Optional[datetime] = None


class SeriesDetailOut(SeriesOut):
    releases: list[ReleaseOut] = Field(default_factory=list)


class SeriesCreate(BaseModel):
    title: str
    description: str = ""
    cover_url: str = ""
    genres: list[str] = Field(default_factory=list)
    entry_kind: str = "series"       # series | compilation | artist
    edition_mode: Optional[str] = None
    series_type: str = "both"
    musicbrainz_series_id: Optional[str] = None
    musicbrainz_artist_id: Optional[str] = None
    discogs_query: str = ""
    discogs_label_id: Optional[int] = None
    discogs_artist_id: Optional[int] = None
    monitored: bool = True
    auto_search: bool = True
    quality_profile_id: int = 1
    root_folder: Optional[str] = None
    folder_template: Optional[str] = None
    plex_album_artist_mode: Optional[str] = None
    monitor_mode: str = "all"        # all | future | none
    search_on_add: bool = False


class SeriesUpdate(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    cover_url: Optional[str] = None
    genres: Optional[list[str]] = None
    entry_kind: Optional[str] = None
    edition_mode: Optional[str] = None
    cleanup_unwanted_editions: bool = False
    series_type: Optional[str] = None
    musicbrainz_series_id: Optional[str] = None
    musicbrainz_artist_id: Optional[str] = None
    discogs_query: Optional[str] = None
    discogs_label_id: Optional[int] = None
    discogs_artist_id: Optional[int] = None
    monitored: Optional[bool] = None
    auto_search: Optional[bool] = None
    quality_profile_id: Optional[int] = None
    root_folder: Optional[str] = None
    folder_template: Optional[str] = None
    plex_album_artist_mode: Optional[str] = None


class MetadataSeriesResult(BaseModel):
    source: str  # musicbrainz | discogs
    entry_kind: str = "series"  # series | compilation | artist
    title: str
    description: str = ""
    cover_url: str = ""
    genres: list[str] = Field(default_factory=list)
    musicbrainz_series_id: Optional[str] = None
    musicbrainz_artist_id: Optional[str] = None
    discogs_query: str = ""
    discogs_label_id: Optional[int] = None
    discogs_artist_id: Optional[int] = None
    estimated_releases: int = 0
    series_type: str = "both"
    sample_titles: list[str] = Field(default_factory=list)
    already_added: bool = False


class IndexerCreate(BaseModel):
    name: str
    protocol: str  # torznab | newznab | slskd
    base_url: str
    api_key: str = ""
    categories: str = "3000,3010,3040"
    enabled: bool = True
    priority: int = 25


class IndexerOut(IndexerCreate):
    id: int
    prowlarr_id: Optional[int] = None


class DownloadClientCreate(BaseModel):
    name: str
    client_type: str  # qbittorrent | transmission | sabnzbd | nzbget | slskd
    protocol: str     # torrent | usenet | soulseek
    base_url: str
    username: str = ""
    password: str = ""
    api_key: str = ""
    category: str = "compilarr"
    remote_path: str = ""
    local_path: str = ""
    enabled: bool = True
    priority: int = 1


class DownloadClientUpdate(BaseModel):
    name: Optional[str] = None
    client_type: Optional[str] = None
    protocol: Optional[str] = None
    base_url: Optional[str] = None
    username: Optional[str] = None
    password: Optional[str] = None  # empty string preserves existing password unless clear_password=True
    api_key: Optional[str] = None   # empty string preserves existing api_key unless clear_api_key=True
    clear_password: bool = False
    clear_api_key: bool = False
    category: Optional[str] = None
    remote_path: Optional[str] = None
    local_path: Optional[str] = None
    enabled: Optional[bool] = None
    priority: Optional[int] = None


class DownloadClientOut(BaseModel):
    id: int
    name: str
    client_type: str
    protocol: str
    base_url: str
    username: str
    category: str
    remote_path: str
    local_path: str
    enabled: bool
    priority: int
    has_password: bool = False
    has_api_key: bool = False


class QualityProfileCreate(BaseModel):
    name: str
    cutoff: str = "FLAC"
    allowed_qualities: list[str] = Field(default_factory=lambda: ["FLAC 24bit", "FLAC", "MP3 320"])
    preferred_words: list[str] = Field(default_factory=list)
    rejected_words: list[str] = Field(default_factory=list)
    min_score: int = 40


class QualityProfileOut(QualityProfileCreate):
    id: int


class SearchCandidateOut(BaseModel):
    title: str
    indexer_name: str
    indexer_id: Optional[int] = None
    protocol: str  # torrent | usenet | soulseek
    download_url: str
    info_url: str = ""
    size_bytes: int = 0
    seeders: Optional[int] = None
    leechers: Optional[int] = None
    publish_date: str = ""
    quality: str = "Unknown"
    score: int = 0
    rejected: bool = False
    rejection_reasons: list[str] = Field(default_factory=list)
    score_breakdown: list[str] = Field(default_factory=list)
    extra: dict[str, Any] = Field(default_factory=dict)


class GrabRequest(BaseModel):
    release_id: int
    candidate: SearchCandidateOut


class LooseTrackGrabRequest(BaseModel):
    artist: str
    title: str
    candidate: SearchCandidateOut


class DownloadItemOut(BaseModel):
    id: int
    release_id: Optional[int] = None
    release_title: str = ""
    series_id: int = 0
    series_title: str = ""
    download_client_id: Optional[int] = None
    client_name: str = ""
    external_id: str
    title: str
    protocol: str
    indexer_name: str
    quality: str
    size_bytes: int
    progress: float
    status: str
    download_path: str
    error_message: str
    created_at: datetime


class HistoryEventOut(BaseModel):
    id: int
    event_type: str
    series_id: Optional[int] = None
    release_id: Optional[int] = None
    title: str
    details: str
    created_at: datetime


class ManualImportCandidate(BaseModel):
    folder_path: str
    folder_name: str
    audio_file_count: int
    detected_quality: str
    total_size_bytes: int
    matched_series_id: Optional[int] = None
    matched_series_title: str = ""
    matched_release_id: Optional[int] = None
    matched_release_title: str = ""
    match_score: int = 0


class ManualImportRequest(BaseModel):
    folder_path: str
    release_id: int
    import_mode: Optional[str] = None


class CurateTracksRequest(BaseModel):
    file_paths: list[str] = Field(default_factory=list)
    mode: str = "move"  # move | copy
    cleanup_after: bool = False


class DeleteLooseTrackRequest(BaseModel):
    file_path: str


class BatchDeleteLooseTracksRequest(BaseModel):
    file_paths: list[str] = Field(default_factory=list)


class ApplyLooseTrackIdentityRequest(BaseModel):
    file_path: str
    artist: str
    title: str
