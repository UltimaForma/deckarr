"""SQLite database engine, session management, v1.1 schema auto-migration, and seeding."""

import json
import logging
from contextlib import contextmanager
from typing import Generator

from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import config

logger = logging.getLogger(__name__)


class Base(DeclarativeBase):
    pass


def _make_engine():
    config.config_dir.mkdir(parents=True, exist_ok=True)
    eng = create_engine(
        config.database_url,
        connect_args={"check_same_thread": False, "timeout": 30},
        future=True,
    )

    @event.listens_for(eng, "connect")
    def _set_sqlite_pragma(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA busy_timeout=30000")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    return eng


engine = _make_engine()
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, expire_on_commit=False)


def get_db() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


@contextmanager
def db_session() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def _migrate_v1_to_v1_1() -> None:
    """Safely upgrade existing v1.0 SQLite databases in-place without losing any user data."""
    with engine.connect() as conn:
        tables = {row[0] for row in conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}

        if "series" in tables:
            series_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(series)"))}
            if "entry_kind" not in series_cols:
                logger.info("Migrating `series` table: adding entry_kind, edition_mode, artist IDs")
                conn.execute(text("ALTER TABLE series ADD COLUMN entry_kind VARCHAR(32) DEFAULT 'series'"))
            if "edition_mode" not in series_cols:
                conn.execute(text("ALTER TABLE series ADD COLUMN edition_mode VARCHAR(32) DEFAULT 'both'"))
            if "musicbrainz_artist_id" not in series_cols:
                conn.execute(text("ALTER TABLE series ADD COLUMN musicbrainz_artist_id VARCHAR(64)"))
            if "discogs_artist_id" not in series_cols:
                conn.execute(text("ALTER TABLE series ADD COLUMN discogs_artist_id INTEGER"))
            conn.commit()

        if "releases" in tables:
            rel_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(releases)"))}
            if "edition" not in rel_cols or "disc_mixers_json" not in rel_cols:
                logger.info("Migrating `releases` table to v1.1 schema (edition + disc_mixers_json + updated unique key)")
                conn.execute(text("PRAGMA foreign_keys=OFF"))
                conn.execute(text("""
                    CREATE TABLE releases_v11 (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
                        volume_number VARCHAR(64) DEFAULT '',
                        volume_sort_order FLOAT DEFAULT 999999.0,
                        edition VARCHAR(32) DEFAULT 'standard',
                        title VARCHAR(512) NOT NULL,
                        mixer VARCHAR(255) DEFAULT 'Various Artists',
                        disc_mixers_json TEXT DEFAULT '{}',
                        release_date VARCHAR(32) DEFAULT '',
                        year INTEGER,
                        release_type VARCHAR(64) DEFAULT 'Compilation',
                        label VARCHAR(255) DEFAULT '',
                        catalog_number VARCHAR(128) DEFAULT '',
                        cover_url VARCHAR(1024) DEFAULT '',
                        disc_count INTEGER DEFAULT 1,
                        track_count INTEGER DEFAULT 0,
                        tracks_json TEXT DEFAULT '[]',
                        musicbrainz_release_group_id VARCHAR(64),
                        musicbrainz_release_id VARCHAR(64),
                        discogs_master_id INTEGER,
                        discogs_release_id INTEGER,
                        monitored BOOLEAN DEFAULT 1,
                        status VARCHAR(32) DEFAULT 'wanted',
                        quality_obtained VARCHAR(64) DEFAULT '',
                        local_path VARCHAR(1024) DEFAULT '',
                        created_at DATETIME,
                        updated_at DATETIME,
                        CONSTRAINT uq_series_release_title_vol_ed UNIQUE (series_id, title, volume_number, edition)
                    )
                """))
                conn.execute(text("""
                    INSERT INTO releases_v11 (
                        id, series_id, volume_number, volume_sort_order, edition,
                        title, mixer, disc_mixers_json, release_date, year,
                        release_type, label, catalog_number, cover_url,
                        disc_count, track_count, tracks_json,
                        musicbrainz_release_group_id, musicbrainz_release_id,
                        discogs_master_id, discogs_release_id,
                        monitored, status, quality_obtained, local_path,
                        created_at, updated_at
                    )
                    SELECT
                        id, series_id, volume_number, volume_sort_order, 'standard',
                        title, mixer, '{}', release_date, year,
                        release_type, label, catalog_number, cover_url,
                        disc_count, track_count, tracks_json,
                        musicbrainz_release_group_id, musicbrainz_release_id,
                        discogs_master_id, discogs_release_id,
                        monitored, status, quality_obtained, local_path,
                        created_at, updated_at
                    FROM releases
                """))
                conn.execute(text("DROP TABLE releases"))
                conn.execute(text("ALTER TABLE releases_v11 RENAME TO releases"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_releases_series_id ON releases(series_id)"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_releases_volume_sort_order ON releases(volume_sort_order)"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_releases_edition ON releases(edition)"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_releases_year ON releases(year)"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_releases_status ON releases(status)"))
                conn.execute(text("PRAGMA foreign_keys=ON"))
                conn.commit()
            else:
                if "present_track_count" not in rel_cols:
                    conn.execute(text("ALTER TABLE releases ADD COLUMN present_track_count INTEGER DEFAULT 0"))
                if "missing_track_count" not in rel_cols:
                    conn.execute(text("ALTER TABLE releases ADD COLUMN missing_track_count INTEGER DEFAULT 0"))
                conn.commit()

        if "audio_analysis_cache" in tables:
            aa_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(audio_analysis_cache)"))}
            if "musical_key" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN musical_key VARCHAR(32) DEFAULT ''"))
            if "camelot_key" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN camelot_key VARCHAR(16) DEFAULT ''"))
            if "is_transcode" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN is_transcode BOOLEAN"))
            if "cutoff_khz" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN cutoff_khz FLOAT"))
            if "audio_fingerprint" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN audio_fingerprint TEXT DEFAULT ''"))
            if "loudness_lufs" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN loudness_lufs FLOAT"))
            if "replaygain_db" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN replaygain_db FLOAT"))
            if "true_peak_db" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN true_peak_db FLOAT"))
            if "energy_score" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN energy_score INTEGER"))
            if "beat_offset_sec" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN beat_offset_sec FLOAT"))
            if "mix_in_sec" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN mix_in_sec FLOAT"))
            if "mix_out_sec" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN mix_out_sec FLOAT"))
            if "segments_json" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN segments_json TEXT DEFAULT '[]'"))
            if "downbeats_json" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN downbeats_json TEXT DEFAULT '[]'"))
            if "cue_source" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN cue_source VARCHAR(32) DEFAULT 'heuristic'"))
            if "ai_analyzed" not in aa_cols:
                conn.execute(text("ALTER TABLE audio_analysis_cache ADD COLUMN ai_analyzed BOOLEAN DEFAULT 0"))
            conn.commit()

        if "download_items" in tables:
            dl_info = conn.execute(text("PRAGMA table_info(download_items)")).fetchall()
            rel_col = next((row for row in dl_info if row[1] == "release_id"), None)
            if rel_col is not None and int(rel_col[3] or 0) == 1:
                logger.info("Migrating `download_items` table: making release_id nullable for Loose Track downloads")
                conn.execute(text("PRAGMA foreign_keys=OFF"))
                conn.execute(text("""
                    CREATE TABLE download_items_v211 (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        release_id INTEGER REFERENCES releases(id) ON DELETE CASCADE,
                        download_client_id INTEGER REFERENCES download_clients(id) ON DELETE SET NULL,
                        external_id VARCHAR(255) DEFAULT '',
                        title VARCHAR(512) NOT NULL,
                        protocol VARCHAR(32) DEFAULT 'torrent',
                        indexer_name VARCHAR(120) DEFAULT '',
                        quality VARCHAR(64) DEFAULT '',
                        size_bytes INTEGER DEFAULT 0,
                        progress FLOAT DEFAULT 0.0,
                        status VARCHAR(32) DEFAULT 'queued',
                        download_path VARCHAR(1024) DEFAULT '',
                        error_message TEXT DEFAULT '',
                        metadata_json TEXT DEFAULT '{}',
                        created_at DATETIME,
                        updated_at DATETIME
                    )
                """))
                conn.execute(text("""
                    INSERT INTO download_items_v211 (
                        id, release_id, download_client_id, external_id, title,
                        protocol, indexer_name, quality, size_bytes, progress,
                        status, download_path, error_message, metadata_json,
                        created_at, updated_at
                    )
                    SELECT
                        id, release_id, download_client_id, external_id, title,
                        protocol, indexer_name, quality, size_bytes, progress,
                        status, download_path, error_message, metadata_json,
                        created_at, updated_at
                    FROM download_items
                """))
                conn.execute(text("DROP TABLE download_items"))
                conn.execute(text("ALTER TABLE download_items_v211 RENAME TO download_items"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_download_items_release_id ON download_items(release_id)"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_download_items_external_id ON download_items(external_id)"))
                conn.execute(text("PRAGMA foreign_keys=ON"))
                conn.commit()


def init_db() -> None:
    """Create/migrate tables and seed default quality profiles & app settings."""
    from app.models import AppSetting, AudioAnalysisCache, LooseTrackCache, QualityProfile  # noqa: F401

    _migrate_v1_to_v1_1()
    Base.metadata.create_all(bind=engine)

    with db_session() as db:
        if db.query(QualityProfile).count() == 0:
            defaults = [
                QualityProfile(
                    name="Lossless (FLAC)",
                    cutoff="FLAC",
                    allowed_qualities=json.dumps(["FLAC 24bit", "FLAC", "ALAC", "WAV"]),
                    preferred_words=json.dumps(["WEB", "CD", "24bit", "FLAC"]),
                    rejected_words=json.dumps(["Vinyl Rip", "Transcode", "Promo", "128kbps"]),
                    min_score=45,
                ),
                QualityProfile(
                    name="Lossless + MP3 320",
                    cutoff="FLAC",
                    allowed_qualities=json.dumps(["FLAC 24bit", "FLAC", "ALAC", "WAV", "MP3 320", "MP3 V0"]),
                    preferred_words=json.dumps(["FLAC", "WEB", "CD", "320"]),
                    rejected_words=json.dumps(["Transcode", "128kbps", "96kbps"]),
                    min_score=40,
                ),
                QualityProfile(
                    name="MP3 320 / V0",
                    cutoff="MP3 320",
                    allowed_qualities=json.dumps(["MP3 320", "MP3 V0", "AAC 256", "OGG 320"]),
                    preferred_words=json.dumps(["320", "V0", "WEB", "CD"]),
                    rejected_words=json.dumps(["128kbps", "96kbps"]),
                    min_score=40,
                ),
                QualityProfile(
                    name="Any Audio",
                    cutoff="FLAC",
                    allowed_qualities=json.dumps([
                        "FLAC 24bit", "FLAC", "ALAC", "WAV",
                        "MP3 320", "MP3 V0", "MP3 V2", "AAC 256", "OGG 320", "MP3",
                    ]),
                    preferred_words=json.dumps(["FLAC", "320"]),
                    rejected_words=json.dumps([]),
                    min_score=30,
                ),
            ]
            db.add_all(defaults)
        else:
            # Remove v1.0 Unmixed bias from the default Lossless (FLAC) profile if untouched
            flac_prof = db.query(QualityProfile).filter(QualityProfile.name == "Lossless (FLAC)").first()
            if flac_prof:
                words = json.loads(flac_prof.preferred_words or "[]")
                if words == ["WEB", "CD", "24bit", "FLAC", "Unmixed"]:
                    flac_prof.preferred_words = json.dumps(["WEB", "CD", "24bit", "FLAC"])

        default_settings = {
            "discogs_token": config.discogs_token,
            "acoustid_api_key": "",
            "root_folder": str(config.music_dir),
            "downloads_folder": str(config.downloads_dir),
            "folder_artist_albums": "Artist Albums",
            "folder_series_mixed": "Series (Mixed)",
            "folder_series_unmixed": "Series (Unmixed)",
            "folder_compilations": "Compilations",
            "folder_loose_tracks": "Loose Tracks",
            "folder_dj_sets": "DJ Sets",
            "folder_template": "{Series}/{Volume} - {Title} ({Year})",
            "artist_folder_template": "{Artist}/{Year} - {Title}",
            "track_template": "{DiscTrack} - {Artist} - {TrackTitle}",
            "plex_album_artist_mode": "mixer_per_disc",
            "append_edition_to_album_tag": "true",
            "default_series_edition_mode": "both",
            "import_mode": "move",
            "write_tags": "true",
            "auto_refresh_hours": "24",
            "auto_search_minutes": "60",
            "download_poll_seconds": "60",
            "prowlarr_url": "",
            "prowlarr_api_key": "",
            "plex_url": "http://plex:32400",
            "plex_token": "",
            "plex_library_section_id": "",
            "plex_auto_sync": "false",
        }
        existing_keys = {row.key for row in db.query(AppSetting).all()}
        for key, value in default_settings.items():
            if key not in existing_keys:
                db.add(AppSetting(key=key, value=value))
