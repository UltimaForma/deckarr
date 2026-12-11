"""Unit tests for Compilarr v1.1: Mixed/Unmixed parser, Artist Albums, 5-folder paths, and per-disc DJs."""

import json

from app.models import QualityProfile, Release, Series
from app.services.importer import build_destination_path, resolve_album_artist
from app.services.parser import build_search_queries, detect_quality, score_candidate
from app.utils import parse_volume_number


def _make_series(title: str = "In Search of Sunrise", entry_kind: str = "series") -> Series:
    return Series(
        title=title,
        sort_title=title.lower(),
        slug="test-slug",
        entry_kind=entry_kind,
        root_folder="/allmusic/Trance",
        folder_template="{Series}/{Volume} - {Title} ({Year})" if entry_kind != "artist" else "{Artist}/{Year} - {Title}",
        plex_album_artist_mode="mixer_per_disc",
    )


def _make_profile() -> QualityProfile:
    return QualityProfile(
        name="Lossless + MP3 320",
        cutoff="FLAC",
        allowed_qualities=json.dumps(["FLAC 24bit", "FLAC", "MP3 320"]),
        preferred_words=json.dumps(["WEB", "CD", "FLAC"]),
        rejected_words=json.dumps(["Vinyl Rip", "128kbps"]),
        min_score=40,
    )


def test_parse_volume_numbers():
    assert parse_volume_number(title="In Search of Sunrise 7: Asia", series_title="In Search of Sunrise") == ("07", 7.0)
    assert parse_volume_number(explicit_number="044", title="Global Underground 044: Antwerp", series_title="Global Underground") == ("44", 44.0)
    assert parse_volume_number(title="A State of Trance 2024", series_title="A State of Trance") == ("2024", 2024.0)
    assert parse_volume_number(title="Tunnel Trance Force Vol. 65", series_title="Tunnel Trance Force") == ("65", 65.0)
    assert parse_volume_number(title="Anjunabeats Volume IV", series_title="Anjunabeats") == ("04", 4.0)


def test_detect_quality():
    assert detect_quality("VA - A State of Trance 2024 (24bit-48kHz WEB FLAC)") == "FLAC 24bit"
    assert detect_quality("Tiesto - In Search of Sunrise 7 Asia (2008) [2CD FLAC]") == "FLAC"
    assert detect_quality("VA-Tunnel_Trance_Force_Vol_65-2CD-2013-320kbps") == "MP3 320"


def test_mixed_vs_unmixed_edition_scoring():
    series = _make_series("A State of Trance", entry_kind="series")
    profile = _make_profile()

    rel_mixed = Release(series_id=1, volume_number="2024", volume_sort_order=2024.0, edition="mixed", title="A State of Trance 2024", mixer="Armin van Buuren", year=2024)
    rel_unmixed = Release(series_id=1, volume_number="2024", volume_sort_order=2024.0, edition="unmixed", title="A State of Trance 2024", mixer="Armin van Buuren", year=2024)

    # Unmixed release should be ACCEPTED for unmixed slot, REJECTED for mixed slot
    unmixed_title = "VA - A State of Trance 2024 (Unmixed) [WEB FLAC]"
    assert not score_candidate(unmixed_title, series, rel_unmixed, profile, size_bytes=900 * 1024 * 1024, seeders=5).rejected
    assert score_candidate(unmixed_title, series, rel_mixed, profile, size_bytes=900 * 1024 * 1024, seeders=5).rejected

    # Continuous mix should be ACCEPTED for mixed slot, REJECTED for unmixed slot
    mixed_title = "Armin van Buuren - A State of Trance 2024 (2024) [2CD Continuous Mix FLAC]"
    assert not score_candidate(mixed_title, series, rel_mixed, profile, size_bytes=800 * 1024 * 1024, seeders=5).rejected
    assert score_candidate(mixed_title, series, rel_unmixed, profile, size_bytes=800 * 1024 * 1024, seeders=5).rejected


def test_artist_studio_album_queries_and_scoring():
    artist = _make_series("Tiësto", entry_kind="artist")
    album = Release(series_id=1, volume_number="2004", volume_sort_order=2004.0, edition="standard", title="Just Be", mixer="Tiësto", year=2004, release_type="Album")
    profile = _make_profile()

    queries = build_search_queries(artist, album)
    assert any("Tiësto Just Be" in q for q in queries)

    hit = score_candidate("Tiesto - Just Be (2004) [FLAC]", artist, album, profile, size_bytes=450 * 1024 * 1024, seeders=10)
    assert not hit.rejected
    assert hit.score >= 80


def test_five_folder_destination_paths():
    artist = _make_series("Tiësto", entry_kind="artist")
    album = Release(series_id=1, volume_number="2004", edition="standard", title="Just Be", year=2004)
    p_artist = build_destination_path(artist, album)
    assert "Artist Albums" in p_artist.parts

    mix_series = _make_series("In Search of Sunrise", entry_kind="series")
    rel_m = Release(series_id=2, volume_number="07", edition="mixed", title="In Search of Sunrise 7: Asia", year=2008)
    rel_u = Release(series_id=2, volume_number="07", edition="unmixed", title="In Search of Sunrise 7: Asia", year=2008)
    assert "Series (Mixed)" in build_destination_path(mix_series, rel_m).parts
    assert "Series (Unmixed)" in build_destination_path(mix_series, rel_u).parts

    comp = _make_series("Trancemaster", entry_kind="compilation")
    rel_c = Release(series_id=3, volume_number="5003", edition="standard", title="Trancemaster 5003", year=2006)
    assert "Compilations" in build_destination_path(comp, rel_c).parts


def test_per_disc_dj_album_artist_resolution():
    series = _make_series("In Search of Sunrise", entry_kind="series")
    rel = Release(
        series_id=1,
        volume_number="14",
        edition="mixed",
        title="In Search of Sunrise 14",
        mixer="Markus Schulz, Gabriel & Dresden, Andy Moor",
        disc_mixers_json=json.dumps({"1": "Markus Schulz", "2": "Gabriel & Dresden", "3": "Andy Moor"}),
    )
    assert resolve_album_artist(series, rel, disc_number=1) == "Markus Schulz"
    assert resolve_album_artist(series, rel, disc_number=2) == "Gabriel & Dresden"
    assert resolve_album_artist(series, rel, disc_number=3) == "Andy Moor"
