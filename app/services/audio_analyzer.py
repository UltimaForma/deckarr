"""Audio DSP analyzer: 640-pt waveform, electronic BPM, Camelot Key, Fake-FLAC transcode detector, and tag writer."""

import array
import json
import logging
import math
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any, Optional

from mutagen import File as MutagenFile
from mutagen.flac import FLAC
from mutagen.id3 import ID3, TBPM, TKEY
from mutagen.mp4 import MP4
from sqlalchemy.orm import Session

from app.models import AudioAnalysisCache
from app.services.dj_cues import snap_segments_to_downbeats

logger = logging.getLogger(__name__)

SAMPLE_RATE = 8000
HOP_SAMPLES = 80          # 10 ms per frame -> 100 onset frames/sec
FRAMES_PER_SEC = SAMPLE_RATE / HOP_SAMPLES
WAVEFORM_BARS = 640       # High-res symmetric Plexamp/Rekordbox-style waveform density
LOSSLESS_EXTENSIONS = {".flac", ".wav", ".alac", ".aiff"}

# Krumhansl-Schmuckler key profiles (C=0 .. B=11)
_MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
_MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]

_PITCH_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]

# Standard Camelot Wheel mapping
_CAMELOT_MAJOR = {
    "C": "8B", "Db": "3B", "D": "10B", "Eb": "5B", "E": "12B", "F": "7B",
    "Gb": "2B", "G": "9B", "Ab": "4B", "A": "11B", "Bb": "6B", "B": "1B",
}
_CAMELOT_MINOR = {
    "C": "5A", "Db": "12A", "D": "7A", "Eb": "2A", "E": "9A", "F": "4A",
    "Gb": "11A", "G": "6A", "Ab": "1A", "A": "8A", "Bb": "3A", "B": "10A",
}

_ASTATS_RMS_RE = re.compile(r"RMS level dB:\s*([-\d\.inf]+)", re.IGNORECASE)


def read_bpm_tag(file_path: Path) -> Optional[float]:
    try:
        audio = MutagenFile(str(file_path), easy=True)
        if audio is not None and "bpm" in audio:
            raw = str(audio["bpm"][0]).strip().replace(",", ".")
            val = float(raw)
            if 40.0 <= val <= 260.0:
                return round(val, 1)
    except Exception:
        pass
    return None


def get_cached_or_tag_bpm(db: Session, file_path: Path) -> tuple[Optional[float], str]:
    key = str(file_path)
    row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == key).first()
    if row is not None and row.bpm is not None:
        return row.bpm, row.bpm_source
    tag_bpm = read_bpm_tag(file_path)
    if tag_bpm is not None:
        return tag_bpm, "tag"
    return None, ""


def get_cached_analysis_summary(db: Session, file_path: Path) -> dict[str, Any]:
    """Fast non-blocking SQLite lookup for BPM, Camelot Key, and Transcode status."""
    key = str(file_path)
    row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == key).first()
    if row is not None:
        return {
            "bpm": row.bpm,
            "bpm_source": row.bpm_source or "",
            "musical_key": row.musical_key or "",
            "camelot_key": row.camelot_key or "",
            "energy_score": row.energy_score,
            "is_transcode": row.is_transcode,
            "cutoff_khz": row.cutoff_khz,
        }
    tag_bpm = read_bpm_tag(file_path)
    return {
        "bpm": tag_bpm,
        "bpm_source": "tag" if tag_bpm is not None else "",
        "musical_key": "",
        "camelot_key": "",
        "energy_score": None,
        "is_transcode": None,
        "cutoff_khz": None,
    }


def write_bpm_key_tags(file_path: Path, bpm: Optional[float], camelot_key: str = "") -> bool:
    """Permanently write measured BPM and Camelot Key (INITIALKEY/TKEY) into audio file tags."""
    if bpm is None and not camelot_key:
        return False
    ext = file_path.suffix.lower()
    bpm_str = str(int(round(bpm))) if bpm is not None else ""
    try:
        if ext == ".flac":
            audio = FLAC(str(file_path))
            if bpm_str:
                audio["BPM"] = [bpm_str]
            if camelot_key:
                audio["INITIALKEY"] = [camelot_key]
            audio.save()
            return True
        if ext == ".mp3":
            try:
                tags = ID3(str(file_path))
            except Exception:
                tags = ID3()
            if bpm_str:
                tags.delall("TBPM")
                tags.add(TBPM(encoding=3, text=[bpm_str]))
            if camelot_key:
                tags.delall("TKEY")
                tags.add(TKEY(encoding=3, text=[camelot_key]))
            tags.save(str(file_path))
            return True
        if ext in {".m4a", ".alac"}:
            mp4 = MP4(str(file_path))
            if bpm is not None:
                mp4["tmpo"] = [int(round(bpm))]
            if camelot_key:
                mp4["----:com.apple.iTunes:initialkey"] = [camelot_key.encode("utf-8")]
            mp4.save()
            return True
    except Exception as exc:
        logger.warning("Failed writing BPM/Key tags to %s: %s", file_path.name, exc)
    return False


def read_replaygain_tag(file_path: Path) -> Optional[float]:
    """Read existing REPLAYGAIN_TRACK_GAIN tag (in dB) from FLAC / MP3 / M4A if present."""
    try:
        audio = MutagenFile(str(file_path))
        if audio is None:
            return None
        raw = None
        ext = file_path.suffix.lower()
        if ext == ".flac":
            for k in ("replaygain_track_gain", "REPLAYGAIN_TRACK_GAIN"):
                if k in audio and audio[k]:
                    raw = str(audio[k][0])
                    break
        elif ext == ".mp3" and audio.tags is not None:
            for k in audio.tags.keys():
                if "replaygain_track_gain" in k.lower():
                    frame = audio.tags[k]
                    raw = str(frame.text[0]) if getattr(frame, "text", None) else str(frame)
                    break
        elif ext in {".m4a", ".mp4", ".alac"}:
            val = audio.get("----:com.apple.iTunes:replaygain_track_gain")
            if val:
                raw = val[0].decode("utf-8", errors="ignore") if isinstance(val[0], (bytes, bytearray)) else str(val[0])
        if raw:
            m = re.search(r"([+-]?\d+(?:\.\d+)?)", raw)
            if m:
                val_f = float(m.group(1))
                if -24.0 <= val_f <= 24.0:
                    return round(val_f, 2)
    except Exception:
        pass
    return None


def _compute_loudness_and_replaygain(samples: array.array, tag_rg_db: Optional[float] = None) -> tuple[float, float, float]:
    """
    Compute integrated gated loudness (approx EBU R128 LUFS), true peak (dBFS),
    and ReplayGain adjustment (targeting -14.0 LUFS for modern streaming/DJ playback).
    If a file already has a REPLAYGAIN_TRACK_GAIN tag (referenced to -18 LUFS), respect it!
    """
    n = len(samples)
    if n < SAMPLE_RATE:
        return -14.0, 0.0, -1.0

    # Compute 400ms block RMS powers (EBU R128 momentary gating window) + sample peak
    block_size = int(0.4 * SAMPLE_RATE)
    peak_abs = 1
    block_powers: list[float] = []
    stride = 2
    for start in range(0, n - block_size + 1, block_size):
        sq = 0.0
        cnt = 0
        for i in range(start, start + block_size, stride):
            v = samples[i]
            av = -v if v < 0 else v
            if av > peak_abs:
                peak_abs = av
            nv = v / 32768.0
            sq += nv * nv
            cnt += 1
        if cnt > 0:
            pwr = sq / cnt
            if pwr > 1e-7:  # Absolute gate (~ -70 dBFS)
                block_powers.append(pwr)

    true_peak_db = round(20.0 * math.log10(max(1e-5, peak_abs / 32768.0)), 2)

    if not block_powers:
        return -14.0, 0.0, true_peak_db

    # EBU R128 relative gate (-10 dB below ungated mean power)
    ungated_mean = sum(block_powers) / len(block_powers)
    rel_thresh = ungated_mean * 0.1  # -10 dB
    gated = [p for p in block_powers if p >= rel_thresh]
    mean_pwr = (sum(gated) / len(gated)) if gated else ungated_mean

    # K-weighting calibration offset (-0.7 dB for mono 8kHz -> LUFS)
    loudness_lufs = round(-0.691 + 10.0 * math.log10(max(1e-9, mean_pwr)), 2)

    if tag_rg_db is not None:
        # Standard ReplayGain tags target -18 LUFS -> convert to -14 LUFS target (+4.0 dB)
        rg_target_14 = round(max(-12.0, min(10.0, tag_rg_db + 4.0)), 2)
        inferred_lufs = round(-18.0 - tag_rg_db, 2)
        return inferred_lufs, rg_target_14, true_peak_db

    rg_db = round(max(-12.0, min(10.0, -14.0 - loudness_lufs)), 2)
    return loudness_lufs, rg_db, true_peak_db


def _compute_kick_bar_energies(
    samples: array.array,
    duration_sec: float,
    bar_sec: float = 1.8,
) -> list[float]:
    """
    Fast low-frequency kick-transient energy per ~1.8s bar across the entire track.
    Distinguishes real 4/4 kick-drum sections (intro/outro beats) from beatless ambient pads.
    """
    total = len(samples)
    if total < SAMPLE_RATE * 10:
        return []
    num_bars = max(4, int(duration_sec / bar_sec))
    bar_len = max(1, total // num_bars)
    # 1-pole lowpass (~130 Hz @ 4kHz subsampled stride=2) to isolate kick thump
    alpha = 0.20
    hop = 80  # 20ms at stride=2 (4000 Hz)
    scores: list[float] = []
    for b in range(num_bars):
        s0 = b * bar_len
        s1 = min(total, s0 + bar_len)
        lp = 0.0
        prev_e = 0.0
        flux_sum = 0.0
        rms_sum = 0.0
        frames = 0
        i = s0
        while i + hop * 2 <= s1:
            e = 0.0
            for j in range(i, i + hop * 2, 2):
                lp += alpha * (samples[j] - lp)
                e += lp * lp
            cur_e = math.sqrt(e / hop)
            diff = cur_e - prev_e
            if diff > 0:
                flux_sum += diff
            rms_sum += cur_e
            prev_e = cur_e
            frames += 1
            i += hop * 2
        if frames > 0:
            # Combine kick transient punch (flux) with low-end body (rms)
            scores.append((flux_sum / frames) * 1.4 + (rms_sum / frames) * 0.45)
        else:
            scores.append(0.0)
    return scores


def compute_energy_score(
    bpm: Optional[float] = None,
    loudness_lufs: Optional[float] = None,
    peaks: Optional[list[float]] = None,
    kick_bars: Optional[list[float]] = None,
    segments: Optional[list[dict[str, Any]]] = None,
) -> Optional[int]:
    """
    Compute a Mixed In Key-style electronic music Energy Score on a 1..10 scale:
      1-3: Ambient / Chillout / Deep Afterhours
      4-5: Warm-Up / Deep House / Melodic Progressive
      6-7: Driving Progressive / Classic Trance / Club Groove
      8-9: Peak-Time / Uplifting Trance / Energetic Techno
      10 : Full-Throttle / Relentless Peak-Time Banger
    Works both with live PCM kick-bar energies AND purely from cached SQLite analysis fields.
    """
    if bpm is None and loudness_lufs is None and not peaks:
        return None

    # 1) Tempo / Rhythmic Drive (0.0 .. 3.2 pts)
    if bpm is not None and 40.0 <= bpm <= 240.0:
        eff_bpm = float(bpm)
        if eff_bpm < 85.0:
            eff_bpm *= 2.0
        elif eff_bpm > 175.0:
            eff_bpm *= 0.5
        if eff_bpm <= 100.0:
            bpm_pts = 0.35
        elif eff_bpm <= 122.0:
            bpm_pts = 0.35 + ((eff_bpm - 100.0) / 22.0) * 1.35
        elif eff_bpm <= 134.0:
            bpm_pts = 1.70 + ((eff_bpm - 122.0) / 12.0) * 0.95
        elif eff_bpm <= 144.0:
            bpm_pts = 2.65 + ((eff_bpm - 134.0) / 10.0) * 0.55
        else:
            bpm_pts = 3.20
    else:
        bpm_pts = 1.60

    # 2) Perceived Loudness & Mastering Density (0.0 .. 2.6 pts)
    if loudness_lufs is not None and -40.0 <= loudness_lufs <= 0.0:
        # Map -20 LUFS -> 0.20, -14 LUFS -> 1.15, -9.5 LUFS -> 2.10, -6.5 LUFS -> 2.60
        lufs_norm = max(0.0, min(1.0, (float(loudness_lufs) + 20.5) / 14.0))
        lufs_pts = 0.20 + lufs_norm * 2.40
    else:
        lufs_pts = 1.30

    # 3) Waveform Envelope Density & Sustained Club Drive (0.0 .. 2.4 pts)
    # Inspect core body (15%..85%) so long DJ intro/outro beats don't pull down peak-time tracks
    wave_pts = 1.20
    rhythm_fallback_pts = 0.90
    if peaks and len(peaks) >= 16:
        n = len(peaks)
        body = [max(0.0, min(1.0, float(v))) for v in peaks[int(n * 0.15) : max(int(n * 0.15) + 4, int(n * 0.85))]]
        sb = sorted(body)
        bn = len(sb)
        mean_b = sum(body) / bn
        p85 = sb[min(bn - 1, int(bn * 0.85))]
        p30 = sb[min(bn - 1, int(bn * 0.30))]
        high_ratio = sum(1 for v in body if v >= 0.65) / bn
        wave_raw = (
            max(0.0, min(1.0, (mean_b - 0.22) / 0.56)) * 0.42
            + max(0.0, min(1.0, (p85 - 0.38) / 0.56)) * 0.33
            + max(0.0, min(1.0, high_ratio / 0.78)) * 0.25
        )
        wave_pts = 0.20 + wave_raw * 2.20

        # Rhythmic transient activity from frame-to-frame peak variation + dynamic punch
        diffs = [abs(body[i] - body[i - 1]) for i in range(1, bn)]
        avg_diff = sum(diffs) / max(1, len(diffs))
        contrast = max(0.0, p85 - p30)
        rhythm_fallback_pts = 0.20 + max(0.0, min(1.0, avg_diff / 0.22)) * 0.90 + max(0.0, min(1.0, contrast / 0.55)) * 0.45

    # 4) Kick-Drum Punch / Drop Structure (0.0 .. 1.8 pts)
    rhythm_pts = rhythm_fallback_pts
    if kick_bars and len(kick_bars) >= 8:
        kn = len(kick_bars)
        k_body = kick_bars[int(kn * 0.15) : max(int(kn * 0.15) + 4, int(kn * 0.85))]
        k_sorted = sorted(k_body)
        k_ref = k_sorted[min(len(k_sorted) - 1, int(len(k_sorted) * 0.75))] if k_sorted else 0.0
        if k_ref > 1e-3:
            active_ratio = sum(1 for k in k_body if k >= k_ref * 0.45) / len(k_body)
            punch_norm = max(0.0, min(1.0, math.log10(max(1.0, k_ref)) / 3.9))
            rhythm_pts = 0.25 + active_ratio * 0.85 + punch_norm * 0.70
    elif segments:
        total_seg_dur = 0.0
        drop_dur = 0.0
        for s in segments:
            if not isinstance(s, dict):
                continue
            sd = max(0.0, float(s.get("end") or 0.0) - float(s.get("start") or 0.0))
            total_seg_dur += sd
            lbl = str(s.get("label") or "").lower()
            if lbl in ("chorus", "drop", "inst", "solo"):
                drop_dur += sd
            elif lbl in ("verse", "groove", "bridge", "buildup"):
                drop_dur += sd * 0.55
        if total_seg_dur > 10.0:
            drop_share = max(0.0, min(1.0, drop_dur / total_seg_dur))
            rhythm_pts = min(1.80, rhythm_fallback_pts * 0.55 + drop_share * 1.15)

    total = bpm_pts + lufs_pts + wave_pts + min(1.80, rhythm_pts)
    # Map calibrated 0.8..9.9 sum cleanly onto 1..10 integer scale
    scaled = 1.0 + ((total - 1.2) / 8.3) * 9.0
    return max(1, min(10, int(round(scaled))))


def backfill_missing_energy_scores(db: Session) -> int:
    """
    Fast SQLite-only startup backfill: populate energy_score (1..10) for all already-analyzed
    AudioAnalysisCache rows without reading any audio files from disk.
    """
    rows = (
        db.query(AudioAnalysisCache)
        .filter(AudioAnalysisCache.energy_score.is_(None))
        .all()
    )
    if not rows:
        return 0
    updated = 0
    for row in rows:
        try:
            peaks = json.loads(row.peaks_json) if row.peaks_json and row.peaks_json != "[]" else None
        except Exception:
            peaks = None
        try:
            segs = json.loads(row.segments_json) if row.segments_json and row.segments_json != "[]" else None
        except Exception:
            segs = None
        score = compute_energy_score(
            bpm=row.bpm,
            loudness_lufs=row.loudness_lufs,
            peaks=peaks,
            segments=segs,
        )
        if score is not None:
            row.energy_score = score
            updated += 1
    if updated > 0:
        db.commit()
        logger.info("Backfilled Energy Score (1-10) for %d cached audio track(s).", updated)
    return updated


def _compute_dj_mix_points(
    peaks: list[float],
    duration_sec: float,
    bpm: Optional[float],
    beat_offset_sec: Optional[float],
    samples: Optional[array.array] = None,
) -> tuple[float, float]:
    """
    Detect smart Trance/Electronic DJ Mix-In and Mix-Out phrase cue points where a real
    rhythmic kick drum is active (avoiding beatless ambient intros/outros!),
    snapped cleanly to the track's beatgrid!
    """
    if duration_sec <= 20.0 or not peaks:
        return 0.0, max(0.0, round(duration_sec - 4.0, 2))

    n = len(peaks)
    sec_per_bar = duration_sec / n
    beat_period = (60.0 / bpm) if (bpm and 80.0 <= bpm <= 185.0) else 0.44
    bar_4beat = beat_period * 4.0
    phrase_32_sec = 32.0 * beat_period  # ~14s at 136 BPM
    phrase_64_sec = 64.0 * beat_period  # ~28s at 136 BPM

    # Find audible end (ignoring trailing silence)
    audible_end_idx = n - 1
    while audible_end_idx > int(n * 0.65) and peaks[audible_end_idx] < 0.05:
        audible_end_idx -= 1
    audible_end_sec = min(duration_sec, (audible_end_idx + 1) * sec_per_bar)

    mix_in = 0.0
    mix_out = max(15.0, audible_end_sec - max(18.0, min(34.0, phrase_64_sec * 0.75)))

    # Use real low-frequency kick-transient detection when PCM samples are available!
    kick_bars = _compute_kick_bar_energies(samples, duration_sec, bar_sec=bar_4beat) if samples is not None else []
    if len(kick_bars) >= 12:
        kb_n = len(kick_bars)
        kb_dur = duration_sec / kb_n
        # Compute robust reference kick strength from middle body (20%..80%)
        body = sorted(kick_bars[int(kb_n * 0.2) : max(int(kb_n * 0.2) + 1, int(kb_n * 0.8))])
        ref_kick = body[int(len(body) * 0.70)] if body else 0.0

        if ref_kick > 1e-3:
            # 1) Mix-In: first bar within first 35% where real kick drum is pumping (>= 32% of body kick)
            # Require 2 consecutive bars so a single intro boom/cymbal doesn't false-trigger
            in_limit = min(kb_n - 2, int(kb_n * 0.35))
            found_in = False
            for i in range(in_limit):
                if kick_bars[i] >= ref_kick * 0.32 and kick_bars[i + 1] >= ref_kick * 0.30:
                    mix_in = i * kb_dur
                    found_in = True
                    break
            if not found_in:
                # Fallback to first audible bar in peaks
                for i in range(min(n - 1, int(n * 0.20))):
                    if peaks[i] >= 0.22:
                        mix_in = i * sec_per_bar
                        break

            # 2) Mix-Out: scan backwards from end to find LAST bar where real kick is still active (>= 30% of body kick),
            # then back up by ~32 beats (~14s) so Track A's kick STILL pumps cleanly throughout the entire DJ transition!
            last_kick_bar = kb_n - 1
            for i in range(kb_n - 1, int(kb_n * 0.45), -1):
                if kick_bars[i] >= ref_kick * 0.30 and (i == 0 or kick_bars[i - 1] >= ref_kick * 0.26):
                    last_kick_bar = i
                    break
            last_kick_sec = min(audible_end_sec, (last_kick_bar + 1) * kb_dur)
            # Back up by 32 beats (or 16 beats for short tracks) from where the beat actually stops!
            lead_out = phrase_32_sec if duration_sec >= 150.0 else (16.0 * beat_period)
            cand_out = last_kick_sec - lead_out
            if cand_out > mix_in + phrase_32_sec:
                mix_out = cand_out
    else:
        # Fallback if samples weren't provided
        max_in_idx = min(n - 1, int(n * 0.18))
        for i in range(max_in_idx):
            if peaks[i] >= 0.22:
                mix_in = i * sec_per_bar
                break

        search_start_sec = max(mix_in + 20.0, audible_end_sec - 65.0)
        search_end_sec = max(search_start_sec + 4.0, audible_end_sec - 16.0)
        s_idx = max(0, min(n - 1, int(search_start_sec / sec_per_bar)))
        e_idx = max(s_idx + 1, min(n - 1, int(search_end_sec / sec_per_bar)))
        for i in range(e_idx, s_idx, -1):
            win_avg = sum(peaks[max(0, i - 3) : min(n, i + 4)]) / 7.0
            if win_avg >= 0.56:
                cand_out = min(audible_end_sec - 16.0, (i + 1) * sec_per_bar)
                if cand_out > mix_in + 15.0:
                    mix_out = cand_out
                break

    # Snap both Mix-In and Mix-Out to the track's exact beatgrid downbeat!
    if bpm and 80.0 <= bpm <= 185.0 and beat_offset_sec is not None:
        bp = 60.0 / bpm
        in_beats = round((mix_in - beat_offset_sec) / bp)
        mix_in = max(0.0, beat_offset_sec + max(0, in_beats) * bp)
        out_beats = round((mix_out - beat_offset_sec) / bp)
        mix_out = max(mix_in + phrase_32_sec, min(audible_end_sec - 8.0, beat_offset_sec + out_beats * bp))

    return round(mix_in, 3), round(mix_out, 3)


def analyze_audio_file(db: Session, file_path: Path, force: bool = False) -> dict[str, Any]:
    """
    Compute (or return cached) 640-point waveform peaks, BPM, Beatgrid phase,
    DJ Mix-In / Mix-Out cues, Camelot Key, LUFS ReplayGain, and Fake-FLAC verification.
    """
    if not file_path.exists() or not file_path.is_file():
        raise FileNotFoundError(f"Audio file not found: {file_path}")

    stat = file_path.stat()
    key = str(file_path)
    is_lossless_file = file_path.suffix.lower() in LOSSLESS_EXTENSIONS

    if not force:
        cached = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == key).first()
        if (
            cached is not None
            and cached.file_size == stat.st_size
            and abs(cached.file_mtime - stat.st_mtime) < 1.0
            and cached.peaks_json
            and cached.peaks_json != "[]"
            and cached.camelot_key
            and cached.replaygain_db is not None
            and cached.mix_out_sec is not None
            and (not is_lossless_file or cached.is_transcode is not None)
        ):
            cached_peaks = json.loads(cached.peaks_json)
            if len(cached_peaks) >= WAVEFORM_BARS:
                try:
                    cached_segments = json.loads(cached.segments_json or "[]")
                except Exception:
                    cached_segments = []
                try:
                    cached_downbeats = json.loads(cached.downbeats_json or "[]")
                except Exception:
                    cached_downbeats = []
                cached_segments = snap_segments_to_downbeats(cached_segments, cached_downbeats, bpm=cached.bpm)
                energy_val = cached.energy_score
                if energy_val is None:
                    energy_val = compute_energy_score(
                        bpm=cached.bpm,
                        loudness_lufs=cached.loudness_lufs,
                        peaks=cached_peaks,
                        segments=cached_segments,
                    )
                    if energy_val is not None:
                        cached.energy_score = energy_val
                        db.commit()
                return {
                    "file_path": key,
                    "duration_sec": cached.duration_sec,
                    "bpm": cached.bpm,
                    "bpm_source": cached.bpm_source,
                    "musical_key": cached.musical_key,
                    "camelot_key": cached.camelot_key,
                    "energy_score": energy_val,
                    "is_transcode": cached.is_transcode,
                    "cutoff_khz": cached.cutoff_khz,
                    "loudness_lufs": cached.loudness_lufs,
                    "replaygain_db": cached.replaygain_db,
                    "true_peak_db": cached.true_peak_db,
                    "beat_offset_sec": cached.beat_offset_sec,
                    "mix_in_sec": cached.mix_in_sec,
                    "mix_out_sec": cached.mix_out_sec,
                    "segments": cached_segments,
                    "downbeats": cached_downbeats,
                    "cue_source": cached.cue_source or "heuristic",
                    "ai_analyzed": bool(cached.ai_analyzed),
                    "peaks": cached_peaks,
                    "cached": True,
                }

    tag_bpm = read_bpm_tag(file_path)
    tag_rg = read_replaygain_tag(file_path)
    duration_sec = 0.0
    try:
        m = MutagenFile(str(file_path))
        if m is not None and getattr(m, "info", None) is not None:
            duration_sec = round(float(getattr(m.info, "length", 0.0) or 0.0), 1)
    except Exception:
        pass

    peaks: list[float] = []
    measured_bpm: Optional[float] = None
    musical_key = ""
    camelot_key = ""
    is_transcode: Optional[bool] = None
    cutoff_khz: Optional[float] = None
    loudness_lufs: Optional[float] = None
    replaygain_db: Optional[float] = None
    true_peak_db: Optional[float] = None
    energy_score: Optional[int] = None
    beat_offset_sec: Optional[float] = None
    mix_in_sec: Optional[float] = None
    mix_out_sec: Optional[float] = None

    if shutil.which("ffmpeg"):
        try:
            ff = _analyze_via_ffmpeg(file_path, tag_rg_db=tag_rg)
            peaks = ff["peaks"]
            measured_bpm = ff["bpm"]
            musical_key = ff["musical_key"]
            camelot_key = ff["camelot_key"]
            loudness_lufs = ff["loudness_lufs"]
            replaygain_db = ff["replaygain_db"]
            true_peak_db = ff["true_peak_db"]
            energy_score = ff.get("energy_score")
            beat_offset_sec = ff["beat_offset_sec"]
            mix_in_sec = ff["mix_in_sec"]
            mix_out_sec = ff["mix_out_sec"]
            if ff["duration_sec"] > 0 and duration_sec <= 0:
                duration_sec = round(ff["duration_sec"], 1)
        except Exception as exc:
            logger.warning("ffmpeg audio analysis failed for %s: %s", file_path.name, exc)

        if is_lossless_file:
            try:
                is_transcode, cutoff_khz = _detect_lossless_transcode(file_path, duration_sec)
            except Exception as exc:
                logger.debug("Transcode probe failed for %s: %s", file_path.name, exc)

    if not peaks:
        peaks = [0.35] * WAVEFORM_BARS

    if measured_bpm is not None:
        final_bpm = measured_bpm
        bpm_source = "measured"
    elif tag_bpm is not None:
        final_bpm = tag_bpm
        bpm_source = "tag"
    else:
        final_bpm = None
        bpm_source = ""

    row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == key).first()
    if row is None:
        row = AudioAnalysisCache(file_path=key)
        db.add(row)
    row.file_size = stat.st_size
    row.file_mtime = stat.st_mtime
    row.duration_sec = duration_sec
    if not row.ai_analyzed or force:
        row.bpm = final_bpm
        row.bpm_source = bpm_source
        row.beat_offset_sec = beat_offset_sec
    row.musical_key = musical_key
    row.camelot_key = camelot_key
    row.is_transcode = is_transcode
    row.cutoff_khz = cutoff_khz
    row.loudness_lufs = loudness_lufs
    row.replaygain_db = replaygain_db
    row.true_peak_db = true_peak_db
    if energy_score is None:
        energy_score = compute_energy_score(bpm=row.bpm, loudness_lufs=loudness_lufs, peaks=peaks)
    row.energy_score = energy_score

    # Respect user manual cues & existing AI cues; otherwise check embedded DJ tags (Serato/Mixed In Key) first!
    if row.cue_source != "manual" and (not row.ai_analyzed or force):
        from app.services.dj_cues import read_dj_cue_tags
        dj_tag = read_dj_cue_tags(file_path, duration_sec=duration_sec)
        if dj_tag:
            row.mix_in_sec = dj_tag["mix_in_sec"] if dj_tag.get("mix_in_sec") is not None else mix_in_sec
            row.mix_out_sec = dj_tag["mix_out_sec"] if dj_tag.get("mix_out_sec") is not None else mix_out_sec
            row.cue_source = "dj_tag"
        else:
            row.mix_in_sec = mix_in_sec
            row.mix_out_sec = mix_out_sec
            row.cue_source = "heuristic"

    row.peaks_json = json.dumps(peaks)
    db.commit()

    try:
        segs_out = json.loads(row.segments_json or "[]")
    except Exception:
        segs_out = []
    try:
        dbs_out = json.loads(row.downbeats_json or "[]")
    except Exception:
        dbs_out = []
    segs_out = snap_segments_to_downbeats(segs_out, dbs_out, bpm=row.bpm)

    return {
        "file_path": key,
        "duration_sec": duration_sec,
        "bpm": row.bpm,
        "bpm_source": row.bpm_source,
        "musical_key": musical_key,
        "camelot_key": camelot_key,
        "energy_score": row.energy_score,
        "is_transcode": is_transcode,
        "cutoff_khz": cutoff_khz,
        "loudness_lufs": loudness_lufs,
        "replaygain_db": replaygain_db,
        "true_peak_db": true_peak_db,
        "beat_offset_sec": row.beat_offset_sec,
        "mix_in_sec": row.mix_in_sec,
        "mix_out_sec": row.mix_out_sec,
        "segments": segs_out,
        "downbeats": dbs_out,
        "cue_source": row.cue_source or "heuristic",
        "ai_analyzed": bool(row.ai_analyzed),
        "peaks": peaks,
        "cached": False,
    }


def _analyze_via_ffmpeg(file_path: Path, tag_rg_db: Optional[float] = None) -> dict[str, Any]:
    cmd = [
        "ffmpeg",
        "-v", "error",
        "-i", str(file_path),
        "-vn",
        "-ac", "1",
        "-ar", str(SAMPLE_RATE),
        "-f", "s16le",
        "-",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45, check=True)
    raw_bytes = proc.stdout
    if len(raw_bytes) % 2 == 1:
        raw_bytes = raw_bytes[:-1]

    samples = array.array("h")
    samples.frombytes(raw_bytes)
    total_samples = len(samples)
    if total_samples < SAMPLE_RATE:
        dur = total_samples / SAMPLE_RATE
        return {
            "peaks": [0.25] * WAVEFORM_BARS,
            "bpm": None,
            "musical_key": "",
            "camelot_key": "",
            "duration_sec": dur,
            "loudness_lufs": -14.0,
            "replaygain_db": 0.0,
            "true_peak_db": -1.0,
            "beat_offset_sec": 0.0,
            "mix_in_sec": 0.0,
            "mix_out_sec": max(0.0, dur - 2.0),
        }

    duration_sec = total_samples / SAMPLE_RATE
    peaks = _compute_waveform_peaks(samples, WAVEFORM_BARS)
    loudness_lufs, replaygain_db, true_peak_db = _compute_loudness_and_replaygain(samples, tag_rg_db=tag_rg_db)

    win_samples = min(total_samples, 60 * SAMPLE_RATE)
    if total_samples > 75 * SAMPLE_RATE:
        start_idx = int(total_samples * 0.25)
        if start_idx + win_samples > total_samples:
            start_idx = max(0, total_samples - win_samples)
    else:
        start_idx = 0

    window_start_sec = start_idx / SAMPLE_RATE
    window = samples[start_idx : start_idx + win_samples]
    bpm, beat_offset_sec = _estimate_electronic_bpm_and_phase(window, window_start_sec)
    musical_key, camelot_key = _estimate_musical_key(window)
    mix_in_sec, mix_out_sec = _compute_dj_mix_points(peaks, duration_sec, bpm, beat_offset_sec, samples=samples)
    beat_period = (60.0 / bpm) if (bpm and 80.0 <= bpm <= 185.0) else 0.44
    kick_bars = _compute_kick_bar_energies(samples, duration_sec, bar_sec=beat_period * 4.0)
    energy_score = compute_energy_score(
        bpm=bpm,
        loudness_lufs=loudness_lufs,
        peaks=peaks,
        kick_bars=kick_bars,
    )
    return {
        "peaks": peaks,
        "bpm": bpm,
        "musical_key": musical_key,
        "camelot_key": camelot_key,
        "duration_sec": duration_sec,
        "loudness_lufs": loudness_lufs,
        "replaygain_db": replaygain_db,
        "true_peak_db": true_peak_db,
        "energy_score": energy_score,
        "beat_offset_sec": beat_offset_sec,
        "mix_in_sec": mix_in_sec,
        "mix_out_sec": mix_out_sec,
    }


def _compute_waveform_peaks(samples: array.array, num_bars: int) -> list[float]:
    n = len(samples)
    bin_size = max(1, n // num_bars)
    raw_vals: list[float] = []

    stride = max(1, bin_size // 128)
    for b in range(num_bars):
        start = b * bin_size
        end = min(n, start + bin_size)
        if start >= end:
            raw_vals.append(0.0)
            continue
        sq_sum = 0.0
        peak = 0
        count = 0
        for i in range(start, end, stride):
            v = abs(samples[i])
            if v > peak:
                peak = v
            sq_sum += v * v
            count += 1
        rms = math.sqrt(sq_sum / max(1, count))
        raw_vals.append(0.80 * peak + 0.20 * rms)

    max_val = max(raw_vals) if raw_vals else 1.0
    if max_val <= 0:
        return [0.04] * num_bars

    return [round(max(0.025, min(1.0, (v / max_val) ** 0.92)), 3) for v in raw_vals]


def _estimate_electronic_bpm(window: array.array) -> Optional[float]:
    n = len(window)
    if n < 8 * SAMPLE_RATE:
        return None

    alpha = 0.13
    lp = 0.0
    energies: list[float] = []
    num_frames = n // HOP_SAMPLES
    for f in range(num_frames):
        base = f * HOP_SAMPLES
        e = 0.0
        for i in range(base, base + HOP_SAMPLES):
            lp += alpha * (window[i] - lp)
            e += lp * lp
        energies.append(math.sqrt(e / HOP_SAMPLES))

    if len(energies) < 300:
        return None

    flux = [0.0] * len(energies)
    for i in range(1, len(energies)):
        diff = energies[i] - energies[i - 1]
        if diff > 0:
            flux[i] = diff

    onset = [0.0] * len(flux)
    win_half = 15
    running_sum = sum(flux[: win_half * 2 + 1])
    for i in range(win_half, len(flux) - win_half):
        local_avg = running_sum / (win_half * 2 + 1)
        val = flux[i] - local_avg
        if val > 0:
            onset[i] = val
        if i + win_half + 1 < len(flux):
            running_sum += flux[i + win_half + 1] - flux[i - win_half]

    if sum(onset) <= 0:
        return None

    m = len(onset)
    max_lag = min(250, m // 3)
    ac = [0.0] * (max_lag + 1)
    for lag in range(18, max_lag + 1):
        s = 0.0
        limit = m - lag
        for i in range(limit):
            v = onset[i]
            if v > 0:
                s += v * onset[i + lag]
        ac[lag] = s / limit

    def _ac_interp(lag_f: float) -> float:
        lo = int(lag_f)
        if lo < 18 or lo + 1 > max_lag:
            return 0.0
        frac = lag_f - lo
        return ac[lo] * (1.0 - frac) + ac[lo + 1] * frac

    best_bpm = 132.0
    best_score = -1.0
    steps = int((165.0 - 100.0) / 0.25)
    for k in range(steps + 1):
        bpm = 100.0 + k * 0.25
        lag = (FRAMES_PER_SEC * 60.0) / bpm
        score = (
            1.00 * _ac_interp(lag)
            + 0.75 * _ac_interp(lag * 2.0)
            + 0.50 * _ac_interp(lag * 4.0)
            + 0.25 * _ac_interp(lag * 0.5)
        )
        prior = 1.0 + 0.06 * math.exp(-0.5 * ((bpm - 134.0) / 18.0) ** 2)
        weighted = score * prior
        if weighted > best_score:
            best_score = weighted
            best_bpm = bpm

    if best_score <= 0:
        return None

    nearest = round(best_bpm)
    if abs(best_bpm - nearest) <= 0.3:
        return float(nearest)
    return round(best_bpm, 1)


def _estimate_electronic_bpm_and_phase(
    window: array.array,
    window_start_sec: float = 0.0,
) -> tuple[Optional[float], float]:
    """
    Estimate electronic BPM AND exact kick beatgrid phase (`beat_offset_sec` in [0, beat_period))
    by correlating the kick onset flux against a periodic beat comb.
    """
    n = len(window)
    if n < 8 * SAMPLE_RATE:
        return None, 0.0

    alpha = 0.13
    lp = 0.0
    energies: list[float] = []
    num_frames = n // HOP_SAMPLES
    for f in range(num_frames):
        base = f * HOP_SAMPLES
        e = 0.0
        for i in range(base, base + HOP_SAMPLES):
            lp += alpha * (window[i] - lp)
            e += lp * lp
        energies.append(math.sqrt(e / HOP_SAMPLES))

    if len(energies) < 300:
        return None, 0.0

    flux = [0.0] * len(energies)
    for i in range(1, len(energies)):
        diff = energies[i] - energies[i - 1]
        if diff > 0:
            flux[i] = diff

    onset = [0.0] * len(flux)
    win_half = 15
    running_sum = sum(flux[: win_half * 2 + 1])
    for i in range(win_half, len(flux) - win_half):
        local_avg = running_sum / (win_half * 2 + 1)
        val = flux[i] - local_avg
        if val > 0:
            onset[i] = val
        if i + win_half + 1 < len(flux):
            running_sum += flux[i + win_half + 1] - flux[i - win_half]

    if sum(onset) <= 0:
        return None, 0.0

    m = len(onset)
    max_lag = min(250, m // 3)
    ac = [0.0] * (max_lag + 1)
    for lag in range(18, max_lag + 1):
        s = 0.0
        limit = m - lag
        for i in range(limit):
            v = onset[i]
            if v > 0:
                s += v * onset[i + lag]
        ac[lag] = s / limit

    def _ac_interp(lag_f: float) -> float:
        lo = int(lag_f)
        if lo < 18 or lo + 1 > max_lag:
            return 0.0
        frac = lag_f - lo
        return ac[lo] * (1.0 - frac) + ac[lo + 1] * frac

    best_bpm = 132.0
    best_score = -1.0
    steps = int((165.0 - 100.0) / 0.25)
    for k in range(steps + 1):
        bpm = 100.0 + k * 0.25
        lag = (FRAMES_PER_SEC * 60.0) / bpm
        score = (
            1.00 * _ac_interp(lag)
            + 0.75 * _ac_interp(lag * 2.0)
            + 0.50 * _ac_interp(lag * 4.0)
            + 0.25 * _ac_interp(lag * 0.5)
        )
        prior = 1.0 + 0.06 * math.exp(-0.5 * ((bpm - 134.0) / 18.0) ** 2)
        weighted = score * prior
        if weighted > best_score:
            best_score = weighted
            best_bpm = bpm

    if best_score <= 0:
        return None, 0.0

    nearest = round(best_bpm)
    final_bpm = float(nearest) if abs(best_bpm - nearest) <= 0.3 else round(best_bpm, 1)

    # Beatgrid phase comb: find exact offset (0..period_frames) where kicks hit strongest!
    period_frames = (FRAMES_PER_SEC * 60.0) / final_bpm
    period_int = max(1, int(round(period_frames)))
    best_phase = 0.0
    best_phase_score = -1.0
    for ph in range(period_int):
        acc = 0.0
        pos = float(ph)
        while pos < m - 1:
            idx = int(round(pos))
            if 0 <= idx < m:
                acc += onset[idx]
            pos += period_frames
        if acc > best_phase_score:
            best_phase_score = acc
            best_phase = float(ph)

    beat_period_sec = 60.0 / final_bpm
    abs_kick_sec = window_start_sec + (best_phase / FRAMES_PER_SEC)
    beat_offset_sec = round(abs_kick_sec % beat_period_sec, 4)
    return final_bpm, beat_offset_sec


def _estimate_musical_key(window: array.array) -> tuple[str, str]:
    """
    Estimate musical key & Camelot code using Goertzel chroma across octaves 3-5
    correlated against Krumhansl-Schmuckler major & minor templates.
    """
    n = len(window)
    if n < 4 * SAMPLE_RATE:
        return "", ""

    # Sample up to 16 evenly spaced 0.25s blocks (2000 samples each) for fast, stable chroma
    block_len = 2000
    num_blocks = min(16, max(1, n // block_len))
    step = max(block_len, n // num_blocks)

    chroma = [0.0] * 12
    # Precompute Goertzel coefficients for MIDI notes 48 (C3=130.8Hz) .. 83 (B5=987.8Hz)
    note_specs: list[tuple[int, float]] = []
    for midi in range(48, 84):
        freq = 440.0 * (2.0 ** ((midi - 69) / 12.0))
        coeff = 2.0 * math.cos(2.0 * math.pi * freq / SAMPLE_RATE)
        note_specs.append((midi % 12, coeff))

    for b in range(num_blocks):
        start = b * step
        end = min(n, start + block_len)
        seg = window[start:end]
        if len(seg) < 512:
            continue
        for pc, coeff in note_specs:
            s_prev = 0.0
            s_prev2 = 0.0
            for x in seg:
                s = x + coeff * s_prev - s_prev2
                s_prev2 = s_prev
                s_prev = s
            power = s_prev2 * s_prev2 + s_prev * s_prev - coeff * s_prev * s_prev2
            if power > 0:
                chroma[pc] += math.sqrt(power)

    total = sum(chroma)
    if total <= 0:
        return "", ""
    chroma = [c / total for c in chroma]
    mean_c = sum(chroma) / 12.0

    def _corr(profile: list[float], shift: int) -> float:
        mean_p = sum(profile) / 12.0
        num = 0.0
        den_c = 0.0
        den_p = 0.0
        for i in range(12):
            dc = chroma[(i + shift) % 12] - mean_c
            dp = profile[i] - mean_p
            num += dc * dp
            den_c += dc * dc
            den_p += dp * dp
        denom = math.sqrt(den_c * den_p)
        return (num / denom) if denom > 0 else -1.0

    best_score = -2.0
    best_name = ""
    best_camelot = ""

    for root in range(12):
        pitch = _PITCH_NAMES[root]
        sc_maj = _corr(_MAJOR_PROFILE, root)
        if sc_maj > best_score:
            best_score = sc_maj
            best_name = f"{pitch} major"
            best_camelot = _CAMELOT_MAJOR[pitch]
        sc_min = _corr(_MINOR_PROFILE, root)
        if sc_min > best_score:
            best_score = sc_min
            best_name = f"{pitch} minor"
            best_camelot = _CAMELOT_MINOR[pitch]

    return best_name, best_camelot


def _probe_band_rms_db(file_path: Path, start_sec: float, af_filter: str) -> Optional[float]:
    """Use ffmpeg astats to measure RMS level (dB) of a 15s slice after frequency filtering."""
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-ss", f"{start_sec:.1f}",
        "-t", "15",
        "-i", str(file_path),
        "-vn",
        "-af", f"{af_filter},astats=metadata=0:reset=0",
        "-f", "null",
        "-",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=20)
    matches = _ASTATS_RMS_RE.findall(proc.stderr or "")
    if not matches:
        return None
    raw = matches[-1].lower()
    if "inf" in raw:
        return -120.0
    try:
        return float(raw)
    except ValueError:
        return None


def _detect_lossless_transcode(file_path: Path, duration_sec: float) -> tuple[Optional[bool], Optional[float]]:
    """
    Detect suspected Fake-FLAC / MP3 transcodes by measuring energy above 16.5 kHz & 18.5 kHz
    compared against the 8–14 kHz mid-high reference band.
    """
    start_sec = max(0.0, duration_sec * 0.35) if duration_sec > 30 else 0.0
    ref_db = _probe_band_rms_db(file_path, start_sec, "highpass=f=8000,lowpass=f=14000")
    hi16_db = _probe_band_rms_db(file_path, start_sec, "highpass=f=16500")
    hi18_db = _probe_band_rms_db(file_path, start_sec, "highpass=f=18800")

    if ref_db is None or hi16_db is None:
        return None, None

    # If the track itself has almost no mid-highs (quiet ambient), don't false-flag
    if ref_db < -50.0:
        return False, 20.5

    drop_16 = ref_db - hi16_db
    # Brick-wall 128 kbps MP3 cutoff at 16 kHz -> massive drop (> 34 dB) or near-silence (< -68 dB)
    if hi16_db < -68.0 or drop_16 > 34.0:
        return True, 16.0

    # Brick-wall 192 kbps MP3 cutoff at ~18.5 kHz
    if hi18_db is not None and (hi18_db < -76.0 or (ref_db - hi18_db) > 42.0):
        return True, 18.5

    return False, 21.0


# --- Background Multi-Threaded BPM / Camelot Key / Waveform / Fake-FLAC Scanner ---

import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

from app.database import SessionLocal
from app.models import HistoryEvent

_analysis_lock = threading.Lock()
_analysis_state: dict[str, Any] = {
    "running": False,
    "cancel_requested": False,
    "total": 0,
    "done": 0,
    "analyzed": 0,
    "cached": 0,
    "transcodes": 0,
    "failed": 0,
    "current_track": "",
    "started_at": 0.0,
    "finished_at": 0.0,
    "message": "",
}


def get_analysis_job_status() -> dict[str, Any]:
    with _analysis_lock:
        return dict(_analysis_state)


def cancel_analysis_job() -> dict[str, Any]:
    with _analysis_lock:
        if _analysis_state["running"]:
            _analysis_state["cancel_requested"] = True
            _analysis_state["message"] = "Cancelling BPM/Key/FLAC scan..."
    return get_analysis_job_status()


def start_loose_analysis_job(
    file_paths: Optional[list[str]] = None,
    force: bool = False,
) -> dict[str, Any]:
    """
    Start an unlimited background multi-threaded BPM / Camelot Key / Waveform / Fake-FLAC scan.
    - If `file_paths` is provided and non-empty: scans ALL selected files (no 40-track cap!).
    - If `file_paths` is empty/None: scans ALL unanalyzed files in Loose Tracks!
    """
    if not shutil.which("ffmpeg"):
        return {
            "ok": False,
            "message": "ffmpeg is not installed in this container.",
            "status": get_analysis_job_status(),
        }

    with _analysis_lock:
        if _analysis_state["running"]:
            return {
                "ok": True,
                "already_running": True,
                "message": "BPM / Key / Fake-FLAC scan is already running.",
                "status": dict(_analysis_state),
            }
        _analysis_state.update({
            "running": True,
            "cancel_requested": False,
            "total": 0,
            "done": 0,
            "analyzed": 0,
            "cached": 0,
            "transcodes": 0,
            "failed": 0,
            "current_track": "Preparing track list...",
            "started_at": time.time(),
            "finished_at": 0.0,
            "message": "Starting BPM / Key / Fake-FLAC scan...",
        })

    paths_copy = list(file_paths) if file_paths else []
    thread = threading.Thread(target=_run_loose_analysis_worker, args=(paths_copy, force), daemon=True)
    thread.start()
    return {
        "ok": True,
        "already_running": False,
        "message": "Started background BPM / Key / Fake-FLAC analysis.",
        "status": get_analysis_job_status(),
    }


def _analyze_one_worker(path_str: str) -> dict[str, Any]:
    """Pure CPU/ffmpeg worker run inside ThreadPoolExecutor (no SQLite access inside worker!)."""
    p = Path(path_str)
    try:
        stat = p.stat()
        is_lossless = p.suffix.lower() in LOSSLESS_EXTENSIONS
        tag_bpm = read_bpm_tag(p)
        tag_rg = read_replaygain_tag(p)
        duration_sec = 0.0
        try:
            m = MutagenFile(str(p))
            if m is not None and getattr(m, "info", None) is not None:
                duration_sec = round(float(getattr(m.info, "length", 0.0) or 0.0), 1)
        except Exception:
            pass

        ff = _analyze_via_ffmpeg(p, tag_rg_db=tag_rg)
        peaks = ff["peaks"]
        measured_bpm = ff["bpm"]
        musical_key = ff["musical_key"]
        camelot_key = ff["camelot_key"]
        if ff["duration_sec"] > 0 and duration_sec <= 0:
            duration_sec = round(ff["duration_sec"], 1)

        is_transcode: Optional[bool] = None
        cutoff_khz: Optional[float] = None
        if is_lossless:
            try:
                is_transcode, cutoff_khz = _detect_lossless_transcode(p, duration_sec)
            except Exception:
                pass

        if measured_bpm is not None:
            final_bpm = measured_bpm
            bpm_source = "measured"
        elif tag_bpm is not None:
            final_bpm = tag_bpm
            bpm_source = "tag"
        else:
            final_bpm = None
            bpm_source = ""

        return {
            "ok": True,
            "file_path": path_str,
            "file_size": stat.st_size,
            "file_mtime": stat.st_mtime,
            "duration_sec": duration_sec,
            "bpm": final_bpm,
            "bpm_source": bpm_source,
            "musical_key": musical_key,
            "camelot_key": camelot_key,
            "is_transcode": is_transcode,
            "cutoff_khz": cutoff_khz,
            "loudness_lufs": ff["loudness_lufs"],
            "replaygain_db": ff["replaygain_db"],
            "true_peak_db": ff["true_peak_db"],
            "energy_score": ff.get("energy_score"),
            "beat_offset_sec": ff["beat_offset_sec"],
            "mix_in_sec": ff["mix_in_sec"],
            "mix_out_sec": ff["mix_out_sec"],
            "peaks": peaks or [0.25] * WAVEFORM_BARS,
        }
    except Exception as exc:
        return {"ok": False, "file_path": path_str, "error": str(exc)}


def _run_loose_analysis_worker(requested_paths: list[str], force: bool) -> None:
    from app.services.importer import _collect_audio_files
    from app.services.loose_tracks import get_loose_tracks_dir

    db = SessionLocal()
    try:
        loose_dir = get_loose_tracks_dir(db).resolve()
        if not loose_dir.exists() or not loose_dir.is_dir():
            with _analysis_lock:
                _analysis_state["running"] = False
                _analysis_state["finished_at"] = time.time()
                _analysis_state["message"] = "Loose Tracks folder does not exist."
            return

        if requested_paths:
            candidate_files = []
            for raw in requested_paths:
                try:
                    p = Path(raw).resolve()
                    if loose_dir in p.parents and p.exists() and p.is_file():
                        candidate_files.append(p)
                except OSError:
                    continue
        else:
            candidate_files = _collect_audio_files(loose_dir)

        existing_map = {row.file_path: row for row in db.query(AudioAnalysisCache).all()}
        to_compute: list[str] = []
        cached_count = 0

        for p in candidate_files:
            key = str(p)
            try:
                st = p.stat()
            except OSError:
                continue
            is_lossless = p.suffix.lower() in LOSSLESS_EXTENSIONS
            row = existing_map.get(key)
            if (
                not force
                and row is not None
                and row.file_size == st.st_size
                and abs(row.file_mtime - st.st_mtime) < 1.0
                and row.peaks_json
                and row.peaks_json != "[]"
                and row.camelot_key
                and row.replaygain_db is not None
                and row.mix_out_sec is not None
                and (not is_lossless or row.is_transcode is not None)
            ):
                cached_count += 1
            else:
                to_compute.append(key)

        total = cached_count + len(to_compute)
        with _analysis_lock:
            _analysis_state["total"] = total
            _analysis_state["done"] = cached_count
            _analysis_state["cached"] = cached_count
            _analysis_state["current_track"] = (
                f"{len(to_compute)} track(s) to analyze ({cached_count} already cached)"
                if to_compute
                else "All selected tracks already analyzed!"
            )

        if to_compute:
            pending_commits = 0
            max_w = max(4, min(8, (os.cpu_count() or 4) - 2))
            with ThreadPoolExecutor(max_workers=max_w) as pool:
                futures = {pool.submit(_analyze_one_worker, p_str): p_str for p_str in to_compute}
                for fut in as_completed(futures):
                    with _analysis_lock:
                        cancelled = _analysis_state["cancel_requested"]
                    if cancelled:
                        for f in futures:
                            f.cancel()
                        break

                    res = fut.result()
                    path_str = res["file_path"]
                    name = Path(path_str).name

                    if res.get("ok"):
                        row = existing_map.get(path_str)
                        if row is None:
                            row = AudioAnalysisCache(file_path=path_str)
                            db.add(row)
                            existing_map[path_str] = row
                        row.file_size = res["file_size"]
                        row.file_mtime = res["file_mtime"]
                        row.duration_sec = res["duration_sec"]
                        if not row.ai_analyzed or force:
                            row.bpm = res["bpm"]
                            row.bpm_source = res["bpm_source"]
                            row.beat_offset_sec = res["beat_offset_sec"]
                        row.musical_key = res["musical_key"]
                        row.camelot_key = res["camelot_key"]
                        row.is_transcode = res["is_transcode"]
                        row.cutoff_khz = res["cutoff_khz"]
                        row.loudness_lufs = res["loudness_lufs"]
                        row.replaygain_db = res["replaygain_db"]
                        row.true_peak_db = res["true_peak_db"]
                        row.energy_score = res.get("energy_score") or compute_energy_score(
                            bpm=row.bpm, loudness_lufs=res["loudness_lufs"], peaks=res.get("peaks")
                        )
                        if row.cue_source != "manual" and (not row.ai_analyzed or force):
                            row.mix_in_sec = res["mix_in_sec"]
                            row.mix_out_sec = res["mix_out_sec"]
                        row.peaks_json = json.dumps(res["peaks"])
                        pending_commits += 1
                        with _analysis_lock:
                            _analysis_state["done"] += 1
                            _analysis_state["analyzed"] += 1
                            if res.get("is_transcode") is True:
                                _analysis_state["transcodes"] += 1
                            _analysis_state["current_track"] = name
                    else:
                        logger.debug("BPM/Key/FLAC scan skipped for %s: %s", name, res.get("error"))
                        with _analysis_lock:
                            _analysis_state["done"] += 1
                            _analysis_state["failed"] += 1
                            _analysis_state["current_track"] = name

                    if pending_commits >= 10:
                        db.commit()
                        pending_commits = 0

            if pending_commits > 0:
                db.commit()

        with _analysis_lock:
            cancelled = _analysis_state["cancel_requested"]
            analyzed = _analysis_state["analyzed"]
            transcodes = _analysis_state["transcodes"]
            failed = _analysis_state["failed"]
            _analysis_state["running"] = False
            _analysis_state["finished_at"] = time.time()
            _analysis_state["current_track"] = ""
            _analysis_state["message"] = (
                f"Cancelled ({analyzed} analyzed, {cached_count} cached)."
                if cancelled
                else f"Complete! {analyzed} analyzed, {cached_count} cached"
                + (f", ⚠ {transcodes} possible Fake-FLAC(s)" if transcodes else "")
                + (f", {failed} failed" if failed else "")
                + "."
            )

        if analyzed > 0:
            db.add(
                HistoryEvent(
                    event_type="refreshed",
                    title=f"Analyzed BPM / Key / FLAC for {analyzed} Loose Track(s)",
                    details=f"{analyzed} newly analyzed, {cached_count} cached"
                    + (f", {transcodes} possible Fake-FLAC(s)" if transcodes else ""),
                )
            )
            db.commit()
    except Exception as exc:
        logger.exception("Loose tracks BPM/Key/FLAC scan failed: %s", exc)
        with _analysis_lock:
            _analysis_state["running"] = False
            _analysis_state["finished_at"] = time.time()
            _analysis_state["message"] = f"Error: {exc}"
    finally:
        db.close()
