"""Acoustic audio fingerprinting via Chromaprint (`fpcalc`) for finding identical tracks with different names/tags."""

import base64
import logging
import os
import shutil
import struct
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Optional

from sqlalchemy.orm import Session

from app.database import SessionLocal
from app.models import AudioAnalysisCache, HistoryEvent

logger = logging.getLogger(__name__)

# 180 seconds covers intro + breakdown + main melody on 6-10 min Trance / Electronic tracks
FP_LENGTH_SEC = 180
AUDIO_MATCH_THRESHOLD = 86.0  # % bit similarity (>= 86% is the same recording; remixes score ~50-65%)


def is_fpcalc_available() -> bool:
    return shutil.which("fpcalc") is not None


def encode_fingerprint(ints: list[int]) -> str:
    if not ints:
        return ""
    packed = struct.pack(f"<{len(ints)}I", *(v & 0xFFFFFFFF for v in ints))
    return base64.b64encode(packed).decode("ascii")


def decode_fingerprint(blob: str) -> list[int]:
    if not blob:
        return []
    try:
        raw = base64.b64decode(blob)
        count = len(raw) // 4
        if count <= 0:
            return []
        return list(struct.unpack(f"<{count}I", raw[: count * 4]))
    except Exception:
        return []


def compute_chromaprint_raw(file_path: Path, length_sec: int = FP_LENGTH_SEC) -> tuple[list[int], float]:
    """Run native `fpcalc -raw` to extract 32-bit Chromaprint sub-fingerprints (~0.15s/track)."""
    if not is_fpcalc_available():
        raise RuntimeError("fpcalc (libchromaprint-tools) is not installed in this container.")

    cmd = ["fpcalc", "-raw", "-length", str(length_sec), str(file_path)]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
    if proc.returncode != 0:
        err = (proc.stderr or "").strip()
        raise RuntimeError(f"fpcalc failed for {file_path.name}: {err or proc.returncode}")

    duration = 0.0
    fp_ints: list[int] = []
    for line in (proc.stdout or "").splitlines():
        if line.startswith("DURATION="):
            try:
                duration = float(line.split("=", 1)[1].strip())
            except ValueError:
                pass
        elif line.startswith("FINGERPRINT="):
            raw_str = line.split("=", 1)[1].strip()
            if raw_str:
                fp_ints = [int(x) & 0xFFFFFFFF for x in raw_str.split(",") if x]

    return fp_ints, duration


def _similarity_at_offset(fp_a: list[int], fp_b: list[int], offset: int, step: int = 1) -> float:
    """Bitwise Chromaprint similarity (0.0..1.0) between fp_a and fp_b shifted by `offset` frames."""
    if offset >= 0:
        a_start = offset
        b_start = 0
    else:
        a_start = 0
        b_start = -offset

    overlap = min(len(fp_a) - a_start, len(fp_b) - b_start)
    if overlap < 40:
        return 0.0

    diff_bits = 0
    compared = 0
    for i in range(0, overlap, step):
        diff_bits += (fp_a[a_start + i] ^ fp_b[b_start + i]).bit_count()
        compared += 1

    if compared == 0:
        return 0.0
    return 1.0 - (diff_bits / (32.0 * compared))


def compare_fingerprints(fp_a: list[int], fp_b: list[int], max_offset: int = 32) -> float:
    """
    Compare two raw Chromaprint uint32 arrays with ±4 sec start-offset alignment.
    Returns acoustic similarity percentage (0.0 .. 100.0).
    """
    if len(fp_a) < 50 or len(fp_b) < 50:
        return 0.0
    # Reject corrupt/mostly-silent tracks with very low fingerprint entropy
    if len(set(fp_a[:250])) < 25 or len(set(fp_b[:250])) < 25:
        return 0.0

    # Stage 1: Fast coarse sweep across offsets (-max_offset .. +max_offset, step 2)
    candidates: list[tuple[float, int]] = []
    for off in range(-max_offset, max_offset + 1, 2):
        sc = _similarity_at_offset(fp_a, fp_b, off, step=6)
        candidates.append((sc, off))

    candidates.sort(key=lambda x: x[0], reverse=True)
    # Quick early exit if even the best coarse alignment is clearly unrelated (< 72%)
    if not candidates or candidates[0][0] < 0.72:
        return round((candidates[0][0] if candidates else 0.0) * 100.0, 1)

    # Stage 2: Exact refinement around top 3 candidate offsets (±1)
    checked_offsets: set[int] = set()
    best_exact = 0.0
    for _, center in candidates[:3]:
        for off in (center - 1, center, center + 1):
            if off in checked_offsets or abs(off) > max_offset:
                continue
            checked_offsets.add(off)
            sc = _similarity_at_offset(fp_a, fp_b, off, step=2)
            if sc > best_exact:
                best_exact = sc

    return round(best_exact * 100.0, 1)


def find_acoustic_duplicate_pairs(
    fp_entries: list[tuple[int, float, list[int]]],
    threshold: float = AUDIO_MATCH_THRESHOLD,
    max_duration_diff: float = 8.0,
) -> list[tuple[int, int, float]]:
    """
    Fast LSH inverted-index + exact Chromaprint verification to find all acoustically
    matching track pairs across thousands of tracks in ~100 ms.

    `fp_entries`: list of `(track_idx, duration_sec, fp_uint32_list)`.
    Returns list of `(idx_a, idx_b, similarity_pct)` where `similarity_pct >= threshold`.
    """
    if len(fp_entries) < 2:
        return []

    from collections import defaultdict

    # Map track_idx -> (duration, fp)
    entry_map: dict[int, tuple[float, list[int]]] = {idx: (dur, fp) for idx, dur, fp in fp_entries}

    # Build 18-bit dual-band inverted index over two body windows (15s..40s & 50s..65s)
    # Using step=1 guarantees offset-invariant exact band collisions!
    postings: dict[int, list[int]] = defaultdict(list)
    for idx, _dur, fp in fp_entries:
        n = len(fp)
        if n < 50:
            continue
        if n >= 520:
            sample_frames = fp[120:320] + fp[400:520]
        elif n >= 260:
            sample_frames = fp[60:min(n, 360)]
        else:
            sample_frames = fp[10:n]

        seen_keys: set[int] = set()
        for v in sample_frames:
            # Band 0: low 18 bits; Band 1: high 18 bits (offset by 1<<18 so bands don't collide)
            k0 = v & 0x3FFFF
            k1 = ((v >> 14) & 0x3FFFF) | 0x40000
            if k0 not in seen_keys:
                seen_keys.add(k0)
                postings[k0].append(idx)
            if k1 not in seen_keys:
                seen_keys.add(k1)
                postings[k1].append(idx)

    # Count shared band hits ONLY for track pairs within ±max_duration_diff seconds
    pair_hits: dict[tuple[int, int], int] = defaultdict(int)
    for bucket in postings.values():
        blen = len(bucket)
        # Skip overly common silence/generic buckets
        if blen < 2 or blen > 60:
            continue
        for i in range(blen):
            a = bucket[i]
            dur_a = entry_map[a][0]
            for j in range(i + 1, blen):
                b = bucket[j]
                dur_b = entry_map[b][0]
                if dur_a > 0 and dur_b > 0 and abs(dur_a - dur_b) > max_duration_diff:
                    continue
                pair = (a, b) if a < b else (b, a)
                pair_hits[pair] += 1

    # Verify candidate pairs (requiring >= 2 shared 18-bit band hits) with exact offset-aligned XOR comparison
    matches: list[tuple[int, int, float]] = []
    for (a, b), hits in pair_hits.items():
        if hits < 2:
            continue
        sim = compare_fingerprints(entry_map[a][1], entry_map[b][1])
        if sim >= threshold:
            matches.append((a, b, sim))

    return matches


def compute_chromaprint_compressed(file_path: Path, length_sec: int = 120) -> tuple[str, int]:
    """Run `fpcalc` (without -raw) to get the compressed base64 fingerprint required by AcoustID API."""
    if not is_fpcalc_available():
        raise RuntimeError("fpcalc (libchromaprint-tools) is not installed.")
    cmd = ["fpcalc", "-length", str(length_sec), str(file_path)]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
    if proc.returncode != 0:
        raise RuntimeError(f"fpcalc failed: {(proc.stderr or '').strip() or proc.returncode}")

    duration = 0
    fp_str = ""
    for line in (proc.stdout or "").splitlines():
        if line.startswith("DURATION="):
            try:
                duration = int(round(float(line.split("=", 1)[1].strip())))
            except ValueError:
                pass
        elif line.startswith("FINGERPRINT="):
            fp_str = line.split("=", 1)[1].strip()
    return fp_str, duration


async def identify_track_acoustically(db: Session, file_path: Path) -> dict[str, Any]:
    """
    Identify what song an audio file ACTUALLY contains:
    1. If an AcoustID API key is configured, submits the compressed Chromaprint fingerprint
       to AcoustID (returns real Artist, Title, Duration & MusicBrainz recording link!).
    2. Always runs a free MusicBrainz recording lookup for the file's tagged Artist + Title
       to verify whether the file's actual length matches the official track length!
    """
    import httpx
    from app.config import config
    from app.services.loose_tracks import read_track_metadata
    from app.utils import get_setting

    meta = read_track_metadata(file_path)
    file_dur = float(meta.get("duration_sec") or 0.0)
    artist = meta.get("artist") or ""
    title = meta.get("title") or ""
    acoustid_key = (get_setting(db, "acoustid_api_key", "") or "").strip()

    acoustid_matches: list[dict[str, Any]] = []
    acoustid_error = ""

    if acoustid_key:
        try:
            fp_compressed, dur_int = compute_chromaprint_compressed(file_path, length_sec=120)
            if fp_compressed and dur_int > 0:
                async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
                    resp = await client.post(
                        "https://api.acoustid.org/v2/lookup",
                        data={
                            "client": acoustid_key,
                            "duration": str(dur_int),
                            "fingerprint": fp_compressed,
                            "meta": "recordings releasegroups",
                        },
                        headers={"User-Agent": config.musicbrainz_user_agent},
                    )
                    data = resp.json()
                    if data.get("status") != "ok":
                        acoustid_error = (data.get("error") or {}).get("message") or "AcoustID lookup error"
                    else:
                        seen_rec: set[str] = set()
                        for res in data.get("results") or []:
                            score_pct = round(float(res.get("score") or 0.0) * 100.0, 1)
                            for rec in res.get("recordings") or []:
                                rec_id = rec.get("id") or ""
                                rec_title = (rec.get("title") or "").strip()
                                rec_artists = ", ".join(
                                    (a.get("name") or "").strip()
                                    for a in (rec.get("artists") or [])
                                    if a.get("name")
                                )
                                rec_dur = float(rec.get("duration") or 0.0)
                                dedup = f"{rec_artists.lower()}|{rec_title.lower()}"
                                if not rec_title or dedup in seen_rec:
                                    continue
                                seen_rec.add(dedup)
                                albums = [
                                    (rg.get("title") or "").strip()
                                    for rg in (rec.get("releasegroups") or [])[:3]
                                    if rg.get("title")
                                ]
                                acoustid_matches.append({
                                    "score_pct": score_pct,
                                    "artist": rec_artists or "Unknown Artist",
                                    "title": rec_title,
                                    "duration_sec": round(rec_dur, 1),
                                    "mb_recording_id": rec_id,
                                    "albums": albums,
                                })
                        acoustid_matches.sort(key=lambda x: x["score_pct"], reverse=True)
                        acoustid_matches = acoustid_matches[:8]
        except Exception as exc:
            acoustid_error = str(exc)

    # Free MusicBrainz duration check for the tagged Artist + Title (works even without AcoustID key!)
    mb_check: dict[str, Any] = {
        "checked": False,
        "matches_duration": None,
        "official_candidates": [],
        "note": "",
    }
    if title:
        try:
            import re
            clean_base_title = re.sub(r"\s*[\(\[][^)\]]*[\)\]]", "", title).strip() or title
            primary_artist = artist.split(",")[0].strip() if (artist and artist.lower() != "unknown artist") else ""

            queries_to_try = []
            if primary_artist:
                queries_to_try.append(f'recording:"{title}" AND artist:"{primary_artist}"')
                if clean_base_title.lower() != title.lower():
                    queries_to_try.append(f'recording:"{clean_base_title}" AND artist:"{primary_artist}"')
                queries_to_try.append(f"{primary_artist} {clean_base_title}")
            else:
                queries_to_try.append(f'recording:"{clean_base_title}"')

            recs_found: list[dict[str, Any]] = []
            async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
                for q_str in queries_to_try:
                    mb_resp = await client.get(
                        "https://musicbrainz.org/ws/2/recording",
                        params={"query": q_str, "limit": 6, "fmt": "json"},
                        headers={"User-Agent": config.musicbrainz_user_agent, "Accept": "application/json"},
                    )
                    if mb_resp.status_code == 200:
                        mb_data = mb_resp.json()
                        recs_found = mb_data.get("recordings") or []
                        if recs_found:
                            break
                    elif mb_resp.status_code == 503:
                        mb_check["note"] = "MusicBrainz is temporarily rate-limiting; try again in a second."
                        break

            cands = []
            any_dur_match = False
            for rec in recs_found:
                ms = rec.get("length")
                dur_s = round(ms / 1000.0, 1) if ms else 0.0
                r_art = ", ".join(
                    (ac.get("name") or (ac.get("artist") or {}).get("name") or "").strip()
                    for ac in (rec.get("artist-credit") or [])
                    if isinstance(ac, dict)
                )
                diff = abs(dur_s - file_dur) if (dur_s > 0 and file_dur > 0) else None
                is_close = diff is not None and diff <= 12.0
                if is_close:
                    any_dur_match = True
                cands.append({
                    "artist": r_art or artist,
                    "title": rec.get("title") or title,
                    "duration_sec": dur_s,
                    "diff_sec": round(diff, 1) if diff is not None else None,
                    "matches_length": is_close,
                    "mb_recording_id": rec.get("id") or "",
                })
            mb_check["checked"] = True
            mb_check["official_candidates"] = cands
            if any(c["duration_sec"] > 0 for c in cands):
                mb_check["matches_duration"] = any_dur_match
                if any_dur_match:
                    mb_check["note"] = "Official MusicBrainz duration matches this file's length — this filename/tag is likely CORRECT."
                else:
                    mb_check["note"] = "Official MusicBrainz duration does NOT match this file's length — this file may be MISLABELED!"
        except Exception as exc:
            logger.debug("MusicBrainz duration verify error: %s", exc)

    return {
        "file_path": str(file_path),
        "file_name": file_path.name,
        "tagged_artist": artist,
        "tagged_title": title,
        "file_duration_sec": round(file_dur, 1),
        "acoustid_configured": bool(acoustid_key),
        "acoustid_error": acoustid_error,
        "acoustid_matches": acoustid_matches,
        "mb_check": mb_check,
    }


def fingerprint_audio_file(db: Session, file_path: Path, force: bool = False) -> Optional[str]:
    """Compute (or return cached) compact Chromaprint fingerprint for a single audio file."""
    if not file_path.exists() or not file_path.is_file() or not is_fpcalc_available():
        return None

    stat = file_path.stat()
    key = str(file_path)
    row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == key).first()

    if (
        not force
        and row is not None
        and row.audio_fingerprint
        and row.file_size == stat.st_size
        and abs(row.file_mtime - stat.st_mtime) < 1.0
    ):
        return row.audio_fingerprint

    fp_ints, duration_sec = compute_chromaprint_raw(file_path)
    if not fp_ints:
        return None
    blob = encode_fingerprint(fp_ints)

    if row is None:
        row = AudioAnalysisCache(
            file_path=key,
            file_size=stat.st_size,
            file_mtime=stat.st_mtime,
            duration_sec=duration_sec,
            audio_fingerprint=blob,
        )
        db.add(row)
    else:
        row.file_size = stat.st_size
        row.file_mtime = stat.st_mtime
        if not row.duration_sec and duration_sec:
            row.duration_sec = duration_sec
        row.audio_fingerprint = blob

    db.commit()
    return blob


# --- Background Multi-Threaded Fingerprint Scanner for Loose Tracks ---

_fp_lock = threading.Lock()
_fp_state: dict[str, Any] = {
    "running": False,
    "cancel_requested": False,
    "total": 0,
    "done": 0,
    "computed": 0,
    "cached": 0,
    "failed": 0,
    "current_track": "",
    "started_at": 0.0,
    "finished_at": 0.0,
    "message": "",
}


def get_fingerprint_job_status() -> dict[str, Any]:
    with _fp_lock:
        st = dict(_fp_state)
    st["fpcalc_available"] = is_fpcalc_available()
    return st


def cancel_fingerprint_job() -> dict[str, Any]:
    with _fp_lock:
        if _fp_state["running"]:
            _fp_state["cancel_requested"] = True
            _fp_state["message"] = "Cancelling fingerprint scan..."
    return get_fingerprint_job_status()


def start_loose_fingerprint_job(force: bool = False) -> dict[str, Any]:
    """Start a background multi-threaded Chromaprint scan across all Loose Tracks."""
    if not is_fpcalc_available():
        return {
            "ok": False,
            "message": "fpcalc (libchromaprint-tools) is not installed. Rebuild the Docker image to enable audio fingerprinting.",
            "status": get_fingerprint_job_status(),
        }

    with _fp_lock:
        if _fp_state["running"]:
            return {
                "ok": True,
                "already_running": True,
                "message": "Fingerprint scan is already running.",
                "status": dict(_fp_state),
            }
        _fp_state.update({
            "running": True,
            "cancel_requested": False,
            "total": 0,
            "done": 0,
            "computed": 0,
            "cached": 0,
            "failed": 0,
            "current_track": "Collecting audio files...",
            "started_at": time.time(),
            "finished_at": 0.0,
            "message": "Starting audio fingerprint scan...",
        })

    thread = threading.Thread(target=_run_loose_fingerprint_worker, args=(force,), daemon=True)
    thread.start()
    return {
        "ok": True,
        "already_running": False,
        "message": "Started background audio fingerprint scan.",
        "status": get_fingerprint_job_status(),
    }


def _compute_one_worker(path_str: str) -> tuple[str, int, float, float, str, str]:
    """Pure CPU/subprocess worker executed inside ThreadPoolExecutor (no SQLite access inside worker!)."""
    p = Path(path_str)
    try:
        st = p.stat()
        fp_ints, dur = compute_chromaprint_raw(p)
        blob = encode_fingerprint(fp_ints) if fp_ints else ""
        return (path_str, st.st_size, st.st_mtime, dur, blob, "")
    except Exception as exc:
        return (path_str, 0, 0.0, 0.0, "", str(exc))


def _run_loose_fingerprint_worker(force: bool) -> None:
    from app.services.importer import _collect_audio_files
    from app.services.loose_tracks import get_loose_tracks_dir

    db = SessionLocal()
    try:
        loose_dir = get_loose_tracks_dir(db)
        if not loose_dir.exists() or not loose_dir.is_dir():
            with _fp_lock:
                _fp_state["running"] = False
                _fp_state["finished_at"] = time.time()
                _fp_state["message"] = "Loose Tracks folder does not exist."
            return

        files = _collect_audio_files(loose_dir)
        existing_map = {row.file_path: row for row in db.query(AudioAnalysisCache).all()}

        to_compute: list[str] = []
        cached_count = 0

        for p in files:
            key = str(p)
            try:
                st = p.stat()
            except OSError:
                continue
            row = existing_map.get(key)
            if (
                not force
                and row is not None
                and row.audio_fingerprint
                and row.file_size == st.st_size
                and abs(row.file_mtime - st.st_mtime) < 1.0
            ):
                cached_count += 1
            else:
                to_compute.append(key)

        total = cached_count + len(to_compute)
        with _fp_lock:
            _fp_state["total"] = total
            _fp_state["done"] = cached_count
            _fp_state["cached"] = cached_count
            _fp_state["current_track"] = (
                f"{len(to_compute)} track(s) to fingerprint ({cached_count} already cached)"
                if to_compute
                else "All tracks already fingerprinted!"
            )

        if to_compute:
            pending_commits = 0
            max_w = max(4, min(8, (os.cpu_count() or 4) - 2))
            with ThreadPoolExecutor(max_workers=max_w) as pool:
                futures = {pool.submit(_compute_one_worker, p_str): p_str for p_str in to_compute}
                for fut in as_completed(futures):
                    with _fp_lock:
                        cancelled = _fp_state["cancel_requested"]
                    if cancelled:
                        for f in futures:
                            f.cancel()
                        break

                    path_str, fsize, fmtime, dur, blob, err = fut.result()
                    name = Path(path_str).name

                    if blob and not err:
                        row = existing_map.get(path_str)
                        if row is None:
                            row = AudioAnalysisCache(
                                file_path=path_str,
                                file_size=fsize,
                                file_mtime=fmtime,
                                duration_sec=dur,
                                audio_fingerprint=blob,
                            )
                            db.add(row)
                            existing_map[path_str] = row
                        else:
                            row.file_size = fsize
                            row.file_mtime = fmtime
                            if not row.duration_sec and dur:
                                row.duration_sec = dur
                            row.audio_fingerprint = blob
                        pending_commits += 1
                        with _fp_lock:
                            _fp_state["done"] += 1
                            _fp_state["computed"] += 1
                            _fp_state["current_track"] = name
                    else:
                        logger.debug("Fingerprint skipped for %s: %s", name, err)
                        with _fp_lock:
                            _fp_state["done"] += 1
                            _fp_state["failed"] += 1
                            _fp_state["current_track"] = name

                    if pending_commits >= 25:
                        db.commit()
                        pending_commits = 0

            if pending_commits > 0:
                db.commit()

        with _fp_lock:
            cancelled = _fp_state["cancel_requested"]
            computed = _fp_state["computed"]
            failed = _fp_state["failed"]
            _fp_state["running"] = False
            _fp_state["finished_at"] = time.time()
            _fp_state["current_track"] = ""
            _fp_state["message"] = (
                f"Cancelled ({computed} fingerprinted, {cached_count} cached)."
                if cancelled
                else f"Complete! {computed} newly fingerprinted, {cached_count} cached"
                + (f", {failed} failed" if failed else "")
                + "."
            )

        if computed > 0:
            db.add(
                HistoryEvent(
                    event_type="refreshed",
                    title=f"Fingerprinted {computed} Loose Track(s)",
                    details=f"Total fingerprinted: {computed + cached_count} / {total}",
                )
            )
            db.commit()
    except Exception as exc:
        logger.exception("Loose tracks fingerprint scan failed: %s", exc)
        with _fp_lock:
            _fp_state["running"] = False
            _fp_state["finished_at"] = time.time()
            _fp_state["message"] = f"Error: {exc}"
    finally:
        db.close()
