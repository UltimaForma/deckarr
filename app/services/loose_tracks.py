"""Loose Tracks curation (keep favorite tracks from compilations) & smart Duplicate Inspector."""

import logging
import re
import shutil
from collections import defaultdict
from pathlib import Path
from typing import Any

from mutagen import File as MutagenFile
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.models import AudioAnalysisCache, HistoryEvent, LooseTrackCache, Release
from app.services.audio_analyzer import analyze_audio_file, get_cached_analysis_summary
from app.services.fingerprint import (
    decode_fingerprint,
    find_acoustic_duplicate_pairs,
    fingerprint_audio_file,
    is_fpcalc_available,
)
from app.services.importer import AUDIO_EXTENSIONS, _collect_audio_files
from app.services.parser import QUALITY_RANK
from app.services.plex import trigger_plex_refresh_sync_best_effort
from app.utils import get_setting, normalize_text, sanitize_filename

logger = logging.getLogger(__name__)

# Strip common mix/version suffixes (kept for legacy base_key compatibility)
_MIX_SUFFIX_RE = re.compile(
    r"\s*[\(\[](?:[^)\]]*(?:mix|edit|version|remix|dub|rework|remaster|bootleg|club|radio|extended|original|intro|outro|acoustic|live|vocal|instrumental|feat\.|ft\.)[^)\]]*)[\)\]]",
    re.IGNORECASE,
)
_LEADING_TRACKNUM_RE = re.compile(r"^(?:\d{1,2}[\-\.])?\d{1,2}\s*[\.\-_]\s+")

# Trance / Electronic Loose Tracks naming cleanup regexes
_DASH_MIX_SUFFIX_RE = re.compile(
    r"\s+-\s+([^()]+?\b(?:mix|remix|edit|re-edit|version|dub|rework|bootleg|acoustic|instrumental|vip|mashup|intro|outro|club|radio|extended|original))\s*$",
    re.IGNORECASE,
)
_ORIGINAL_OR_ALBUM_MIX_RE = re.compile(
    r"\s*\(\s*(?:(?:original|extended)(?:\s+(?:mix|version|extended(?:\s+mix)?))?|album\s+(?:version|mix))\s*\)",
    re.IGNORECASE,
)
_SCENE_JUNK_PAREN_RE = re.compile(
    r"\s*\(\s*(?:web|flac|mp3|wav|alac|lossless|320\s*k?bps|256\s*k?bps|192\s*k?bps|v0|promo|vinyl|cd|cdm|cdr|cds|rip|web\s+rip|bootleg\s+web)\s*\)",
    re.IGNORECASE,
)
_ARTIST_FEAT_PAREN_RE = re.compile(
    r"\s*\(\s*(?:feat\.?|ft\.?|featuring)\s+([^)]+?)\s*\)",
    re.IGNORECASE,
)
_ARTIST_FEAT_INLINE_RE = re.compile(
    r"\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$",
    re.IGNORECASE,
)
_TITLE_FEAT_PAREN_RE = re.compile(
    r"\(\s*(?:feat\.?|ft\.?|featuring)\s+([^)]+?)\s*\)",
    re.IGNORECASE,
)
_TITLE_FEAT_INLINE_RE = re.compile(
    r"\s+(?:feat\.?|ft\.?|featuring)\s+([^(]+?)(?=\s*\(|$)",
    re.IGNORECASE,
)
_MIX_KEYWORDS_CASE: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bre-edit\b", re.IGNORECASE), "Re-Edit"),
    (re.compile(r"\bvip\b", re.IGNORECASE), "VIP"),
    (re.compile(r"\bremix\b", re.IGNORECASE), "Remix"),
    (re.compile(r"\bextended\b", re.IGNORECASE), "Extended"),
    (re.compile(r"\bclub\b", re.IGNORECASE), "Club"),
    (re.compile(r"\bradio\b", re.IGNORECASE), "Radio"),
    (re.compile(r"\bedit\b", re.IGNORECASE), "Edit"),
    (re.compile(r"\bdub\b", re.IGNORECASE), "Dub"),
    (re.compile(r"\brework\b", re.IGNORECASE), "Rework"),
    (re.compile(r"\bbootleg\b", re.IGNORECASE), "Bootleg"),
    (re.compile(r"\bvocal\b", re.IGNORECASE), "Vocal"),
    (re.compile(r"\binstrumental\b", re.IGNORECASE), "Instrumental"),
    (re.compile(r"\bacoustic\b", re.IGNORECASE), "Acoustic"),
    (re.compile(r"\bintro\b", re.IGNORECASE), "Intro"),
    (re.compile(r"\boutro\b", re.IGNORECASE), "Outro"),
    (re.compile(r"\bversion\b", re.IGNORECASE), "Version"),
    (re.compile(r"\bmashup\b", re.IGNORECASE), "Mashup"),
    (re.compile(r"\bmix\b", re.IGNORECASE), "Mix"),
]


def _normalize_common_text(val: str) -> str:
    s = (val or "").strip()
    if not s:
        return ""
    # Replace underscores with spaces, normalize curly dashes, convert [brackets] -> (parentheses)
    s = s.replace("_", " ").replace("–", "-").replace("—", "-")
    s = s.replace("[", "(").replace("]", ")")
    # Standardize vs. and Presents
    s = re.sub(r"\bvs\.?(?=\s|$)", "vs.", s, flags=re.IGNORECASE)
    s = re.sub(r"\bpres(?:ents)?\.?(?=\s)", "Presents", s, flags=re.IGNORECASE)
    s = re.sub(r"\s{2,}", " ", s).strip()
    return s


def _capitalize_mix_parentheses(title: str) -> str:
    def _repl(match: re.Match[str]) -> str:
        inner = match.group(1).strip()
        if not inner:
            return ""
        # Don't alter (Featuring ...)
        if inner.lower().startswith("featuring "):
            return f"({inner})"
        for pat, replacement in _MIX_KEYWORDS_CASE:
            inner = pat.sub(replacement, inner)
        return f"({inner})"

    return re.sub(r"\(([^)]*)\)", _repl, title)


def normalize_loose_track_naming(artist: str, title: str) -> tuple[str, str]:
    """
    Clean and standardize Artist & Title for Trance / Electronic Loose Tracks:
    1. Convert square brackets [...] -> round parentheses (...), underscores -> spaces
    2. Standardize `vs.` and `Presents`
    3. Strip scene/download junk like (WEB), (FLAC), (320kbps), (Promo), (Vinyl)
    4. Strip (Original Mix) / (Original) / (Album Version)
    5. Option 1A: Normalize feat./ft./featuring -> `(Featuring ...)` inside Title (keeping Artist clean for Plex!)
    6. Keep & cleanly capitalize (Extended Mix), (Club Mix), (Radio Edit), (Dub Mix), and all Remixes
    """
    a = _normalize_common_text(artist)
    t = _normalize_common_text(title)
    t = _LEADING_TRACKNUM_RE.sub("", t).strip()

    # Remove scene/download junk from both artist and title
    a = _SCENE_JUNK_PAREN_RE.sub("", a).strip()
    t = _SCENE_JUNK_PAREN_RE.sub("", t).strip()

    # Extract any Featuring from Artist so Artist stays clean (Option 1A)
    extracted_feats: list[str] = []
    m_ap = _ARTIST_FEAT_PAREN_RE.search(a)
    if m_ap:
        extracted_feats.append(m_ap.group(1).strip())
        a = _ARTIST_FEAT_PAREN_RE.sub("", a).strip()
    m_ai = _ARTIST_FEAT_INLINE_RE.search(a)
    if m_ai:
        extracted_feats.append(m_ai.group(1).strip())
        a = _ARTIST_FEAT_INLINE_RE.sub("", a).strip()

    # Normalize existing feat./ft./featuring inside Title -> (Featuring ...)
    t = _TITLE_FEAT_PAREN_RE.sub(lambda m: f"(Featuring {m.group(1).strip()})", t)
    t = _TITLE_FEAT_INLINE_RE.sub(lambda m: f" (Featuring {m.group(1).strip()})", t)

    # Convert trailing dash-style mix suffixes (e.g. "- Extended Mix", "- Original Mix", "- Ferry Corsten Remix")
    # into round parentheses so they get normalized (and Original Mix / Album Version gets stripped below!)
    for _ in range(2):
        m_dash = _DASH_MIX_SUFFIX_RE.search(t)
        if not m_dash:
            break
        t = f"{t[:m_dash.start()].strip()} ({m_dash.group(1).strip()})"

    # Strip (Original Mix) / (Original) / (Album Version)
    t = _ORIGINAL_OR_ALBUM_MIX_RE.sub("", t).strip()

    # Insert extracted Artist Featuring into Title right before mix/remix parentheses (if not already present)
    if extracted_feats:
        feat_str = " & ".join(dict.fromkeys(f for f in extracted_feats if f))
        if feat_str and f"featuring {feat_str.lower()}" not in t.lower() and "(featuring " not in t.lower():
            paren_idx = t.find("(")
            if paren_idx > 0:
                t = f"{t[:paren_idx].strip()} (Featuring {feat_str}) {t[paren_idx:].strip()}"
            else:
                t = f"{t} (Featuring {feat_str})"

    # Cleanly capitalize standard mix/remix words inside parentheses
    t = _capitalize_mix_parentheses(t)

    # Final whitespace & stray punctuation cleanup
    a = re.sub(r"\s{2,}", " ", a).strip(" -")
    t = re.sub(r"\s{2,}", " ", t).strip(" -")
    return (a or "Unknown Artist"), (t or title.strip())


def build_loose_track_filename(artist: str, title: str, suffix: str) -> str:
    clean_artist = sanitize_filename(artist)
    clean_title = sanitize_filename(title)
    base_name = f"{clean_artist} - {clean_title}" if clean_artist and clean_artist.lower() != "unknown artist" else clean_title
    return f"{base_name}{suffix.lower()}"


def get_loose_tracks_dir(db: Session) -> Path:
    root = Path(get_setting(db, "root_folder", "./music"))
    sub = get_setting(db, "folder_loose_tracks", "Loose Tracks").strip()
    if not sub:
        return root / "Loose Tracks"
    sub_path = Path(sub)
    if sub_path.is_absolute():
        return sub_path
    return root / sanitize_filename(sub)


def read_track_metadata(file_path: Path) -> dict[str, Any]:
    """Read technical audio properties (duration, bitrate, sample rate, format, tags) using mutagen."""
    stat = file_path.stat()
    size_bytes = stat.st_size
    ext = file_path.suffix.lower()

    artist = ""
    title = ""
    album = ""
    duration_sec = 0.0
    bitrate_kbps = 0
    sample_rate = 0
    bit_depth = 0
    fmt = ext.lstrip(".").upper()

    try:
        audio_raw = MutagenFile(str(file_path))
        if audio_raw is not None and getattr(audio_raw, "info", None) is not None:
            info = audio_raw.info
            duration_sec = float(getattr(info, "length", 0.0) or 0.0)
            br = getattr(info, "bitrate", 0) or 0
            bitrate_kbps = int(round(br / 1000)) if br else 0
            sample_rate = int(getattr(info, "sample_rate", 0) or 0)
            bit_depth = int(getattr(info, "bits_per_sample", 0) or 0)

        audio_easy = MutagenFile(str(file_path), easy=True)
        if audio_easy is not None:
            artist = (audio_easy.get("artist") or [""])[0].strip()
            title = (audio_easy.get("title") or [""])[0].strip()
            album = (audio_easy.get("album") or [""])[0].strip()
    except Exception as exc:
        logger.debug("Could not read audio tags for %s: %s", file_path, exc)

    # Determine canonical quality label
    if ext == ".flac":
        fmt = "FLAC 24bit" if bit_depth >= 24 else "FLAC"
    elif ext == ".mp3":
        if bitrate_kbps >= 310:
            fmt = "MP3 320"
        elif bitrate_kbps >= 225:
            fmt = "MP3 V0"
        elif bitrate_kbps >= 180:
            fmt = "MP3 V2"
        else:
            fmt = "MP3"
    elif ext == ".wav":
        fmt = "WAV"
    elif ext == ".alac":
        fmt = "ALAC"
    elif ext == ".m4a":
        fmt = "AAC 256"
    elif ext in {".ogg", ".opus"}:
        fmt = "OGG 320"

    # Fall back to filename parsing if tags are missing
    stem_clean = _LEADING_TRACKNUM_RE.sub("", file_path.stem).strip()
    # Strip trailing " (2)" copy counters before matching
    stem_clean = re.sub(r"\s*\(\d+\)\s*$", "", stem_clean).strip()
    if not artist and not title:
        if " - " in stem_clean:
            artist, title = [p.strip() for p in stem_clean.split(" - ", 1)]
        else:
            title = stem_clean
    elif not title:
        title = stem_clean

    full_key = normalize_text(f"{artist} {title}")
    base_title = _MIX_SUFFIX_RE.sub("", title).strip()
    base_key = normalize_text(f"{artist} {base_title}") or full_key

    return {
        "file_path": str(file_path),
        "file_name": file_path.name,
        "artist": artist or "Unknown Artist",
        "title": title or file_path.stem,
        "album": album,
        "format": fmt,
        "quality_rank": QUALITY_RANK.get(fmt, 20),
        "bitrate_kbps": bitrate_kbps,
        "sample_rate": sample_rate,
        "bit_depth": bit_depth,
        "duration_sec": round(duration_sec, 1),
        "size_bytes": size_bytes,
        "full_key": full_key,
        "base_key": base_key,
    }


def _load_or_update_loose_tracks_cached(db: Session, loose_dir: Path, force_rescan: bool = False) -> list[dict[str, Any]]:
    """
    Incrementally scan `loose_dir` using SQLite `LooseTrackCache`:
    - Unchanged files (same size + mtime) are returned straight from SQLite with ZERO mutagen reads.
    - Only new or modified files are parsed with mutagen.
    - Deleted files are pruned automatically from the cache.
    """
    existing_rows = {row.file_path: row for row in db.query(LooseTrackCache).all()}
    audio_files = _collect_audio_files(loose_dir)

    seen_paths: set[str] = set()
    tracks: list[dict[str, Any]] = []
    dirty = False

    for p in audio_files:
        key = str(p)
        seen_paths.add(key)
        try:
            st = p.stat()
        except OSError:
            continue

        cached = existing_rows.get(key)
        if (
            not force_rescan
            and cached is not None
            and cached.file_size == st.st_size
            and abs(cached.file_mtime - st.st_mtime) < 1.0
        ):
            tracks.append({
                "file_path": cached.file_path,
                "file_name": cached.file_name,
                "artist": cached.artist,
                "title": cached.title,
                "album": cached.album,
                "format": cached.format,
                "quality_rank": cached.quality_rank,
                "bitrate_kbps": cached.bitrate_kbps,
                "sample_rate": cached.sample_rate,
                "bit_depth": cached.bit_depth,
                "duration_sec": cached.duration_sec,
                "size_bytes": cached.file_size,
                "full_key": cached.full_key,
                "base_key": cached.base_key,
            })
            continue

        meta = read_track_metadata(p)
        tracks.append(meta)
        if cached is None:
            cached = LooseTrackCache(file_path=key)
            db.add(cached)
        cached.file_name = meta["file_name"]
        cached.file_size = st.st_size
        cached.file_mtime = st.st_mtime
        cached.artist = meta["artist"]
        cached.title = meta["title"]
        cached.album = meta["album"]
        cached.format = meta["format"]
        cached.quality_rank = meta["quality_rank"]
        cached.bitrate_kbps = meta["bitrate_kbps"]
        cached.sample_rate = meta["sample_rate"]
        cached.bit_depth = meta["bit_depth"]
        cached.duration_sec = meta["duration_sec"]
        cached.full_key = meta["full_key"]
        cached.base_key = meta["base_key"]
        dirty = True

    # Prune stale cache entries for files that no longer exist in loose_dir
    for old_path, old_row in existing_rows.items():
        if old_path not in seen_paths:
            db.delete(old_row)
            dirty = True

    if dirty:
        db.commit()

    return tracks


_CONFLICT_STOPWORDS = {
    "the", "of", "and", "in", "a", "an", "to", "for", "on", "at", "by", "with",
    "mix", "remix", "extended", "original", "edit", "radio", "club", "dub",
    "version", "vocal", "instrumental", "acoustic", "feat", "featuring", "ft",
    "vs", "presents", "pres", "rework", "bootleg", "remaster", "remastered",
}


def _meaningful_name_tokens(artist: str, title: str) -> set[str]:
    norm = normalize_text(f"{artist} {title}")
    return {t for t in norm.split() if len(t) >= 2 and t not in _CONFLICT_STOPWORDS}


def _names_share_identity(tr_a: dict[str, Any], tr_b: dict[str, Any]) -> bool:
    """Return True if two tracks share at least one meaningful artist/title word (or 4+ char root like white/whiteroom)."""
    toks_a = _meaningful_name_tokens(tr_a.get("artist", ""), tr_a.get("title", ""))
    toks_b = _meaningful_name_tokens(tr_b.get("artist", ""), tr_b.get("title", ""))
    if not toks_a or not toks_b:
        return True
    if toks_a & toks_b:
        return True
    for ta in toks_a:
        if len(ta) < 4:
            continue
        for tb in toks_b:
            if len(tb) >= 4 and (ta in tb or tb in ta):
                return True
    return False


# In-memory cache of Chromaprint acoustic pairs (computed once at base 85% threshold)
# so opening Loose Tracks, switching similarity %, renaming, or deleting takes < 50 ms!
_ACOUSTIC_PAIRS_BASE_THRESHOLD = 85.0
_ACOUSTIC_CACHE: dict[str, Any] = {
    "fp_paths_hash": None,
    "pairs": [],  # list[tuple[str, str, float]] -> (path_a, path_b, sim_pct)
}


def _invalidate_acoustic_cache() -> None:
    _ACOUSTIC_CACHE["fp_paths_hash"] = None
    _ACOUSTIC_CACHE["pairs"] = []


def _migrate_acoustic_cache_path(old_path: str, new_path: str) -> None:
    """Update cached acoustic pairs in-place when a track is renamed (avoids full LSH recompute!)."""
    if _ACOUSTIC_CACHE["fp_paths_hash"] is None:
        return
    updated: list[tuple[str, str, float]] = []
    for pa, pb, sim in _ACOUSTIC_CACHE["pairs"]:
        if pa == old_path:
            pa = new_path
        if pb == old_path:
            pb = new_path
        updated.append((pa, pb, sim))
    _ACOUSTIC_CACHE["pairs"] = updated
    # Update hash key lazily by invalidating only if needed -> re-sign on next read via path set
    _ACOUSTIC_CACHE["migrated_paths"] = (_ACOUSTIC_CACHE.get("migrated_paths") or set()) | {old_path, new_path}


def _prune_acoustic_cache_paths(deleted_paths: set[str]) -> None:
    """Remove deleted tracks from cached acoustic pairs in-place."""
    if _ACOUSTIC_CACHE["fp_paths_hash"] is None:
        return
    _ACOUSTIC_CACHE["pairs"] = [
        (pa, pb, sim)
        for pa, pb, sim in _ACOUSTIC_CACHE["pairs"]
        if pa not in deleted_paths and pb not in deleted_paths
    ]


def _get_or_compute_acoustic_pairs(
    db: Session,
    tracks: list[dict[str, Any]],
    force_recompute: bool = False,
) -> list[tuple[str, str, float]]:
    """
    Return all acoustic match pairs `(path_a, path_b, sim_pct)` at >= 85% similarity,
    using the in-memory cache whenever the set of fingerprinted audio files hasn't grown!
    """
    fp_tracks = [(idx, tr) for idx, tr in enumerate(tracks) if tr.get("has_fingerprint")]
    if len(fp_tracks) < 2:
        return []

    fp_path_set = {tr["file_path"] for _, tr in fp_tracks}
    fp_sig = (len(fp_tracks), hash(frozenset(fp_path_set)))

    # Fast cache hit! Even if a subset of tracks was deleted, reuse existing pairs without re-running LSH!
    if not force_recompute and _ACOUSTIC_CACHE["fp_paths_hash"] is not None:
        cached_paths: set[str] = _ACOUSTIC_CACHE.get("fp_path_set") or set()
        if fp_path_set == cached_paths or fp_path_set.issubset(cached_paths):
            return [
                (pa, pb, sim)
                for pa, pb, sim in _ACOUSTIC_CACHE["pairs"]
                if pa in fp_path_set and pb in fp_path_set
            ]

    # Cache miss (first load after startup or new fingerprints added) -> fetch ONLY audio_fingerprint column!
    fp_rows = (
        db.query(AudioAnalysisCache.file_path, AudioAnalysisCache.audio_fingerprint)
        .filter(AudioAnalysisCache.audio_fingerprint != "", AudioAnalysisCache.audio_fingerprint.is_not(None))
        .all()
    )
    blob_by_path = {fp_path: blob for fp_path, blob in fp_rows if blob}

    fp_entries: list[tuple[int, float, list[int]]] = []
    for idx, tr in fp_tracks:
        blob = blob_by_path.get(tr["file_path"])
        if not blob:
            continue
        decoded = decode_fingerprint(blob)
        if decoded:
            fp_entries.append((idx, tr["duration_sec"] or 0.0, decoded))

    idx_pairs = find_acoustic_duplicate_pairs(fp_entries, threshold=_ACOUSTIC_PAIRS_BASE_THRESHOLD)
    idx_pairs.sort(key=lambda x: x[2], reverse=True)
    path_pairs = [(tracks[a]["file_path"], tracks[b]["file_path"], sim) for a, b, sim in idx_pairs]

    _ACOUSTIC_CACHE["fp_paths_hash"] = fp_sig
    _ACOUSTIC_CACHE["fp_path_set"] = fp_path_set
    _ACOUSTIC_CACHE["pairs"] = path_pairs
    return path_pairs


def scan_loose_tracks_and_duplicates(
    db: Session,
    force_rescan: bool = False,
    min_similarity: float = 86.0,
) -> dict[str, Any]:
    """
    Scan the Loose Tracks folder (using incremental SQLite cache!) and build a
    non-destructive Duplicate Report combining name/duration matching AND
    Chromaprint acoustic audio fingerprint matching (split into Spelling Diffs vs Name Conflicts)!
    """
    loose_dir = get_loose_tracks_dir(db)
    if not loose_dir.exists() or not loose_dir.is_dir():
        return {
            "folder": str(loose_dir),
            "exists": False,
            "summary": {
                "total_tracks": 0,
                "total_size_bytes": 0,
                "duplicate_groups": 0,
                "exact_duplicates": 0,
                "quality_duplicates": 0,
                "audio_matches": 0,
                "name_conflicts": 0,
                "mix_variants": 0,
                "fingerprinted_count": 0,
                "fpcalc_available": is_fpcalc_available(),
                "reclaimable_bytes": 0,
            },
            "groups": [],
            "tracks": [],
        }

    tracks = _load_or_update_loose_tracks_cached(db, loose_dir, force_rescan=force_rescan)

    # Enrich tracks with lightweight scalar columns ONLY (skipping 12MB+ peaks_json & audio_fingerprint blobs!)
    scalar_rows = (
        db.query(
            AudioAnalysisCache.file_path,
            AudioAnalysisCache.bpm,
            AudioAnalysisCache.camelot_key,
            AudioAnalysisCache.musical_key,
            AudioAnalysisCache.is_transcode,
            AudioAnalysisCache.cutoff_khz,
            AudioAnalysisCache.loudness_lufs,
            AudioAnalysisCache.replaygain_db,
            AudioAnalysisCache.energy_score,
            AudioAnalysisCache.beat_offset_sec,
            AudioAnalysisCache.mix_in_sec,
            AudioAnalysisCache.mix_out_sec,
            AudioAnalysisCache.cue_source,
            AudioAnalysisCache.ai_analyzed,
            (AudioAnalysisCache.audio_fingerprint != "").label("has_fp"),
        )
        .all()
    )
    analysis_map = {r.file_path: r for r in scalar_rows}
    transcode_count = 0
    fingerprinted_count = 0
    path_to_idx: dict[str, int] = {}

    for idx, tr in enumerate(tracks):
        path_to_idx[tr["file_path"]] = idx
        a = analysis_map.get(tr["file_path"])
        tr["bpm"] = a.bpm if a else None
        tr["camelot_key"] = (a.camelot_key or "") if a else ""
        tr["musical_key"] = (a.musical_key or "") if a else ""
        tr["is_transcode"] = a.is_transcode if a else None
        tr["cutoff_khz"] = a.cutoff_khz if a else None
        tr["loudness_lufs"] = a.loudness_lufs if a else None
        tr["replaygain_db"] = a.replaygain_db if a else None
        tr["energy_score"] = a.energy_score if a else None
        tr["beat_offset_sec"] = a.beat_offset_sec if a else None
        tr["mix_in_sec"] = a.mix_in_sec if a else None
        tr["mix_out_sec"] = a.mix_out_sec if a else None
        tr["cue_source"] = (a.cue_source or "heuristic") if a else ""
        tr["ai_analyzed"] = bool(a and a.ai_analyzed)
        tr["audio_similarity"] = None
        has_fp = bool(a and a.has_fp)
        tr["has_fingerprint"] = has_fp
        if has_fp:
            fingerprinted_count += 1
        if tr["is_transcode"] is True:
            transcode_count += 1

    # Union-Find over track indices 0..N-1
    n_tracks = len(tracks)
    parent = list(range(n_tracks))

    def _find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def _union(a: int, b: int) -> None:
        ra, rb = _find(a), _find(b)
        if ra != rb:
            parent[rb] = ra

    # Pass 1: Strict full_key (Artist + FULL Title including remix name) + duration within 6s
    by_full_key: dict[str, list[int]] = defaultdict(list)
    for idx, tr in enumerate(tracks):
        key = tr["full_key"] or normalize_text(tr["file_name"])
        by_full_key[key].append(idx)

    for _key, idxs in by_full_key.items():
        if len(idxs) < 2:
            continue
        idxs.sort(key=lambda i: tracks[i]["duration_sec"] or 0.0)
        cluster_anchor = idxs[0]
        for cur in idxs[1:]:
            d0 = tracks[cluster_anchor]["duration_sec"] or 0.0
            d1 = tracks[cur]["duration_sec"] or 0.0
            if d0 == 0.0 or d1 == 0.0 or abs(d1 - d0) <= 6.0:
                _union(cluster_anchor, cur)
            else:
                cluster_anchor = cur

    # Pass 2: Acoustic Chromaprint Fingerprint matching (served from fast in-memory cache in < 1 ms!)
    acoustic_sim_by_idx: dict[int, float] = {}
    if fingerprinted_count >= 2:
        cached_pairs = _get_or_compute_acoustic_pairs(db, tracks, force_recompute=force_rescan)
        for path_a, path_b, sim in cached_pairs:
            if sim < min_similarity:
                continue
            idx_a = path_to_idx.get(path_a)
            idx_b = path_to_idx.get(path_b)
            if idx_a is None or idx_b is None:
                continue
            _union(idx_a, idx_b)
            if sim > acoustic_sim_by_idx.get(idx_a, 0.0):
                acoustic_sim_by_idx[idx_a] = sim
            if sim > acoustic_sim_by_idx.get(idx_b, 0.0):
                acoustic_sim_by_idx[idx_b] = sim

    # Gather connected components
    components: dict[int, list[int]] = defaultdict(list)
    for idx in range(n_tracks):
        components[_find(idx)].append(idx)

    groups_out: list[dict[str, Any]] = []
    exact_count = 0
    quality_count = 0
    audio_match_count = 0
    name_conflict_count = 0
    reclaimable_bytes = 0
    group_counter = 0

    for comp_idxs in components.values():
        if len(comp_idxs) < 2:
            m = tracks[comp_idxs[0]]
            m["duplicate_status"] = "unique"
            m["duplicate_group_id"] = None
            m["recommended_keep"] = True
            m["diff_notes"] = []
            continue

        group_counter += 1
        members = [tracks[i] for i in comp_idxs]
        sim_values = [acoustic_sim_by_idx[i] for i in comp_idxs if i in acoustic_sim_by_idx]
        group_max_sim = max(sim_values) if sim_values else None
        for i in comp_idxs:
            if i in acoustic_sim_by_idx:
                tracks[i]["audio_similarity"] = acoustic_sim_by_idx[i]

        # Sort best quality -> highest bitrate -> longest duration -> largest file size
        members.sort(
            key=lambda x: (x["quality_rank"], x["bitrate_kbps"], x["duration_sec"], x["size_bytes"]),
            reverse=True,
        )
        best = members[0]

        durations = [m["duration_sec"] for m in members if m["duration_sec"] > 0]
        max_dur_diff = (max(durations) - min(durations)) if len(durations) >= 2 else 0.0
        formats = {m["format"] for m in members}
        sizes = [m["size_bytes"] for m in members]
        size_ratio = (min(sizes) / max(sizes)) if max(sizes) > 0 else 1.0
        distinct_names = {m["full_key"] or normalize_text(m["file_name"]) for m in members}

        if len(distinct_names) > 1 and group_max_sim is not None:
            has_name_conflict = any(not _names_share_identity(best, m) for m in members[1:])
            if has_name_conflict:
                group_kind = "name_conflict"
                name_conflict_count += len(members) - 1
            else:
                group_kind = "audio_match"
                audio_match_count += len(members) - 1
        elif len(formats) == 1 and size_ratio >= 0.95:
            group_kind = "exact"
            exact_count += len(members) - 1
        else:
            group_kind = "quality"
            quality_count += len(members) - 1
        reclaimable_bytes += sum(m["size_bytes"] for m in members[1:])

        for idx_in_grp, m in enumerate(members):
            m["duplicate_group_id"] = group_counter
            m["duplicate_status"] = group_kind
            m["recommended_keep"] = idx_in_grp == 0

            notes: list[str] = []
            sim_val = m.get("audio_similarity") or group_max_sim
            if group_kind == "name_conflict" and sim_val is not None:
                notes.append(f"⚠ Audio Match {sim_val:.1f}% — totally different name! Click Identify before deleting")
            elif group_kind == "audio_match" and sim_val is not None:
                notes.append(f"Audio Match {sim_val:.1f}% (same song, different spelling/tags)")
            elif sim_val is not None:
                notes.append(f"Audio Match {sim_val:.1f}% verified")

            if idx_in_grp == 0:
                notes.append("★ Best quality / reference copy")
            else:
                dur_delta = m["duration_sec"] - best["duration_sec"]
                if abs(dur_delta) >= 2.0:
                    sign = "+" if dur_delta > 0 else "-"
                    notes.append(f"Length {sign}{_fmt_sec(abs(dur_delta))} vs reference")
                else:
                    notes.append("Same track length")

                size_delta_mb = (m["size_bytes"] - best["size_bytes"]) / (1024 * 1024)
                if abs(size_delta_mb) >= 0.2:
                    sign = "+" if size_delta_mb > 0 else ""
                    notes.append(f"Size {sign}{size_delta_mb:.1f} MB vs reference")

                if m["format"] != best["format"]:
                    notes.append(f"Format {m['format']} vs {best['format']}")
                elif m["bitrate_kbps"] and best["bitrate_kbps"] and abs(m["bitrate_kbps"] - best["bitrate_kbps"]) >= 16:
                    notes.append(f"Bitrate {m['bitrate_kbps']} vs {best['bitrate_kbps']} kbps")

                if m["sample_rate"] and best["sample_rate"] and m["sample_rate"] != best["sample_rate"]:
                    notes.append(f"{m['sample_rate']}Hz vs {best['sample_rate']}Hz")

            m["diff_notes"] = notes

        groups_out.append({
            "group_id": group_counter,
            "kind": group_kind,  # exact | quality | audio_match | name_conflict
            "label": f"{best['artist']} — {best['title']}",
            "count": len(members),
            "audio_similarity": group_max_sim,
            "max_duration_diff_sec": round(max_dur_diff, 1),
            "reclaimable_bytes": sum(m["size_bytes"] for m in members[1:]),
            "members": members,
        })

    # Sort tracks so real duplicate groups appear first (Exact -> Audio Match -> Quality -> Name Conflict -> Unique)
    status_rank = {"exact": 0, "audio_match": 1, "quality": 2, "name_conflict": 3, "unique": 4}
    tracks.sort(
        key=lambda t: (
            status_rank.get(t["duplicate_status"], 4),
            t["duplicate_group_id"] or 999999,
            not t["recommended_keep"],
            t["artist"].lower(),
            t["title"].lower(),
        )
    )
    groups_out.sort(key=lambda g: (status_rank.get(g["kind"], 4), g["label"].lower()))

    return {
        "folder": str(loose_dir),
        "exists": True,
        "summary": {
            "total_tracks": len(tracks),
            "total_size_bytes": sum(t["size_bytes"] for t in tracks),
            "duplicate_groups": len(groups_out),
            "exact_duplicates": exact_count,
            "quality_duplicates": quality_count,
            "audio_matches": audio_match_count,
            "name_conflicts": name_conflict_count,
            "mix_variants": 0,
            "fingerprinted_count": fingerprinted_count,
            "fpcalc_available": is_fpcalc_available(),
            "reclaimable_bytes": reclaimable_bytes,
            "transcode_warnings": transcode_count,
        },
        "groups": groups_out,
        "tracks": tracks,
    }


def list_release_local_files(db: Session, release: Release) -> list[dict[str, Any]]:
    """List local audio files for an imported release and flag matches already in Loose Tracks."""
    if not release.local_path:
        return []
    folder = Path(release.local_path)
    if not folder.exists() or not folder.is_dir():
        return []

    # Index existing Loose Tracks via fast SQLite cache (match full_key so remixes aren't confused!)
    loose_dir = get_loose_tracks_dir(db)
    existing_loose: dict[str, list[dict[str, Any]]] = defaultdict(list)
    if loose_dir.exists():
        for meta in _load_or_update_loose_tracks_cached(db, loose_dir, force_rescan=False):
            existing_loose[meta["full_key"]].append(meta)

    files_out = []
    for p in _collect_audio_files(folder):
        meta = read_track_metadata(p)
        matches = existing_loose.get(meta["full_key"], [])
        meta["already_in_loose"] = len(matches) > 0
        meta["loose_matches"] = [
            f"{m['format']} ({_fmt_sec(m['duration_sec'])}, {m['size_bytes'] / (1024 * 1024):.1f} MB)"
            for m in matches[:3]
        ]
        files_out.append(meta)

    return files_out


def _read_existing_bpm_and_key(file_path: Path) -> tuple[str, str]:
    """Read existing BPM and InitialKey / Camelot Key tags before stripping other metadata."""
    ext = file_path.suffix.lower()
    bpm_val = ""
    key_val = ""
    try:
        if ext == ".mp3":
            from mutagen.id3 import ID3
            tags = ID3(str(file_path))
            if "TBPM" in tags and tags["TBPM"].text:
                bpm_val = str(tags["TBPM"].text[0]).strip()
            if "TKEY" in tags and tags["TKEY"].text:
                key_val = str(tags["TKEY"].text[0]).strip()
            return bpm_val, key_val
        if ext == ".flac":
            from mutagen.flac import FLAC
            audio = FLAC(str(file_path))
            for k in ("bpm", "BPM", "tempo", "TEMPO"):
                if k in audio and audio[k]:
                    bpm_val = str(audio[k][0]).strip()
                    break
            for k in ("initialkey", "INITIALKEY", "key", "KEY"):
                if k in audio and audio[k]:
                    key_val = str(audio[k][0]).strip()
                    break
            return bpm_val, key_val
        if ext in {".m4a", ".mp4", ".alac"}:
            from mutagen.mp4 import MP4
            audio = MP4(str(file_path))
            if "tmpo" in audio and audio["tmpo"]:
                bpm_val = str(audio["tmpo"][0]).strip()
            raw_k = audio.get("----:com.apple.iTunes:initialkey") or audio.get("----:com.apple.iTunes:KEY")
            if raw_k:
                first = raw_k[0]
                key_val = first.decode("utf-8", errors="ignore").strip() if isinstance(first, (bytes, bytearray)) else str(first).strip()
            return bpm_val, key_val

        audio = MutagenFile(str(file_path), easy=True)
        if audio is not None:
            if "bpm" in audio and audio["bpm"]:
                bpm_val = str(audio["bpm"][0]).strip()
            if "initialkey" in audio and audio["initialkey"]:
                key_val = str(audio["initialkey"][0]).strip()
    except Exception:
        pass
    return bpm_val, key_val


def strip_tags_keep_artist_title(
    file_path: Path,
    artist: str,
    title: str,
    bpm: str = "",
    camelot_key: str = "",
) -> bool:
    """
    Strip ALL metadata tags (album, albumartist, tracknumber, discnumber, year,
    genre, comments, embedded cover art, etc.) and write back ONLY:
    Artist, Title, BPM, and Camelot/Initial Key.
    Supports MP3 (ID3v1 + ID3v2), FLAC (Vorbis + pictures), M4A/MP4/ALAC, OGG/OPUS, WAV.
    """
    ext = file_path.suffix.lower()
    clean_artist = (artist or "").strip()
    if clean_artist.lower() == "unknown artist":
        clean_artist = ""
    clean_title = (title or "").strip()

    existing_bpm, existing_key = _read_existing_bpm_and_key(file_path)
    final_bpm = (bpm or existing_bpm or "").strip()
    final_key = (camelot_key or existing_key or "").strip()

    try:
        if ext == ".mp3":
            from mutagen.id3 import ID3, TBPM, TIT2, TKEY, TPE1, ID3NoHeaderError
            try:
                tags = ID3(str(file_path))
                tags.delete(str(file_path), delete_v1=True, delete_v2=True)
            except ID3NoHeaderError:
                pass
            new_tags = ID3()
            if clean_artist:
                new_tags.add(TPE1(encoding=3, text=[clean_artist]))
            if clean_title:
                new_tags.add(TIT2(encoding=3, text=[clean_title]))
            if final_bpm:
                new_tags.add(TBPM(encoding=3, text=[final_bpm]))
            if final_key:
                new_tags.add(TKEY(encoding=3, text=[final_key]))
            new_tags.save(str(file_path), v1=0, v2_version=3)
            return True

        if ext == ".flac":
            from mutagen.flac import FLAC
            audio = FLAC(str(file_path))
            audio.clear()
            audio.clear_pictures()
            if clean_artist:
                audio["artist"] = [clean_artist]
            if clean_title:
                audio["title"] = [clean_title]
            if final_bpm:
                audio["BPM"] = [final_bpm]
            if final_key:
                audio["INITIALKEY"] = [final_key]
            audio.save()
            return True

        if ext in {".m4a", ".mp4", ".alac"}:
            from mutagen.mp4 import MP4
            audio = MP4(str(file_path))
            audio.clear()
            if clean_artist:
                audio["\xa9ART"] = [clean_artist]
            if clean_title:
                audio["\xa9nam"] = [clean_title]
            if final_bpm:
                try:
                    audio["tmpo"] = [int(round(float(final_bpm)))]
                except ValueError:
                    pass
            if final_key:
                audio["----:com.apple.iTunes:initialkey"] = [final_key.encode("utf-8")]
            audio.save()
            return True

        # Fallback for OGG / OPUS / WAV / etc.
        audio = MutagenFile(str(file_path), easy=True)
        if audio is None:
            return False
        if audio.tags is not None:
            audio.delete()
        audio = MutagenFile(str(file_path), easy=True)
        if audio is None:
            return False
        if audio.tags is None:
            audio.add_tags()
        if clean_artist:
            audio["artist"] = [clean_artist]
        if clean_title:
            audio["title"] = [clean_title]
        if final_bpm:
            try:
                audio["bpm"] = [final_bpm]
            except Exception:
                pass
        audio.save()
        return True
    except Exception as exc:
        logger.warning("Failed to strip tags for loose track %s: %s", file_path.name, exc)
        return False


def curate_release_to_loose_tracks(
    db: Session,
    release: Release,
    file_paths: list[str],
    mode: str = "move",
    cleanup_after: bool = False,
) -> dict[str, Any]:
    """
    Move or copy selected favorite tracks from a compilation/album into Loose Tracks.
    Never overwrites existing files with the same name (appends ` (2)` so Duplicate Report can compare them).
    Optionally removes remaining unwanted compilation files and marks release `curated` + unmonitored.
    """
    if not release.local_path:
        raise ValueError("This release has no local folder imported yet.")
    release_root = Path(release.local_path).resolve()
    if not release_root.exists():
        raise FileNotFoundError(f"Release folder not found: {release_root}")

    loose_dir = get_loose_tracks_dir(db)
    loose_dir.mkdir(parents=True, exist_ok=True)

    moved_files: list[str] = []
    analyzed_count = 0
    transcode_files: list[str] = []

    for raw_path in file_paths:
        src = Path(raw_path).resolve()
        # Safety: only allow files strictly inside this release's folder
        if release_root not in src.parents:
            raise ValueError(f"Refusing to access file outside release folder: {raw_path}")
        if not src.exists() or not src.is_file():
            continue

        meta = read_track_metadata(src)
        norm_artist, norm_title = normalize_loose_track_naming(meta["artist"], meta["title"])
        target_name = build_loose_track_filename(norm_artist, norm_title, src.suffix)
        dst = loose_dir / target_name

        # Never silently overwrite — keep both so the Duplicate Report can inspect them!
        stem_part = Path(target_name).stem
        counter = 2
        while dst.exists():
            dst = loose_dir / f"{stem_part} ({counter}){src.suffix.lower()}"
            counter += 1

        if mode == "copy":
            shutil.copy2(str(src), str(dst))
        else:
            shutil.move(str(src), str(dst))

        # Automatically scan BPM, Camelot Key, waveform & Fake-FLAC / Transcode check on arrival!
        measured_bpm = ""
        measured_key = ""
        try:
            analysis = analyze_audio_file(db, dst)
            analyzed_count += 1
            if analysis.get("bpm") is not None:
                measured_bpm = str(int(round(analysis["bpm"])))
            measured_key = analysis.get("camelot_key") or ""
            if analysis.get("is_transcode") is True:
                transcode_files.append(dst.name)
        except Exception as exc:
            logger.warning("Auto BPM/Key/FLAC analysis failed for curated track %s: %s", dst.name, exc)

        # Strip all tags (album, albumartist, track#, disc#, cover, etc.) keeping ONLY Artist, Title, BPM & Camelot Key
        strip_tags_keep_artist_title(dst, norm_artist, norm_title, bpm=measured_bpm, camelot_key=measured_key)

        # Also compute & cache Chromaprint audio fingerprint so acoustic duplicate detection is instant!
        try:
            fingerprint_audio_file(db, dst)
        except Exception as exc:
            logger.debug("Auto fingerprint skipped for curated track %s: %s", dst.name, exc)

        # Keep AudioAnalysisCache mtime/size synced after tag write so it stays cached without re-analyzing!
        try:
            dst_stat = dst.stat()
            a_row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == str(dst)).first()
            if a_row is not None:
                a_row.file_size = dst_stat.st_size
                a_row.file_mtime = dst_stat.st_mtime
        except OSError:
            pass

        moved_files.append(dst.name)

    cleaned_up = False
    if cleanup_after:
        shutil.rmtree(release_root, ignore_errors=True)
        release.status = "curated"
        release.monitored = False
        release.local_path = ""
        cleaned_up = True

    details_parts = [f"Saved {len(moved_files)} track(s) to Loose Tracks ({analyzed_count} analyzed for BPM/Key/FLAC)"]
    if transcode_files:
        details_parts.append(f"⚠ {len(transcode_files)} possible Fake-FLAC")
    if cleaned_up:
        details_parts.append("cleaned up compilation folder")

    db.add(
        HistoryEvent(
            event_type="curated",
            series_id=release.series_id,
            release_id=release.id,
            title=f"Curated {release.title} → Loose Tracks",
            details="; ".join(details_parts) + ".",
        )
    )
    db.commit()
    trigger_plex_refresh_sync_best_effort(db)

    return {
        "ok": True,
        "saved_count": len(moved_files),
        "saved_files": moved_files,
        "analyzed_count": analyzed_count,
        "transcode_warnings": len(transcode_files),
        "transcode_files": transcode_files,
        "cleaned_up": cleaned_up,
        "loose_folder": str(loose_dir),
    }


def delete_loose_track_file(db: Session, file_path: str) -> dict[str, Any]:
    """Manually delete a single confirmed track strictly inside the Loose Tracks folder."""
    loose_dir = get_loose_tracks_dir(db).resolve()
    target = Path(file_path).resolve()
    if loose_dir not in target.parents:
        raise ValueError("Refusing to delete file outside Loose Tracks folder.")
    if not target.exists() or not target.is_file():
        raise FileNotFoundError("Track file no longer exists.")

    name = target.name
    target.unlink()
    db.query(LooseTrackCache).filter(LooseTrackCache.file_path.in_([file_path, str(target)])).delete(synchronize_session=False)
    _prune_acoustic_cache_paths({file_path, str(target)})
    db.add(
        HistoryEvent(
            event_type="curated",
            title=f"Removed duplicate from Loose Tracks: {name}",
            details=str(target),
        )
    )
    db.commit()
    return {"ok": True, "deleted": name}


def delete_loose_tracks_batch(db: Session, file_paths: list[str]) -> dict[str, Any]:
    """Manually delete multiple confirmed tracks strictly inside the Loose Tracks folder."""
    loose_dir = get_loose_tracks_dir(db).resolve()
    deleted_paths: list[str] = []
    errors: list[str] = []

    for raw in file_paths:
        try:
            target = Path(raw).resolve()
            if loose_dir not in target.parents:
                errors.append(f"Outside Loose Tracks: {raw}")
                continue
            if target.exists() and target.is_file():
                target.unlink()
                deleted_paths.append(raw)
        except Exception as exc:
            errors.append(f"{raw}: {exc}")

    if deleted_paths:
        db.query(LooseTrackCache).filter(LooseTrackCache.file_path.in_(deleted_paths)).delete(synchronize_session=False)
        _prune_acoustic_cache_paths(set(deleted_paths))
        db.add(
            HistoryEvent(
                event_type="curated",
                title=f"Bulk removed {len(deleted_paths)} track(s) from Loose Tracks",
                details=", ".join(Path(p).name for p in deleted_paths[:10]),
            )
        )
        db.commit()

    return {
        "ok": len(errors) == 0,
        "deleted_count": len(deleted_paths),
        "deleted_paths": deleted_paths,
        "errors": errors,
    }


def _has_extra_tags(file_path: Path) -> bool:
    """Return True if the file contains any tags beyond Artist, Title, BPM, and InitialKey (or embedded art)."""
    ext = file_path.suffix.lower()
    try:
        if ext == ".mp3":
            from mutagen.id3 import ID3
            tags = ID3(str(file_path))
            allowed = {"TPE1", "TIT2", "TBPM", "TKEY"}
            return any(k.split(":")[0] not in allowed for k in tags.keys())
        if ext == ".flac":
            from mutagen.flac import FLAC
            audio = FLAC(str(file_path))
            if audio.pictures:
                return True
            allowed = {"artist", "title", "bpm", "initialkey"}
            return any(k.lower() not in allowed for k in audio.keys())
        if ext in {".m4a", ".mp4", ".alac"}:
            from mutagen.mp4 import MP4
            audio = MP4(str(file_path))
            allowed = {"\xa9ART", "\xa9nam", "tmpo", "----:com.apple.iTunes:initialkey"}
            return any(k not in allowed for k in audio.keys())
        audio = MutagenFile(str(file_path), easy=True)
        if audio is not None and audio.tags is not None:
            allowed = {"artist", "title", "bpm", "initialkey"}
            return any(k.lower() not in allowed for k in audio.keys())
    except Exception:
        pass
    return False


def preview_clean_loose_tracks(db: Session, file_paths: list[str], batch_limit: int = 500) -> dict[str, Any]:
    """
    Preview filename + tag cleanup (Artist - Title, strip extra tags, keep BPM & Camelot Key)
    without modifying disk. Scans through ALL selected paths and collects up to `batch_limit`
    tracks that ACTUALLY need changes (skipping already-clean tracks so multi-batch cleaning
    advances through a 2,500+ track library automatically!).
    """
    loose_dir = get_loose_tracks_dir(db).resolve()
    changed_items: list[dict[str, Any]] = []
    scanned_count = 0
    already_clean_count = 0
    missing_count = 0
    has_more = False

    for idx, raw in enumerate(file_paths):
        try:
            target = Path(raw).resolve()
            if loose_dir not in target.parents or not target.exists() or not target.is_file():
                missing_count += 1
                continue
            scanned_count += 1
            meta = read_track_metadata(target)
            new_artist, new_title = normalize_loose_track_naming(meta["artist"], meta["title"])
            new_name = build_loose_track_filename(new_artist, new_title, target.suffix)
            extra_tags = _has_extra_tags(target)
            will_rename = new_name != target.name
            will_retag = (new_artist != meta["artist"]) or (new_title != meta["title"]) or extra_tags
            if not (will_rename or will_retag):
                already_clean_count += 1
                continue

            changed_items.append({
                "file_path": raw,
                "old_file_name": target.name,
                "new_file_name": new_name,
                "old_artist": meta["artist"],
                "new_artist": new_artist,
                "old_title": meta["title"],
                "new_title": new_title,
                "has_extra_tags": extra_tags,
                "will_rename": will_rename,
                "will_retag": will_retag,
                "changed": True,
            })
            if len(changed_items) >= batch_limit:
                has_more = idx < len(file_paths) - 1
                break
        except Exception as exc:
            logger.warning("Clean preview error for %s: %s", raw, exc)

    return {
        "total": scanned_count,
        "selected_count": len(file_paths),
        "already_clean_count": already_clean_count,
        "missing_count": missing_count,
        "changed_count": len(changed_items),
        "has_more": has_more,
        "items": changed_items,
    }


def apply_clean_loose_tracks(db: Session, file_paths: list[str]) -> dict[str, Any]:
    """
    Apply Trance naming rules + strip all tags except Artist, Title, BPM & Camelot Key
    for confirmed tracks inside Loose Tracks, safely migrating both caches.
    """
    from app.models import AudioAnalysisCache

    loose_dir = get_loose_tracks_dir(db).resolve()
    cleaned_count = 0
    renamed_count = 0
    errors: list[str] = []

    for raw in file_paths[:1000]:
        try:
            src = Path(raw).resolve()
            if loose_dir not in src.parents or not src.exists() or not src.is_file():
                errors.append(f"Invalid path: {raw}")
                continue

            meta = read_track_metadata(src)
            new_artist, new_title = normalize_loose_track_naming(meta["artist"], meta["title"])
            new_name = build_loose_track_filename(new_artist, new_title, src.suffix)

            # Carry over any BPM & Camelot Key from AudioAnalysisCache if present
            analysis_row = (
                db.query(AudioAnalysisCache)
                .filter(AudioAnalysisCache.file_path.in_([raw, str(src)]))
                .first()
            )
            cached_bpm = str(int(round(analysis_row.bpm))) if (analysis_row and analysis_row.bpm is not None) else ""
            cached_key = (analysis_row.camelot_key or "") if analysis_row else ""

            # 1) Strip extra tags & write clean Artist, Title, BPM, Camelot Key
            strip_tags_keep_artist_title(src, new_artist, new_title, bpm=cached_bpm, camelot_key=cached_key)

            # 2) Rename file to `Artist - Title.ext` if needed (never overwrite a different track!)
            dst = src.parent / new_name
            final_path = src
            if dst != src:
                if dst.exists() and dst.resolve() != src.resolve():
                    stem_part = Path(new_name).stem
                    counter = 2
                    while dst.exists():
                        dst = src.parent / f"{stem_part} ({counter}){src.suffix.lower()}"
                        counter += 1
                src.rename(dst)
                final_path = dst.resolve()
                renamed_count += 1

            # 3) Update both SQLite caches so BPM/Key/Waveform & Loose Tracks stay instant
            new_stat = final_path.stat()
            new_key = str(final_path)

            if analysis_row is not None:
                old_cached_key = analysis_row.file_path
                _migrate_analysis_row_safely(db, old_cached_key, new_key, new_stat.st_size, new_stat.st_mtime)
                if old_cached_key != new_key:
                    _migrate_acoustic_cache_path(old_cached_key, new_key)
                    if isinstance(_ACOUSTIC_CACHE.get("fp_path_set"), set):
                        _ACOUSTIC_CACHE["fp_path_set"].discard(old_cached_key)
                        _ACOUSTIC_CACHE["fp_path_set"].discard(raw)
                        _ACOUSTIC_CACHE["fp_path_set"].add(new_key)

            cache_row = (
                db.query(LooseTrackCache)
                .filter(LooseTrackCache.file_path.in_([raw, str(src)]))
                .first()
            )
            new_meta = read_track_metadata(final_path)
            if cache_row is not None:
                old_cache_key = cache_row.file_path
                if old_cache_key != new_key:
                    existing_target_c = db.query(LooseTrackCache).filter(LooseTrackCache.file_path == new_key).first()
                    if existing_target_c and existing_target_c.file_path != old_cache_key:
                        db.delete(existing_target_c)
                        db.flush()
                    db.execute(
                        text("UPDATE loose_tracks_cache SET file_path = :nk WHERE file_path = :ok"),
                        {"nk": new_key, "ok": old_cache_key},
                    )
                    db.flush()
                    db.expire_all()
                    cache_row = db.query(LooseTrackCache).filter(LooseTrackCache.file_path == new_key).first()
                if cache_row is not None:
                    cache_row.file_name = new_meta["file_name"]
                    cache_row.file_size = new_stat.st_size
                    cache_row.file_mtime = new_stat.st_mtime
                    cache_row.artist = new_meta["artist"]
                    cache_row.title = new_meta["title"]
                    cache_row.album = ""
                    cache_row.full_key = new_meta["full_key"]
                    cache_row.base_key = new_meta["base_key"]

            db.commit()
            cleaned_count += 1
        except Exception as exc:
            db.rollback()
            # Never leave a renamed file orphaned from its SQLite cache if DB commit failed!
            try:
                if "final_path" in locals() and "src" in locals() and final_path != src and final_path.exists() and not src.exists():
                    final_path.rename(src)
            except Exception:
                pass
            errors.append(f"{Path(raw).name}: {exc}")

    if cleaned_count > 0:
        db.add(
            HistoryEvent(
                event_type="retagged",
                title=f"Cleaned {cleaned_count} Loose Track(s) ({renamed_count} renamed)",
                details="Normalized filenames to Artist - Title & stripped tags (kept Artist, Title, BPM, Camelot Key).",
            )
        )
        db.commit()
        trigger_plex_refresh_sync_best_effort(db)

    return {
        "ok": len(errors) == 0,
        "cleaned_count": cleaned_count,
        "renamed_count": renamed_count,
        "errors": errors,
    }


def apply_loose_track_identity(db: Session, file_path: str, artist: str, title: str) -> dict[str, Any]:
    """
    Apply a verified Artist & Title (e.g. from AcoustID or manual input) to a Loose Track:
    - Normalizes with Trance naming rules
    - Strips extra tags while preserving BPM & Camelot Key
    - Renames file safely to `Artist - Title.ext` (never overwriting an existing file)
    - Migrates AudioAnalysisCache (including fingerprint!) & LooseTrackCache seamlessly
    """
    loose_dir = get_loose_tracks_dir(db).resolve()
    src = Path(file_path).resolve()
    if loose_dir not in src.parents or not src.exists() or not src.is_file():
        raise ValueError("Audio file not found inside Loose Tracks folder.")

    new_artist, new_title = normalize_loose_track_naming(artist, title)
    if not new_title:
        raise ValueError("Title cannot be empty.")
    new_name = build_loose_track_filename(new_artist, new_title, src.suffix)

    analysis_row = (
        db.query(AudioAnalysisCache)
        .filter(AudioAnalysisCache.file_path.in_([file_path, str(src)]))
        .first()
    )
    cached_bpm = str(int(round(analysis_row.bpm))) if (analysis_row and analysis_row.bpm is not None) else ""
    cached_key = (analysis_row.camelot_key or "") if analysis_row else ""

    strip_tags_keep_artist_title(src, new_artist, new_title, bpm=cached_bpm, camelot_key=cached_key)

    dst = src.parent / new_name
    final_path = src
    if dst != src:
        if dst.exists() and dst.resolve() != src.resolve():
            stem_part = Path(new_name).stem
            counter = 2
            while dst.exists():
                dst = src.parent / f"{stem_part} ({counter}){src.suffix.lower()}"
                counter += 1
        src.rename(dst)
        final_path = dst.resolve()

    new_stat = final_path.stat()
    new_key = str(final_path)

    if analysis_row is not None:
        old_cached_key = analysis_row.file_path
        _migrate_analysis_row_safely(db, old_cached_key, new_key, new_stat.st_size, new_stat.st_mtime)
        if old_cached_key != new_key:
            _migrate_acoustic_cache_path(old_cached_key, new_key)
            if isinstance(_ACOUSTIC_CACHE.get("fp_path_set"), set):
                _ACOUSTIC_CACHE["fp_path_set"].discard(old_cached_key)
                _ACOUSTIC_CACHE["fp_path_set"].discard(file_path)
                _ACOUSTIC_CACHE["fp_path_set"].add(new_key)

    cache_row = (
        db.query(LooseTrackCache)
        .filter(LooseTrackCache.file_path.in_([file_path, str(src)]))
        .first()
    )
    new_meta = read_track_metadata(final_path)
    if cache_row is not None:
        if cache_row.file_path != new_key:
            existing_target_c = db.query(LooseTrackCache).filter(LooseTrackCache.file_path == new_key).first()
            if existing_target_c and existing_target_c.file_path != cache_row.file_path:
                db.delete(existing_target_c)
                db.flush()
            cache_row.file_path = new_key
            db.flush()
        cache_row.file_name = new_meta["file_name"]
        cache_row.file_size = new_stat.st_size
        cache_row.file_mtime = new_stat.st_mtime
        cache_row.artist = new_meta["artist"]
        cache_row.title = new_meta["title"]
        cache_row.album = ""
        cache_row.full_key = new_meta["full_key"]
        cache_row.base_key = new_meta["base_key"]

    db.add(
        HistoryEvent(
            event_type="retagged",
            title=f"Identified & renamed: {src.name} → {final_path.name}",
            details=f"Applied verified tags: {new_artist} — {new_title}",
        )
    )
    db.commit()
    trigger_plex_refresh_sync_best_effort(db)

    return {
        "ok": True,
        "old_file_name": src.name,
        "new_file_name": final_path.name,
        "new_file_path": new_key,
        "artist": new_artist,
        "title": new_title,
    }


def _migrate_analysis_row_safely(
    db: Session,
    old_key: str,
    new_key: str,
    new_size: int,
    new_mtime: float,
) -> bool:
    """
    Safely migrate an AudioAnalysisCache row from `old_key` to `new_key` using direct SQL
    (avoids SQLAlchemy primary-key mutation edge cases) while preserving AI structure,
    downbeats, fingerprints, and any existing manual cues on `new_key`.
    """
    if old_key == new_key:
        db.execute(
            text(
                "UPDATE audio_analysis_cache SET file_size = :sz, file_mtime = :mt "
                "WHERE file_path = :ok"
            ),
            {"sz": new_size, "mt": new_mtime, "ok": old_key},
        )
        db.flush()
        return True

    old_row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == old_key).first()
    if old_row is None:
        return False

    existing_target = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == new_key).first()
    if existing_target is not None:
        # Merge valuable AI / fingerprint / analysis data from old_row onto existing_target
        if old_row.ai_analyzed and not existing_target.ai_analyzed:
            existing_target.ai_analyzed = True
            existing_target.segments_json = old_row.segments_json or "[]"
            existing_target.downbeats_json = old_row.downbeats_json or "[]"
            if old_row.bpm is not None:
                existing_target.bpm = old_row.bpm
                existing_target.bpm_source = old_row.bpm_source or existing_target.bpm_source
            if old_row.beat_offset_sec is not None:
                existing_target.beat_offset_sec = old_row.beat_offset_sec
            if existing_target.cue_source != "manual":
                if old_row.mix_in_sec is not None:
                    existing_target.mix_in_sec = old_row.mix_in_sec
                if old_row.mix_out_sec is not None:
                    existing_target.mix_out_sec = old_row.mix_out_sec
                existing_target.cue_source = old_row.cue_source or "ai_allin1"
        if old_row.audio_fingerprint and not existing_target.audio_fingerprint:
            existing_target.audio_fingerprint = old_row.audio_fingerprint
        if old_row.bpm is not None and existing_target.bpm is None:
            existing_target.bpm = old_row.bpm
            existing_target.bpm_source = old_row.bpm_source
        if old_row.camelot_key and not existing_target.camelot_key:
            existing_target.camelot_key = old_row.camelot_key
            existing_target.musical_key = old_row.musical_key
        if old_row.replaygain_db is not None and existing_target.replaygain_db is None:
            existing_target.loudness_lufs = old_row.loudness_lufs
            existing_target.replaygain_db = old_row.replaygain_db
            existing_target.true_peak_db = old_row.true_peak_db
        if old_row.energy_score is not None and existing_target.energy_score is None:
            existing_target.energy_score = old_row.energy_score
        if old_row.is_transcode is not None and existing_target.is_transcode is None:
            existing_target.is_transcode = old_row.is_transcode
            existing_target.cutoff_khz = old_row.cutoff_khz
        if old_row.peaks_json and old_row.peaks_json != "[]" and (not existing_target.peaks_json or existing_target.peaks_json == "[]"):
            existing_target.peaks_json = old_row.peaks_json
        existing_target.file_size = new_size
        existing_target.file_mtime = new_mtime
        db.delete(old_row)
        db.flush()
        return True

    # No conflicting row at new_key -> atomic SQLite primary-key UPDATE
    db.execute(
        text(
            "UPDATE audio_analysis_cache "
            "SET file_path = :nk, file_size = :sz, file_mtime = :mt "
            "WHERE file_path = :ok"
        ),
        {"nk": new_key, "sz": new_size, "mt": new_mtime, "ok": old_key},
    )
    db.flush()
    db.expire_all()
    return True


_RELINK_LEADING_NUM_RE = re.compile(r"^(?:(?:cd|disc)?\s*\d{1,2}\s*[\-\._]\s*)?\d{1,3}\s*[\.\-_]\s+", re.IGNORECASE)
_DUP_COUNTER_RE = re.compile(r"\s*\(\d+\)\s*$")


def _extract_orphan_name_keys(old_file_path: str) -> tuple[str, str, str, str, set[str]]:
    """Derive (ext, predicted_clean_filename_lower, norm_full_key, norm_base_key, tokens) from an orphaned path."""
    p = Path(old_file_path)
    ext = p.suffix.lower()
    stem = _RELINK_LEADING_NUM_RE.sub("", p.stem).strip()
    stem_no_dup = _DUP_COUNTER_RE.sub("", stem).strip()

    if " - " in stem_no_dup:
        old_artist, old_title = stem_no_dup.split(" - ", 1)
    else:
        old_artist, old_title = "", stem_no_dup

    clean_a, clean_t = normalize_loose_track_naming(old_artist, old_title)
    predicted_name = build_loose_track_filename(clean_a, clean_t, ext).lower()
    full_key = normalize_text(f"{clean_a} {clean_t}")
    base_title = _MIX_SUFFIX_RE.sub("", clean_t).strip()
    base_key = normalize_text(f"{clean_a} {base_title}")
    tokens = _meaningful_name_tokens(clean_a, clean_t)
    return ext, predicted_name, full_key, base_key, tokens


def relink_orphaned_analysis_cache(db: Session) -> dict[str, Any]:
    """
    Safely recover orphaned AudioAnalysisCache rows (e.g. AI Structure / BPM / Fingerprint
    rows whose old file_path no longer exists on disk after Clean Names & Tags) and
    re-link them to matching current Loose Tracks without re-scanning.
    """
    loose_dir = get_loose_tracks_dir(db)
    if loose_dir.exists():
        # Ensure LooseTrackCache is up to date with disk before matching
        _load_or_update_loose_tracks_cached(db, loose_dir, force_rescan=False)

    loose_rows = db.query(LooseTrackCache).all()
    if not loose_rows:
        return {"relinked": 0, "ai_relinked": 0, "orphans_checked": 0}

    live_paths = {r.file_path for r in loose_rows}

    # Find which live loose tracks already have AI analyzed
    live_analysis = {
        r[0]: bool(r[1])
        for r in db.query(AudioAnalysisCache.file_path, AudioAnalysisCache.ai_analyzed)
        .filter(AudioAnalysisCache.file_path.in_(live_paths))
        .all()
    }
    unmatched_loose = [r for r in loose_rows if not live_analysis.get(r.file_path, False)]
    if not unmatched_loose:
        return {"relinked": 0, "ai_relinked": 0, "orphans_checked": 0}

    # Fetch orphaned AudioAnalysisCache rows (prioritize ai_analyzed=True first!)
    all_orphans = (
        db.query(AudioAnalysisCache)
        .filter(~AudioAnalysisCache.file_path.in_(live_paths))
        .order_by(AudioAnalysisCache.ai_analyzed.desc())
        .all()
    )

    orphans: list[AudioAnalysisCache] = []
    for o in all_orphans:
        if not o.ai_analyzed and not o.audio_fingerprint and o.bpm is None:
            continue
        # Only ever touch rows whose old file path truly no longer exists on disk
        try:
            if Path(o.file_path).exists():
                continue
        except OSError:
            pass
        orphans.append(o)

    if not orphans:
        return {"relinked": 0, "ai_relinked": 0, "orphans_checked": 0}

    # Pre-index unmatched loose tracks for fast multi-pass matching
    by_filename: dict[str, list[LooseTrackCache]] = defaultdict(list)
    by_full_key: dict[tuple[str, str], list[LooseTrackCache]] = defaultdict(list)
    by_base_key: dict[tuple[str, str], list[LooseTrackCache]] = defaultdict(list)
    loose_tokens: dict[str, set[str]] = {}
    loose_ext: dict[str, str] = {}

    for lr in unmatched_loose:
        ext = Path(lr.file_path).suffix.lower()
        loose_ext[lr.file_path] = ext
        by_filename[lr.file_name.lower()].append(lr)
        # Also index without trailing " (2)" duplicate suffix
        no_dup_name = _DUP_COUNTER_RE.sub("", Path(lr.file_name).stem).strip() + ext
        if no_dup_name.lower() != lr.file_name.lower():
            by_filename[no_dup_name.lower()].append(lr)
        fk = normalize_text(f"{lr.artist} {lr.title}")
        bk = lr.base_key or normalize_text(f"{lr.artist} {_MIX_SUFFIX_RE.sub('', lr.title).strip()}")
        by_full_key[(ext, fk)].append(lr)
        by_base_key[(ext, bk)].append(lr)
        loose_tokens[lr.file_path] = _meaningful_name_tokens(lr.artist, lr.title)

    claimed_loose: set[str] = set()
    claimed_orphans: set[str] = set()
    pairs: list[tuple[AudioAnalysisCache, LooseTrackCache]] = []

    def _dur_ok(o: AudioAnalysisCache, lr: LooseTrackCache, tol: float) -> bool:
        if (o.duration_sec or 0.0) > 5.0 and (lr.duration_sec or 0.0) > 5.0:
            return abs(o.duration_sec - lr.duration_sec) <= tol
        return True

    def _best_candidate(o: AudioAnalysisCache, cands: list[LooseTrackCache], tol_dur: float) -> LooseTrackCache | None:
        valid = [c for c in cands if c.file_path not in claimed_loose and _dur_ok(o, c, tol_dur)]
        if not valid:
            return None
        if len(valid) == 1:
            return valid[0]
        # Disambiguate by smallest duration + file-size delta
        valid.sort(
            key=lambda c: (
                abs((o.duration_sec or 0.0) - (c.duration_sec or 0.0)),
                abs((o.file_size or 0) - (c.file_size or 0)),
            )
        )
        return valid[0]

    orphan_meta = {o.file_path: _extract_orphan_name_keys(o.file_path) for o in orphans}

    # Pass 1: Exact predicted Clean Names & Tags filename + duration check (<= 3.0s)
    for o in orphans:
        ext, pred_name, _, _, _ = orphan_meta[o.file_path]
        hit = _best_candidate(o, by_filename.get(pred_name, []), 3.0)
        if hit is not None:
            pairs.append((o, hit))
            claimed_loose.add(hit.file_path)
            claimed_orphans.add(o.file_path)

    # Pass 2: Normalized full_key (Artist + Title incl. Mix) + same extension + duration <= 2.0s
    for o in orphans:
        if o.file_path in claimed_orphans:
            continue
        ext, _, fk, _, _ = orphan_meta[o.file_path]
        hit = _best_candidate(o, by_full_key.get((ext, fk), []), 2.0)
        if hit is not None:
            pairs.append((o, hit))
            claimed_loose.add(hit.file_path)
            claimed_orphans.add(o.file_path)

    # Pass 3: Base key + tight duration (<= 0.6s) + size within 3 MB (for stripped tags/cover)
    for o in orphans:
        if o.file_path in claimed_orphans:
            continue
        ext, _, _, bk, _ = orphan_meta[o.file_path]
        cands = [
            c
            for c in by_base_key.get((ext, bk), [])
            if c.file_path not in claimed_loose
            and _dur_ok(o, c, 0.6)
            and abs((o.file_size or 0) - (c.file_size or 0)) <= 3_500_000
        ]
        hit = _best_candidate(o, cands, 0.6)
        if hit is not None:
            pairs.append((o, hit))
            claimed_loose.add(hit.file_path)
            claimed_orphans.add(o.file_path)

    # Pass 4: Token overlap (>= 65%) OR unique exact duration (<= 0.2s) + shared word + size <= 2 MB
    remaining_loose = [lr for lr in unmatched_loose if lr.file_path not in claimed_loose]
    for o in orphans:
        if o.file_path in claimed_orphans:
            continue
        ext, _, _, _, o_toks = orphan_meta[o.file_path]
        if not o_toks or (o.duration_sec or 0.0) <= 5.0:
            continue
        scored: list[tuple[float, LooseTrackCache]] = []
        for lr in remaining_loose:
            if lr.file_path in claimed_loose or loose_ext.get(lr.file_path) != ext:
                continue
            dur_diff = abs((o.duration_sec or 0.0) - (lr.duration_sec or 0.0))
            if dur_diff > 0.6:
                continue
            size_diff = abs((o.file_size or 0) - (lr.file_size or 0))
            if size_diff > 3_500_000:
                continue
            l_toks = loose_tokens.get(lr.file_path, set())
            if not l_toks:
                continue
            overlap = len(o_toks & l_toks)
            ratio = overlap / max(1, min(len(o_toks), len(l_toks)))
            if ratio >= 0.65 or (dur_diff <= 0.2 and size_diff <= 1_000_000 and overlap >= 1):
                scored.append((dur_diff + (1.0 - ratio), lr))
        if len(scored) == 1:
            hit = scored[0][1]
            pairs.append((o, hit))
            claimed_loose.add(hit.file_path)
            claimed_orphans.add(o.file_path)

    # Snapshot plain values BEFORE running SQL migrations (avoids ORM expiry during db.expire_all())
    migration_plan = [
        (o.file_path, bool(o.ai_analyzed), lr.file_path, lr.file_size, lr.file_mtime)
        for o, lr in pairs
    ]

    relinked = 0
    ai_relinked = 0
    for old_p, was_ai, new_p, new_sz, new_mt in migration_plan:
        try:
            if _migrate_analysis_row_safely(db, old_p, new_p, new_sz, new_mt):
                relinked += 1
                if was_ai:
                    ai_relinked += 1
        except Exception as exc:
            logger.warning("[Cache Relink] Failed re-linking %s -> %s: %s", old_p, new_p, exc)
            db.rollback()

    if relinked > 0:
        db.add(
            HistoryEvent(
                event_type="retagged",
                title=f"Recovered {relinked} cached track analysis row(s) ({ai_relinked} AI Structure)",
                details="Automatically re-linked orphaned AudioAnalysisCache entries to renamed Loose Tracks.",
            )
        )
        db.commit()
        _invalidate_acoustic_cache()
        logger.info(
            "[Cache Relink] Successfully re-linked %d orphaned analysis row(s) (%d AI Structure) out of %d orphans.",
            relinked,
            ai_relinked,
            len(orphans),
        )

    return {
        "relinked": relinked,
        "ai_relinked": ai_relinked,
        "orphans_checked": len(orphans),
    }


def import_loose_track_download(
    db: Session,
    source_path: str | Path,
    expected_artist: str = "",
    expected_title: str = "",
    import_mode: str | None = None,
) -> dict[str, Any]:
    """
    Import a completed single-track / EP / remix download directly into the configured Loose Tracks folder,
    update LooseTrackCache, log a HistoryEvent, and refresh Plex.
    """
    src = Path(source_path)
    if not src.exists():
        raise FileNotFoundError(f"Download source not found: {src}")

    loose_dir = get_loose_tracks_dir(db)
    loose_dir.mkdir(parents=True, exist_ok=True)
    mode = (import_mode or get_setting(db, "import_mode", "move")).lower()

    if src.is_file():
        audio_files = [src] if src.suffix.lower() in AUDIO_EXTENSIONS else []
    else:
        audio_files = _collect_audio_files(src)

    # Filter out tiny corrupt stubs (< 32 KB)
    audio_files = [f for f in audio_files if f.exists() and f.stat().st_size >= 32 * 1024]
    if not audio_files:
        raise ValueError(f"No valid audio files found in {src}")

    imported_paths: list[str] = []
    for f in audio_files:
        meta = read_track_metadata(f)
        art = meta["artist"] if meta["artist"] and meta["artist"].lower() != "unknown artist" else expected_artist
        ttl = meta["title"] or expected_title or f.stem
        target_name = build_loose_track_filename(art, ttl, f.suffix) if art else sanitize_filename(f.stem) + f.suffix.lower()
        target = loose_dir / target_name

        # Avoid overwriting an existing different track
        if target.exists() and target.resolve() != f.resolve():
            try:
                if target.stat().st_size == f.stat().st_size:
                    # Identical file already present — skip duplicate copy, clean source if move
                    if mode == "move":
                        try:
                            f.unlink()
                        except OSError:
                            pass
                    imported_paths.append(str(target))
                    continue
            except OSError:
                pass
            stem = target.stem
            suf = target.suffix
            counter = 2
            while target.exists():
                target = loose_dir / f"{stem} ({counter}){suf}"
                counter += 1

        if target.resolve() != f.resolve():
            if mode == "move":
                shutil.move(str(f), str(target))
            else:
                shutil.copy2(str(f), str(target))
        imported_paths.append(str(target))

    # Clean up empty download folder after move
    if mode == "move" and src.is_dir():
        try:
            if not _collect_audio_files(src):
                shutil.rmtree(src, ignore_errors=True)
        except Exception:
            pass

    # Refresh incremental SQLite cache so the new track shows up immediately in Loose Tracks & Discography Browser
    try:
        _load_or_update_loose_tracks_cached(db, loose_dir, force_rescan=False)
    except Exception as exc:
        logger.debug("LooseTrackCache refresh after download import failed: %s", exc)

    label = f"{expected_artist} — {expected_title}" if (expected_artist and expected_title) else (expected_title or src.name)
    db.add(
        HistoryEvent(
            event_type="imported",
            title=f"Imported Loose Track: {label}",
            details=f"{len(imported_paths)} audio file(s) → {loose_dir}",
        )
    )
    db.commit()
    trigger_plex_refresh_sync_best_effort(db)
    return {
        "ok": True,
        "imported_files": len(imported_paths),
        "destination": str(loose_dir),
        "files": imported_paths,
    }


def _fmt_sec(sec: float) -> str:
    total = int(round(sec))
    return f"{total // 60}:{total % 60:02d}"
