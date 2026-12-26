"""SQLAlchemy ORM models for Compilarr v1.1 (Series, Compilations, Artists, Mixed/Unmixed, Per-Disc DJs)."""

from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import (
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class QualityProfile(Base):
    __tablename__ = "quality_profiles"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(120), unique=True, nullable=False)
    cutoff: Mapped[str] = mapped_column(String(50), default="FLAC")
    allowed_qualities: Mapped[str] = mapped_column(Text, default="[]")  # JSON list
    preferred_words: Mapped[str] = mapped_column(Text, default="[]")    # JSON list
    rejected_words: Mapped[str] = mapped_column(Text, default="[]")     # JSON list
    min_score: Mapped[int] = mapped_column(Integer, default=40)

    series_list: Mapped[list["Series"]] = relationship(back_populates="quality_profile")


class Series(Base):
    """
    Top-level library entity:
    - entry_kind='series'      -> Mix Series (downloads Mixed & Unmixed into Series (Mixed) & Series (Unmixed))
    - entry_kind='compilation' -> Standard Compilation Series (e.g. Trancemaster -> Compilations)
    - entry_kind='artist'      -> Electronic Artist (studio albums -> Artist Albums)
    """

    __tablename__ = "series"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    title: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    sort_title: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    slug: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    description: Mapped[str] = mapped_column(Text, default="")
    cover_url: Mapped[str] = mapped_column(String(1024), default="")
    genres: Mapped[str] = mapped_column(Text, default="[]")  # JSON list

    # v1.1 category & edition tracking
    entry_kind: Mapped[str] = mapped_column(String(32), default="series", index=True)  # series | compilation | artist
    edition_mode: Mapped[str] = mapped_column(String(32), default="both")  # both | mixed | unmixed | any
    series_type: Mapped[str] = mapped_column(String(50), default="both")  # compilation | dj_mix | both | album

    # Metadata provider IDs
    musicbrainz_series_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True, index=True)
    musicbrainz_artist_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True, index=True)
    discogs_query: Mapped[str] = mapped_column(String(255), default="")
    discogs_label_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    discogs_artist_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)

    # Monitoring & library settings
    monitored: Mapped[bool] = mapped_column(Boolean, default=True)
    auto_search: Mapped[bool] = mapped_column(Boolean, default=True)
    quality_profile_id: Mapped[int] = mapped_column(ForeignKey("quality_profiles.id"), default=1)
    root_folder: Mapped[str] = mapped_column(String(1024), default="/allmusic")
    folder_template: Mapped[str] = mapped_column(String(255), default="{Series}/{Volume} - {Title} ({Year})")
    plex_album_artist_mode: Mapped[str] = mapped_column(String(50), default="mixer_per_disc")

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)
    last_refreshed_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)

    quality_profile: Mapped["QualityProfile"] = relationship(back_populates="series_list")
    releases: Mapped[list["Release"]] = relationship(
        back_populates="series",
        cascade="all, delete-orphan",
        order_by="Release.volume_sort_order",
    )


class Release(Base):
    """An individual album/volume belonging to a Series, Compilation, or Artist."""

    __tablename__ = "releases"
    __table_args__ = (
        UniqueConstraint("series_id", "title", "volume_number", "edition", name="uq_series_release_title_vol_ed"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    series_id: Mapped[int] = mapped_column(ForeignKey("series.id", ondelete="CASCADE"), index=True)

    volume_number: Mapped[str] = mapped_column(String(64), default="")
    volume_sort_order: Mapped[float] = mapped_column(Float, default=999999.0, index=True)
    edition: Mapped[str] = mapped_column(String(32), default="standard", index=True)  # mixed | unmixed | standard
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    mixer: Mapped[str] = mapped_column(String(255), default="Various Artists")
    disc_mixers_json: Mapped[str] = mapped_column(Text, default="{}")  # JSON map {"1": "DJ A", "2": "DJ B"}
    release_date: Mapped[str] = mapped_column(String(32), default="")
    year: Mapped[Optional[int]] = mapped_column(Integer, nullable=True, index=True)
    release_type: Mapped[str] = mapped_column(String(64), default="Compilation")  # DJ-mix | Compilation | Album | Mixtape
    label: Mapped[str] = mapped_column(String(255), default="")
    catalog_number: Mapped[str] = mapped_column(String(128), default="")
    cover_url: Mapped[str] = mapped_column(String(1024), default="")
    disc_count: Mapped[int] = mapped_column(Integer, default=1)
    track_count: Mapped[int] = mapped_column(Integer, default=0)
    present_track_count: Mapped[int] = mapped_column(Integer, default=0)
    missing_track_count: Mapped[int] = mapped_column(Integer, default=0)
    tracks_json: Mapped[str] = mapped_column(Text, default="[]")

    # External IDs
    musicbrainz_release_group_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True, index=True)
    musicbrainz_release_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    discogs_master_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True, index=True)
    discogs_release_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)

    # Acquisition state
    monitored: Mapped[bool] = mapped_column(Boolean, default=True)
    status: Mapped[str] = mapped_column(
        String(32),
        default="wanted",
        index=True,
    )  # wanted | searching | downloading | imported | curated | unmonitored
    quality_obtained: Mapped[str] = mapped_column(String(64), default="")
    local_path: Mapped[str] = mapped_column(String(1024), default="")

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)

    series: Mapped["Series"] = relationship(back_populates="releases")
    downloads: Mapped[list["DownloadItem"]] = relationship(back_populates="release", cascade="all, delete-orphan")


class Indexer(Base):
    """Configured Torznab, Newznab, Prowlarr-synced, or slskd search source."""

    __tablename__ = "indexers"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    protocol: Mapped[str] = mapped_column(String(32), nullable=False)  # torznab | newznab | slskd
    base_url: Mapped[str] = mapped_column(String(1024), nullable=False)
    api_key: Mapped[str] = mapped_column(String(512), default="")
    categories: Mapped[str] = mapped_column(String(128), default="3000,3010,3040")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    priority: Mapped[int] = mapped_column(Integer, default=25)
    prowlarr_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class DownloadClient(Base):
    """Configured qBittorrent, Transmission, SABnzbd, NZBGet, or slskd client."""

    __tablename__ = "download_clients"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    client_type: Mapped[str] = mapped_column(
        String(32), nullable=False
    )  # qbittorrent | transmission | sabnzbd | nzbget | slskd
    protocol: Mapped[str] = mapped_column(String(32), nullable=False)  # torrent | usenet | soulseek
    base_url: Mapped[str] = mapped_column(String(1024), nullable=False)
    username: Mapped[str] = mapped_column(String(255), default="")
    password: Mapped[str] = mapped_column(String(512), default="")
    api_key: Mapped[str] = mapped_column(String(512), default="")
    category: Mapped[str] = mapped_column(String(120), default="compilarr")
    remote_path: Mapped[str] = mapped_column(String(1024), default="")
    local_path: Mapped[str] = mapped_column(String(1024), default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    priority: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class DownloadItem(Base):
    """Tracked download queued in an external client (for either a Release or a Loose Track)."""

    __tablename__ = "download_items"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    release_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("releases.id", ondelete="CASCADE"), nullable=True, index=True
    )
    download_client_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("download_clients.id", ondelete="SET NULL"), nullable=True
    )
    external_id: Mapped[str] = mapped_column(String(255), default="", index=True)
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    protocol: Mapped[str] = mapped_column(String(32), default="torrent")
    indexer_name: Mapped[str] = mapped_column(String(120), default="")
    quality: Mapped[str] = mapped_column(String(64), default="")
    size_bytes: Mapped[int] = mapped_column(Integer, default=0)
    progress: Mapped[float] = mapped_column(Float, default=0.0)
    status: Mapped[str] = mapped_column(
        String(32), default="queued"
    )  # queued | downloading | completed | importing | imported | failed
    download_path: Mapped[str] = mapped_column(String(1024), default="")
    error_message: Mapped[str] = mapped_column(Text, default="")
    metadata_json: Mapped[str] = mapped_column(Text, default="{}")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)

    release: Mapped[Optional["Release"]] = relationship(back_populates="downloads")


class HistoryEvent(Base):
    """Audit log of grabs, imports, curations, searches, and errors."""

    __tablename__ = "history_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False, index=True)  # grabbed | imported | curated | failed | refreshed
    series_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True, index=True)
    release_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True, index=True)
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    details: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, index=True)


class AppSetting(Base):
    """Key-value configuration store editable from the Web UI."""

    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    value: Mapped[str] = mapped_column(Text, default="")


class AudioAnalysisCache(Base):
    """Cached waveform peaks, measured BPM, Camelot Key, and lossless transcode check per audio file."""

    __tablename__ = "audio_analysis_cache"

    file_path: Mapped[str] = mapped_column(String(1024), primary_key=True)
    file_size: Mapped[int] = mapped_column(Integer, default=0)
    file_mtime: Mapped[float] = mapped_column(Float, default=0.0)
    duration_sec: Mapped[float] = mapped_column(Float, default=0.0)
    bpm: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    bpm_source: Mapped[str] = mapped_column(String(32), default="measured")  # measured | tag
    musical_key: Mapped[str] = mapped_column(String(32), default="")
    camelot_key: Mapped[str] = mapped_column(String(16), default="")
    is_transcode: Mapped[Optional[bool]] = mapped_column(Boolean, nullable=True)
    cutoff_khz: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    loudness_lufs: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    replaygain_db: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    true_peak_db: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    energy_score: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)  # 1..10 (Mixed In Key style)
    beat_offset_sec: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    mix_in_sec: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    mix_out_sec: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    segments_json: Mapped[str] = mapped_column(Text, default="[]")
    downbeats_json: Mapped[str] = mapped_column(Text, default="[]")
    cue_source: Mapped[str] = mapped_column(String(32), default="heuristic")  # manual | dj_tag | ai_allin1 | heuristic
    ai_analyzed: Mapped[bool] = mapped_column(Boolean, default=False)
    audio_fingerprint: Mapped[str] = mapped_column(Text, default="")
    peaks_json: Mapped[str] = mapped_column(Text, default="[]")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class LooseTrackCache(Base):
    """Incremental metadata cache for Loose Tracks so 2,500+ tracks load in <100 ms."""

    __tablename__ = "loose_tracks_cache"

    file_path: Mapped[str] = mapped_column(String(1024), primary_key=True)
    file_name: Mapped[str] = mapped_column(String(512), default="")
    file_size: Mapped[int] = mapped_column(Integer, default=0)
    file_mtime: Mapped[float] = mapped_column(Float, default=0.0)
    artist: Mapped[str] = mapped_column(String(512), default="Unknown Artist")
    title: Mapped[str] = mapped_column(String(512), default="")
    album: Mapped[str] = mapped_column(String(512), default="")
    format: Mapped[str] = mapped_column(String(64), default="")
    quality_rank: Mapped[int] = mapped_column(Integer, default=20)
    bitrate_kbps: Mapped[int] = mapped_column(Integer, default=0)
    sample_rate: Mapped[int] = mapped_column(Integer, default=0)
    bit_depth: Mapped[int] = mapped_column(Integer, default=0)
    duration_sec: Mapped[float] = mapped_column(Float, default=0.0)
    full_key: Mapped[str] = mapped_column(String(512), default="")
    base_key: Mapped[str] = mapped_column(String(512), default="")


class DjTransitionEdge(Base):
    """Weighted directed DJ transition graph learned from local Mix-Series, .cue sheets, and pasted tracklists."""

    __tablename__ = "dj_transition_edges"
    __table_args__ = (
        UniqueConstraint("from_key", "to_key", "source_kind", name="uq_dj_transition_edge"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    from_key: Mapped[str] = mapped_column(String(512), index=True)
    to_key: Mapped[str] = mapped_column(String(512), index=True)
    from_display: Mapped[str] = mapped_column(String(512), default="")
    to_display: Mapped[str] = mapped_column(String(512), default="")
    source_kind: Mapped[str] = mapped_column(String(32), default="library", index=True)  # library | pasted
    weight: Mapped[float] = mapped_column(Float, default=1.0)
    direct_count: Mapped[int] = mapped_column(Integer, default=0)   # exact A -> B back-to-back DJ transitions
    cooccur_count: Mapped[int] = mapped_column(Integer, default=0)  # same mix-CD / nearby set affinity
    sources_json: Mapped[str] = mapped_column(Text, default="[]")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class DjSetSubscription(Base):
    """Followed SoundCloud / Mixcloud / YouTube DJ or weekly radio show feed."""

    __tablename__ = "dj_set_subscriptions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    source_url: Mapped[str] = mapped_column(String(1024), unique=True, nullable=False)
    platform: Mapped[str] = mapped_column(String(32), default="other")  # soundcloud | mixcloud | youtube | other
    auto_download: Mapped[bool] = mapped_column(Boolean, default=True)
    audio_format: Mapped[str] = mapped_column(String(16), default="mp3")  # mp3 | m4a | flac | opus
    max_episodes: Mapped[int] = mapped_column(Integer, default=3)
    last_checked_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    last_error: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class DjSetItem(Base):
    """Individual downloaded or queued DJ set / radio show episode with optional auto-generated .cue chapters."""

    __tablename__ = "dj_set_items"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    subscription_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("dj_set_subscriptions.id", ondelete="SET NULL"), nullable=True, index=True
    )
    source_url: Mapped[str] = mapped_column(String(1024), unique=True, nullable=False)
    platform: Mapped[str] = mapped_column(String(32), default="other")
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    uploader: Mapped[str] = mapped_column(String(255), default="")
    duration_sec: Mapped[float] = mapped_column(Float, default=0.0)
    upload_date: Mapped[str] = mapped_column(String(32), default="")
    cover_url: Mapped[str] = mapped_column(String(1024), default="")
    local_audio_path: Mapped[str] = mapped_column(String(1024), default="")
    local_cue_path: Mapped[str] = mapped_column(String(1024), default="")
    local_cover_path: Mapped[str] = mapped_column(String(1024), default="")
    audio_format: Mapped[str] = mapped_column(String(16), default="mp3")
    description_text: Mapped[str] = mapped_column(Text, default="")
    tracklist_json: Mapped[str] = mapped_column(Text, default="[]")
    track_count: Mapped[int] = mapped_column(Integer, default=0)
    status: Mapped[str] = mapped_column(
        String(32), default="queued", index=True
    )  # queued | downloading | downloaded | failed
    progress: Mapped[float] = mapped_column(Float, default=0.0)
    error_message: Mapped[str] = mapped_column(Text, default="")
    trained_brain: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, index=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)
