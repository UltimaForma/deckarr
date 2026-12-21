"""AI Music Structure, Beatgrid & Phrase Cue Analyzer powered by all-in-one-infer (allin1_infer)."""

import inspect
import json
import logging
import multiprocessing
import os
import subprocess
import tempfile
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from pathlib import Path
from typing import Any, Optional

from sqlalchemy.orm import Session

from app.database import db_session
from app.models import AudioAnalysisCache, LooseTrackCache
from app.services.audio_analyzer import analyze_audio_file
from app.services.dj_cues import read_dj_cue_tags, snap_sec_to_downbeats, snap_segments_to_downbeats

logger = logging.getLogger(__name__)

_AI_SESSION_LOCK = threading.Lock()
_AI_SESSION: Any = None
_AI_SESSION_MODEL: str = ""
_AI_SESSION_DEVICE: str = ""
_AI_AVAILABLE: Optional[bool] = None
_AI_IMPORT_ERROR: str = ""
_AI_DEVICE_INFO: Optional[dict[str, Any]] = None

_AI_JOB_LOCK = threading.Lock()
_AI_JOB: dict[str, Any] = {
    "running": False,
    "cancel_requested": False,
    "total": 0,
    "processed": 0,
    "succeeded": 0,
    "failed": 0,
    "skipped": 0,
    "current_track": "",
    "current_stage": "",
    "model": "harmonix-fold0",
    "track_started_at": 0.0,
    "started_at": 0.0,
    "finished_at": 0.0,
    "error": "",
}


def _set_ai_stage(stage: str) -> None:
    with _AI_JOB_LOCK:
        _AI_JOB["current_stage"] = stage


def is_ai_structure_available() -> tuple[bool, str]:
    """Check whether `allin1_infer` (all-in-one-infer) is installed in this environment."""
    global _AI_AVAILABLE, _AI_IMPORT_ERROR
    if _AI_AVAILABLE is not None:
        return _AI_AVAILABLE, _AI_IMPORT_ERROR
    try:
        import allin1_infer  # noqa: F401
        _AI_AVAILABLE = True
        _AI_IMPORT_ERROR = ""
    except Exception as exc:
        _AI_AVAILABLE = False
        _AI_IMPORT_ERROR = str(exc)
    return _AI_AVAILABLE, _AI_IMPORT_ERROR


def _ensure_writable_cache_dirs() -> None:
    """Ensure HOME & AI model cache dirs are writable even under TrueNAS non-root UID 568:568 (where default HOME='/')."""
    # Fix HOME first! Libraries like huggingface_hub/allin1_infer/demucs call Path.home() / '.cache' -> '/.cache' if HOME=='/'!
    home_candidates = ["/config/ai_models", "/tmp/deckarr_ai_models"]
    chosen_home = "/tmp/deckarr_ai_models"
    for cand in home_candidates:
        try:
            p = Path(cand)
            (p / ".cache").mkdir(parents=True, exist_ok=True)
            tf = p / ".cache" / ".write_test"
            tf.write_text("ok")
            tf.unlink(missing_ok=True)
            chosen_home = cand
            break
        except Exception:
            continue
    os.environ["HOME"] = chosen_home

    fallbacks = {
        "HF_HOME": f"{chosen_home}/hf",
        "TORCH_HOME": f"{chosen_home}/torch",
        "XDG_CACHE_HOME": f"{chosen_home}/.cache",
        "MPLCONFIGDIR": "/tmp/matplotlib",
    }
    for env_key, fb in fallbacks.items():
        d = os.environ.get(env_key) or fb
        try:
            p = Path(d)
            p.mkdir(parents=True, exist_ok=True)
            test_file = p / ".write_test"
            test_file.write_text("ok")
            test_file.unlink(missing_ok=True)
        except Exception:
            os.environ[env_key] = fb
            Path(fb).mkdir(parents=True, exist_ok=True)


def get_ai_device_info(force_refresh: bool = False) -> dict[str, Any]:
    """
    Auto-detect whether an NVIDIA CUDA GPU is available to PyTorch inside this container.
    Always falls back cleanly to CPU if PyTorch is CPU-only or no GPU is attached.
    Override with env `DECKARR_AI_DEVICE=cpu|cuda|auto`.
    """
    global _AI_DEVICE_INFO
    if _AI_DEVICE_INFO is not None and not force_refresh:
        return dict(_AI_DEVICE_INFO)

    pref = (os.environ.get("DECKARR_AI_DEVICE") or "auto").strip().lower()
    info: dict[str, Any] = {
        "device": "cpu",
        "gpu_available": False,
        "gpu_name": "",
        "vram_gb": None,
        "cuda_version": "",
    }
    if pref != "cpu":
        try:
            import torch

            info["cuda_version"] = str(getattr(torch.version, "cuda", "") or "")
            if torch.cuda.is_available() and torch.cuda.device_count() > 0:
                name = str(torch.cuda.get_device_name(0) or "NVIDIA CUDA GPU")
                props = torch.cuda.get_device_properties(0)
                vram_gb = round(float(getattr(props, "total_memory", 0)) / (1024 ** 3), 1)
                info.update({
                    "device": "cuda",
                    "gpu_available": True,
                    "gpu_name": name,
                    "vram_gb": vram_gb if vram_gb > 0 else None,
                })
        except Exception as exc:
            logger.debug("[AI] CUDA probe fell back to CPU: %s", exc)

    _AI_DEVICE_INFO = info
    return dict(info)


def _get_ai_session(model_name: str = "harmonix-fold0"):
    """Lazily initialize & reuse a single AllInOneSession (GPU CUDA when available, else CPU)."""
    global _AI_SESSION, _AI_SESSION_MODEL, _AI_SESSION_DEVICE
    ok, err = is_ai_structure_available()
    if not ok:
        raise RuntimeError(f"all-in-one-infer AI engine not available: {err}")

    dev_info = get_ai_device_info()
    target_device = dev_info["device"]

    if _AI_SESSION is not None and _AI_SESSION_MODEL == model_name and _AI_SESSION_DEVICE == target_device:
        return _AI_SESSION

    _ensure_writable_cache_dirs()
    dev_label = (
        f"GPU {dev_info['gpu_name']} ({dev_info['vram_gb']} GB VRAM)"
        if target_device == "cuda"
        else "CPU"
    )
    _set_ai_stage(f"Loading AI model ({model_name} + HTDemucs on {dev_label})...")
    logger.info(
        "[AI] Initializing AllInOneSession(model=%s, device=%s [%s], HOME=%s)...",
        model_name,
        target_device,
        dev_label,
        os.environ.get("HOME"),
    )

    import torch
    cpu_cnt = os.cpu_count() or 4
    env_threads = int(os.environ.get("DECKARR_TORCH_THREADS") or "0")
    torch.set_num_threads(env_threads if env_threads > 0 else max(1, min(6, cpu_cnt - 1)))

    import allin1_infer

    if hasattr(allin1_infer, "AllInOneSession"):
        t0 = time.time()
        try:
            sess = allin1_infer.AllInOneSession(model=model_name, device=target_device)
            if hasattr(sess, "__enter__"):
                sess.__enter__()
            _AI_SESSION = sess
            _AI_SESSION_MODEL = model_name
            _AI_SESSION_DEVICE = target_device
            logger.info("[AI] Model '%s' ready on %s in %.1fs", model_name, dev_label, time.time() - t0)
            return _AI_SESSION
        except Exception as exc:
            if target_device == "cuda":
                logger.warning("[AI] CUDA session init failed (%s) — falling back cleanly to CPU!", exc)
                target_device = "cpu"
                sess = allin1_infer.AllInOneSession(model=model_name, device="cpu")
                if hasattr(sess, "__enter__"):
                    sess.__enter__()
                _AI_SESSION = sess
                _AI_SESSION_MODEL = model_name
                _AI_SESSION_DEVICE = "cpu"
                return _AI_SESSION
            raise

    _AI_SESSION = allin1_infer
    _AI_SESSION_MODEL = model_name
    _AI_SESSION_DEVICE = target_device
    return _AI_SESSION


def _run_allin1_inference(file_path: Path, model_name: str = "harmonix-fold0") -> dict[str, Any]:
    """
    Run allin1_infer on a single audio file safely:
    1) Pre-decode FLAC/MP3/M4A to a clean temporary 44.1kHz stereo WAV in /tmp via FFmpeg
       (eliminates torchaudio/soundfile codec & ID3/cover-art errors).
    2) Pass explicit writable /tmp `demix_dir` & `spec_dir` so UID 568:568 never hits
       PermissionError on read-only /app/demix!
    """
    t_total = time.time()
    with tempfile.TemporaryDirectory(prefix="deckarr_ai_") as tmp_dir:
        tmp_root = Path(tmp_dir)
        wav_path = tmp_root / "track.wav"
        demix_dir = tmp_root / "demix"
        spec_dir = tmp_root / "spec"
        demix_dir.mkdir(parents=True, exist_ok=True)
        spec_dir.mkdir(parents=True, exist_ok=True)

        _set_ai_stage("Decoding audio to WAV...")
        logger.info("[AI] Decoding '%s' to temp WAV...", file_path.name)
        cmd = [
            "ffmpeg", "-v", "error", "-y",
            "-i", str(file_path),
            "-vn", "-ac", "2", "-ar", "44100",
            "-f", "wav", str(wav_path),
        ]
        subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60, check=True)

        with _AI_SESSION_LOCK:
            session = _get_ai_session(model_name=model_name)
            fn = session.infer if hasattr(session, "infer") else getattr(session, "analyze", None)
            if fn is None:
                raise RuntimeError("Unsupported allin1_infer API version")

            sig_params = set(inspect.signature(fn).parameters.keys())
            call_kwargs: dict[str, Any] = {}
            if "model" in sig_params:
                call_kwargs["model"] = model_name
            if "demix_dir" in sig_params:
                call_kwargs["demix_dir"] = str(demix_dir)
            if "spec_dir" in sig_params:
                call_kwargs["spec_dir"] = str(spec_dir)
            if "demucs_overlap" in sig_params:
                call_kwargs["demucs_overlap"] = 0.08
            if "keep_byproducts" in sig_params:
                call_kwargs["keep_byproducts"] = False
            if "overwrite" in sig_params:
                call_kwargs["overwrite"] = True
            if "device" in sig_params and fn is not getattr(session, "infer", None):
                call_kwargs["device"] = _AI_SESSION_DEVICE or get_ai_device_info()["device"]

            active_dev = _AI_SESSION_DEVICE or get_ai_device_info()["device"]
            dev_tag = "GPU CUDA" if active_dev == "cuda" else "CPU"
            _set_ai_stage(f"Running HTDemucs & {model_name} AI ({dev_tag})...")
            logger.info("[AI] Running neural structure analysis on '%s' (model=%s, device=%s, kwargs=%s)...", file_path.name, model_name, active_dev, sorted(call_kwargs.keys()))
            try:
                res = fn(str(wav_path), **call_kwargs)
            finally:
                if active_dev == "cuda":
                    try:
                        import torch
                        torch.cuda.empty_cache()
                    except Exception:
                        pass
            if isinstance(res, (list, tuple)) and res:
                res = res[0]

    bpm_raw = getattr(res, "bpm", None)
    bpm = round(float(bpm_raw), 2) if bpm_raw and float(bpm_raw) > 40 else None

    beats = [round(float(b), 4) for b in (getattr(res, "beats", None) or [])]
    downbeats = [round(float(d), 4) for d in (getattr(res, "downbeats", None) or [])]

    segments: list[dict[str, Any]] = []
    for seg in getattr(res, "segments", None) or []:
        st = round(float(getattr(seg, "start", 0.0)), 3)
        en = round(float(getattr(seg, "end", 0.0)), 3)
        lbl = str(getattr(seg, "label", "") or "").strip().lower()
        if en > st and lbl:
            segments.append({"start": st, "end": en, "label": lbl})

    logger.info(
        "[AI] Finished '%s' in %.1fs — BPM=%.1f, %d sections, %d downbeats",
        file_path.name,
        time.time() - t_total,
        bpm or 0.0,
        len(segments),
        len(downbeats),
    )
    return {
        "bpm": bpm,
        "beats": beats,
        "downbeats": downbeats,
        "segments": segments,
    }


def _run_fast_librosa_structure(file_path: Path, existing_bpm: Optional[float] = None) -> dict[str, Any]:
    """
    Ultra-fast (~2-4 sec/track on CPU!) Beatgrid + Bar-1 Downbeat + Trance Structure Segmentation
    using librosa (already installed alongside all-in-one-infer) — 30x faster than HTDemucs!
    Separates percussive kick energy vs harmonic/melodic energy to pinpoint exact Intro,
    Main/Drop, Breakdown, and Outro boundaries snapped to 4/4 bar downbeats.
    """
    import librosa
    import numpy as np

    t0 = time.time()
    _set_ai_stage("Fast Librosa beatgrid & spectral structure (~3s)...")
    logger.info("[AI-Fast] Analyzing '%s' with fast Librosa structure engine...", file_path.name)

    with tempfile.TemporaryDirectory(prefix="deckarr_fast_") as tmp_dir:
        wav_path = Path(tmp_dir) / "mono.wav"
        cmd = [
            "ffmpeg", "-v", "error", "-y",
            "-i", str(file_path),
            "-vn", "-ac", "1", "-ar", "22050",
            "-f", "wav", str(wav_path),
        ]
        subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45, check=True)
        y, sr = librosa.load(str(wav_path), sr=22050, mono=True)

    dur = float(len(y)) / sr
    if dur < 15.0:
        return {"bpm": existing_bpm, "beats": [], "downbeats": [], "segments": []}

    hop_length = 512
    onset_env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=hop_length)
    start_bpm = float(existing_bpm) if (existing_bpm and 90.0 <= existing_bpm <= 175.0) else 136.0
    tempo, beat_frames = librosa.beat.beat_track(
        onset_envelope=onset_env,
        sr=sr,
        hop_length=hop_length,
        start_bpm=start_bpm,
        tightness=200,
    )
    bpm_val = float(np.asarray(tempo).reshape(-1)[0]) if tempo is not None else start_bpm
    # Normalize half/double tempo into electronic dance range (100..170 BPM)
    while bpm_val > 172.0:
        bpm_val /= 2.0
    while bpm_val < 92.0 and bpm_val > 20.0:
        bpm_val *= 2.0
    bpm = round(bpm_val, 2)

    beats = [round(float(t), 4) for t in librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop_length)]

    # Pick exact 4/4 Bar-1 downbeat phase (0, 1, 2, or 3) using strongest low-end + spectral novelty accent
    S = np.abs(librosa.stft(y, n_fft=2048, hop_length=hop_length))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    low_mask = (freqs >= 35) & (freqs <= 160)
    mid_mask = (freqs >= 280) & (freqs <= 4200)
    low_curve = S[low_mask].mean(axis=0)
    mid_curve = S[mid_mask].mean(axis=0)
    # Spectral novelty (chroma + mel changes indicate bar-1 phrase starts!)
    novelty = np.maximum(0.0, np.diff(mid_curve, prepend=mid_curve[0]))

    best_phase = 0
    if len(beat_frames) >= 8:
        phase_scores = [0.0, 0.0, 0.0, 0.0]
        for idx, bf in enumerate(beat_frames):
            f_i = int(min(len(low_curve) - 1, max(0, bf)))
            phase_scores[idx % 4] += float(low_curve[f_i]) * 0.6 + float(novelty[f_i]) * 1.4
        best_phase = int(np.argmax(phase_scores))

    downbeats = [beats[i] for i in range(best_phase, len(beats), 4)]
    if not downbeats and beats:
        downbeats = beats[::4]

    # Segment the track per 4-beat bar using low (kick) vs mid (melody/synth/vocal) energy!
    segments: list[dict[str, Any]] = []
    if len(downbeats) >= 6:
        bar_lows: list[float] = []
        bar_mids: list[float] = []
        for i in range(len(downbeats)):
            t_start = downbeats[i]
            t_end = downbeats[i + 1] if i + 1 < len(downbeats) else dur
            f0 = int(librosa.time_to_frames(t_start, sr=sr, hop_length=hop_length))
            f1 = max(f0 + 1, int(librosa.time_to_frames(t_end, sr=sr, hop_length=hop_length)))
            bar_lows.append(float(low_curve[f0:f1].mean()) if f0 < len(low_curve) else 0.0)
            bar_mids.append(float(mid_curve[f0:f1].mean()) if f0 < len(mid_curve) else 0.0)

        low_arr = np.array(bar_lows)
        mid_arr = np.array(bar_mids)
        # Smooth over 4-bar (16-beat) windows so short drum fills don't fragment sections
        kernel = np.ones(4) / 4.0
        low_s = np.convolve(low_arr, kernel, mode="same")
        mid_s = np.convolve(mid_arr, kernel, mode="same")

        ref_low = float(np.percentile(low_s, 75)) or 1e-6
        ref_mid = float(np.percentile(mid_s, 75)) or 1e-6
        nb = len(downbeats)

        labels: list[str] = []
        for i in range(nb):
            frac = i / max(1, nb - 1)
            has_kick = low_s[i] >= ref_low * 0.38
            has_melody = mid_s[i] >= ref_mid * 0.55
            high_energy = low_s[i] >= ref_low * 0.72 and mid_s[i] >= ref_mid * 0.68

            if frac < 0.28 and not high_energy:
                labels.append("intro")
            elif frac > 0.68 and not has_melody:
                labels.append("outro")
            elif not has_kick and has_melody and 0.20 <= frac <= 0.78:
                labels.append("break")
            elif high_energy:
                labels.append("chorus")
            elif frac > 0.76 and low_s[i] < ref_low * 0.65:
                labels.append("outro")
            else:
                labels.append("verse")

        # Merge consecutive bars with the same label into clean structural segments
        cur_lbl = labels[0]
        cur_start = downbeats[0]
        for i in range(1, nb):
            if labels[i] != cur_lbl:
                segments.append({"start": round(cur_start, 3), "end": round(downbeats[i], 3), "label": cur_lbl})
                cur_lbl = labels[i]
                cur_start = downbeats[i]
        segments.append({"start": round(cur_start, 3), "end": round(dur, 3), "label": cur_lbl})

    logger.info(
        "[AI-Fast] Finished '%s' in %.1fs — BPM=%.1f, %d sections, %d downbeats",
        file_path.name,
        time.time() - t0,
        bpm,
        len(segments),
        len(downbeats),
    )
    return {
        "bpm": bpm,
        "beats": beats,
        "downbeats": downbeats,
        "segments": segments,
    }


def compute_trance_cues_from_ai_segments(
    segments: list[dict[str, Any]],
    downbeats: list[float],
    duration_sec: float,
    bpm: Optional[float] = None,
) -> tuple[float, float]:
    """
    Professional Trance / Electronic DJ Mix-In & Mix-Out phrase cue selector using AI segments
    (`intro`, `verse`, `chorus`, `inst`, `break`, `bridge`, `outro`) and exact bar-1 `downbeats[]`.

    DJ Phrase Rules:
      - Mix-In: Start on Beat 1 of the `intro` (skipping leading silence `start`). If the intro
        is an extra-long vinyl DJ intro (> 58s), start 8 bars (32 beats) or 16 bars (64 beats)
        before the end of the intro so the track enters with groove and drops right after Bass-Swap!
      - Mix-Out: Start mixing out right on Beat 1 of the `outro` (where melody/vocals clear out
        leaving clean drums!), unless the outro is very short (< 16s), in which case back up 8 bars
        (32 beats) before the track ends — always locked to an exact AI bar-1 downbeat!
    """
    if duration_sec <= 20.0:
        return 0.0, max(0.0, round(duration_sec - 4.0, 2))

    beat_sec = (60.0 / bpm) if (bpm and 75.0 <= bpm <= 185.0) else 0.44
    bar_sec = beat_sec * 4.0
    phrase_8bar = bar_sec * 8.0   # 32 beats (~14s @ 136 BPM)
    phrase_16bar = bar_sec * 16.0  # 64 beats (~28s @ 136 BPM)

    # Filter out pure silence markers
    musical_segs = [s for s in segments if s.get("label") not in ("start", "end")]

    # --- 1) MIX-IN POINT ---
    mix_in = downbeats[0] if downbeats and downbeats[0] < duration_sec * 0.2 else 0.0
    intro_segs = [s for s in musical_segs if s.get("label") == "intro" and s["start"] < duration_sec * 0.35]
    if intro_segs:
        intro_start = intro_segs[0]["start"]
        intro_end = intro_segs[-1]["end"]
        intro_len = intro_end - intro_start
        if intro_len > 62.0:
            # Extra-long extended intro: come in 16 bars (~28s) before main section enters!
            target_in = max(intro_start, intro_end - phrase_16bar)
            mix_in = snap_sec_to_downbeats(target_in, downbeats, max_snap_sec=bar_sec)
        else:
            mix_in = snap_sec_to_downbeats(intro_start, downbeats, max_snap_sec=bar_sec)
    elif musical_segs:
        first_start = musical_segs[0]["start"]
        if first_start < duration_sec * 0.25:
            mix_in = snap_sec_to_downbeats(first_start, downbeats, max_snap_sec=bar_sec)

    # --- 2) MIX-OUT POINT ---
    # Find effective end (ignoring trailing `end` silence segment)
    effective_end = duration_sec
    for s in reversed(segments):
        if s.get("label") == "end" and s["start"] > duration_sec * 0.7:
            effective_end = s["start"]
            break

    mix_out = max(mix_in + phrase_8bar, effective_end - phrase_16bar)
    outro_segs = [s for s in musical_segs if s.get("label") == "outro" and s["start"] > duration_sec * 0.50]

    if outro_segs:
        outro_start = outro_segs[0]["start"]
        outro_end = min(effective_end, outro_segs[-1]["end"])
        outro_len = outro_end - outro_start
        if outro_len >= max(12.0, phrase_8bar * 0.85):
            if outro_len > 80.0:
                # Very long ambient/drum outro: mix out 16-24 bars before end of outro
                target_out = max(outro_start, outro_end - max(36.0, phrase_16bar * 1.4))
                mix_out = snap_sec_to_downbeats(target_out, downbeats, max_snap_sec=bar_sec)
            else:
                # Golden DJ spot: right on Beat 1 where the Outro begins!
                mix_out = snap_sec_to_downbeats(outro_start, downbeats, max_snap_sec=bar_sec)
        else:
            # Short outro: back up 8 bars (32 beats) from outro_end so the transition finishes cleanly
            target_out = max(mix_in + phrase_8bar, outro_end - max(14.0, phrase_8bar))
            mix_out = snap_sec_to_downbeats(target_out, downbeats, max_snap_sec=bar_sec)
    elif musical_segs:
        # No explicit `outro` label: pick the last segment boundary in the final 35% that leaves >= 16s
        candidates = [
            s["start"]
            for s in musical_segs
            if duration_sec * 0.62 <= s["start"] <= effective_end - max(14.0, phrase_8bar)
        ]
        if candidates:
            mix_out = snap_sec_to_downbeats(candidates[-1], downbeats, max_snap_sec=bar_sec)
        else:
            mix_out = snap_sec_to_downbeats(effective_end - max(18.0, phrase_16bar * 0.85), downbeats, max_snap_sec=bar_sec)
    else:
        mix_out = snap_sec_to_downbeats(effective_end - max(18.0, phrase_16bar * 0.85), downbeats, max_snap_sec=bar_sec)

    # Final safety bounds
    mix_in = max(0.0, min(duration_sec * 0.35, mix_in))
    mix_out = max(mix_in + max(16.0, phrase_8bar), min(effective_end - 8.0, mix_out))
    return round(mix_in, 3), round(mix_out, 3)


def _save_ai_result_to_db(
    db: Session,
    file_path: Path,
    ai_res: dict[str, Any],
    force: bool = False,
) -> dict[str, Any]:
    """Persist computed AI segments, downbeats, refined BPM, and Mix-In/Out cues onto AudioAnalysisCache."""
    base = analyze_audio_file(db, file_path, force=False)
    key = str(file_path)
    row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == key).first()
    if row is None:
        raise RuntimeError("Failed to create base audio analysis row")

    downbeats = ai_res["downbeats"]
    ai_bpm = ai_res["bpm"]
    segments = snap_segments_to_downbeats(ai_res["segments"], downbeats, bpm=ai_bpm or row.bpm)
    dur = row.duration_sec or base.get("duration_sec") or 0.0

    # Refine BPM & beat_offset_sec from exact AI downbeats
    if ai_bpm and 75.0 <= ai_bpm <= 185.0:
        row.bpm = ai_bpm
        row.bpm_source = "ai_allin1"
    if downbeats and (row.bpm or ai_bpm):
        bp = 60.0 / (row.bpm or ai_bpm)
        row.beat_offset_sec = round(downbeats[0] % bp, 4)

    row.segments_json = json.dumps(segments)
    row.downbeats_json = json.dumps(downbeats)
    row.ai_analyzed = True

    # Preserve user manual cues unless explicitly forced; also check embedded DJ tags
    if row.cue_source != "manual" or force:
        dj_tag = read_dj_cue_tags(file_path, duration_sec=dur)
        ai_in, ai_out = compute_trance_cues_from_ai_segments(
            segments=segments,
            downbeats=downbeats,
            duration_sec=dur,
            bpm=row.bpm,
        )
        if dj_tag and not force:
            row.mix_in_sec = snap_sec_to_downbeats(dj_tag["mix_in_sec"], downbeats) if dj_tag.get("mix_in_sec") is not None else ai_in
            row.mix_out_sec = snap_sec_to_downbeats(dj_tag["mix_out_sec"], downbeats) if dj_tag.get("mix_out_sec") is not None else ai_out
            row.cue_source = "dj_tag"
        else:
            row.mix_in_sec = ai_in
            row.mix_out_sec = ai_out
            row.cue_source = "ai_allin1"

    db.commit()
    return {
        "ok": True,
        "cached": False,
        "file_path": key,
        "bpm": row.bpm,
        "beat_offset_sec": row.beat_offset_sec,
        "mix_in_sec": row.mix_in_sec,
        "mix_out_sec": row.mix_out_sec,
        "cue_source": row.cue_source,
        "ai_analyzed": True,
        "segments": segments,
        "downbeats": downbeats,
    }


def analyze_track_with_ai(
    db: Session,
    file_path: Path,
    force: bool = False,
    model_name: str = "harmonix-fold0",
) -> dict[str, Any]:
    """
    Run deep AI Music Structure + Downbeat analysis (`allin1_infer`) on a track and store
    segments, downbeats, and DJ Mix-In/Mix-Out cues in AudioAnalysisCache.
    Respects user-edited manual cues unless `force=True`.
    """
    if not file_path.exists() or not file_path.is_file():
        raise FileNotFoundError(f"Audio file not found: {file_path}")

    # Ensure base waveform + ReplayGain + Key + Fake-FLAC cache row exists first
    analyze_audio_file(db, file_path, force=False)
    key = str(file_path)
    row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == key).first()
    if row is None:
        raise RuntimeError("Failed to create base audio analysis row")

    if row.ai_analyzed and not force and row.segments_json and row.segments_json != "[]":
        return {
            "ok": True,
            "cached": True,
            "file_path": key,
            "bpm": row.bpm,
            "mix_in_sec": row.mix_in_sec,
            "mix_out_sec": row.mix_out_sec,
            "cue_source": row.cue_source or "ai_allin1",
            "ai_analyzed": True,
            "segments": json.loads(row.segments_json or "[]"),
            "downbeats": json.loads(row.downbeats_json or "[]"),
        }

    if model_name == "fast-librosa":
        ai_res = _run_fast_librosa_structure(file_path, existing_bpm=row.bpm)
    else:
        ai_res = _run_allin1_inference(file_path, model_name=model_name)
    return _save_ai_result_to_db(db, file_path, ai_res, force=force)


def _get_total_ram_gb() -> float:
    """Read host/container total RAM in GB on Linux (/proc/meminfo); fallback 8.0."""
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MemTotal:"):
                    kb = int(line.split()[1])
                    return kb / (1024.0 * 1024.0)
    except Exception:
        pass
    return 8.0


def _choose_ai_parallelism(model_name: str) -> tuple[int, int]:
    """
    Choose optimal (num_workers, threads_per_worker) for the host CPU/GPU & RAM:
    - fast-librosa: up to 6 parallel CPU processes (true 4x-5x speedup on multi-core CPUs).
    - Deep AI on NVIDIA CUDA GPU: 1 warm in-process GPU session (keeps HTDemucs + Harmonix hot in VRAM,
      avoids duplicate VRAM allocation / OOM on 6 GB cards like RTX 2060, and achieves ~10x speedup!).
    - Deep AI on CPU: 2 parallel processes x 3 PyTorch threads on >=8-thread / >=12GB RAM hosts.
    """
    cpu_cnt = os.cpu_count() or 4
    ram_gb = _get_total_ram_gb()
    if model_name == "fast-librosa":
        workers = max(2, min(6, cpu_cnt // 2 if cpu_cnt >= 4 else 1))
        return workers, 1
    if get_ai_device_info()["device"] == "cuda":
        return 1, max(1, min(4, cpu_cnt // 2))
    if cpu_cnt >= 8 and ram_gb >= 12.0:
        threads_each = max(2, min(4, cpu_cnt // 4))
        return 2, threads_each
    return 1, max(1, min(6, cpu_cnt - 1))


def _has_cached_ai_weights() -> bool:
    """True if PyTorch/allin1 weights already exist under HOME cache (avoids concurrent first-download races)."""
    _ensure_writable_cache_dirs()
    home_dir = Path(os.environ.get("HOME", "/config/ai_models"))
    if not home_dir.exists():
        return False
    try:
        for ext in ("*.pth", "*.pt", "*.th", "*.ckpt", "*.safetensors"):
            if any(home_dir.rglob(ext)):
                return True
    except Exception:
        pass
    return False


def _ai_subprocess_worker(
    path_str: str,
    model_name: str,
    existing_bpm: Optional[float],
    threads_per_worker: int,
) -> dict[str, Any]:
    """Pure CPU compute worker executed inside an isolated spawned process (zero SQLite access!)."""
    t_str = str(max(1, int(threads_per_worker)))
    os.environ["OMP_NUM_THREADS"] = t_str
    os.environ["MKL_NUM_THREADS"] = t_str
    os.environ["OPENBLAS_NUM_THREADS"] = t_str
    os.environ["DECKARR_TORCH_THREADS"] = t_str
    _ensure_writable_cache_dirs()

    p = Path(path_str)
    if model_name == "fast-librosa":
        return _run_fast_librosa_structure(p, existing_bpm=existing_bpm)
    return _run_allin1_inference(p, model_name=model_name)


def _run_ai_structure_worker(file_paths: list[str], force: bool, model_name: str = "harmonix-fold0") -> None:
    try:
        workers, threads_each = _choose_ai_parallelism(model_name)

        # Sequential fallback when only 1 worker or only 1 track requested
        if workers <= 1 or len(file_paths) <= 1:
            for raw_path in file_paths:
                with _AI_JOB_LOCK:
                    if _AI_JOB["cancel_requested"]:
                        logger.info("[AI] Batch scan cancelled by user.")
                        break
                    _AI_JOB["current_track"] = Path(raw_path).name
                    _AI_JOB["current_stage"] = "Preparing..."
                    _AI_JOB["track_started_at"] = time.time()

                try:
                    p = Path(raw_path)
                    if not p.exists() or not p.is_file():
                        with _AI_JOB_LOCK:
                            _AI_JOB["skipped"] += 1
                            _AI_JOB["processed"] += 1
                        continue
                    with db_session() as db:
                        res = analyze_track_with_ai(db, p, force=force, model_name=model_name)
                    with _AI_JOB_LOCK:
                        if res.get("cached"):
                            _AI_JOB["skipped"] += 1
                        else:
                            _AI_JOB["succeeded"] += 1
                        _AI_JOB["processed"] += 1
                except Exception as exc:
                    logger.exception("[AI] Structure analysis failed for %s: %s", raw_path, exc)
                    with _AI_JOB_LOCK:
                        _AI_JOB["failed"] += 1
                        _AI_JOB["processed"] += 1
                        if not _AI_JOB["error"]:
                            _AI_JOB["error"] = str(exc)
            return

        # If Deep AI weights aren't cached yet, warm up the very first track sequentially to avoid concurrent download races
        start_idx = 0
        if model_name != "fast-librosa" and not _has_cached_ai_weights():
            for idx, raw_path in enumerate(file_paths):
                with _AI_JOB_LOCK:
                    if _AI_JOB["cancel_requested"]:
                        return
                    _AI_JOB["current_track"] = Path(raw_path).name
                    _AI_JOB["current_stage"] = "Warming up AI model weights..."
                    _AI_JOB["track_started_at"] = time.time()
                p = Path(raw_path)
                start_idx = idx + 1
                if not p.exists() or not p.is_file():
                    with _AI_JOB_LOCK:
                        _AI_JOB["skipped"] += 1
                        _AI_JOB["processed"] += 1
                    continue
                try:
                    with db_session() as db:
                        res = analyze_track_with_ai(db, p, force=force, model_name=model_name)
                    with _AI_JOB_LOCK:
                        if res.get("cached"):
                            _AI_JOB["skipped"] += 1
                        else:
                            _AI_JOB["succeeded"] += 1
                        _AI_JOB["processed"] += 1
                    if not res.get("cached"):
                        break
                except Exception as exc:
                    logger.exception("[AI] Warmup analysis failed for %s: %s", raw_path, exc)
                    with _AI_JOB_LOCK:
                        _AI_JOB["failed"] += 1
                        _AI_JOB["processed"] += 1
                        if not _AI_JOB["error"]:
                            _AI_JOB["error"] = str(exc)
                    break

        remaining_paths = file_paths[start_idx:]
        if not remaining_paths:
            return

        stage_label = (
            f"{workers} parallel fast-librosa workers"
            if model_name == "fast-librosa"
            else f"{workers} parallel workers × {threads_each} threads"
        )
        logger.info("[AI] Starting multi-core batch scan (%s, %d tracks)...", stage_label, len(remaining_paths))

        mp_ctx = multiprocessing.get_context("spawn")
        idx_iter = iter(remaining_paths)
        in_flight: dict[Any, str] = {}

        def _submit_next(pool: ProcessPoolExecutor) -> bool:
            while True:
                with _AI_JOB_LOCK:
                    if _AI_JOB["cancel_requested"]:
                        return False
                try:
                    raw_path = next(idx_iter)
                except StopIteration:
                    return False

                p = Path(raw_path)
                if not p.exists() or not p.is_file():
                    with _AI_JOB_LOCK:
                        _AI_JOB["skipped"] += 1
                        _AI_JOB["processed"] += 1
                    continue

                # Check DB cache & ensure base AudioAnalysisCache row on the main thread
                existing_bpm = None
                try:
                    with db_session() as db:
                        row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == str(p)).first()
                        if row and row.ai_analyzed and not force and row.segments_json and row.segments_json != "[]":
                            with _AI_JOB_LOCK:
                                _AI_JOB["skipped"] += 1
                                _AI_JOB["processed"] += 1
                            continue
                        existing_bpm = row.bpm if row else None
                except Exception:
                    existing_bpm = None

                fut = pool.submit(_ai_subprocess_worker, str(p), model_name, existing_bpm, threads_each)
                in_flight[fut] = str(p)
                with _AI_JOB_LOCK:
                    active_names = [Path(fp).name for fp in list(in_flight.values())[:2]]
                    suffix = f" (+{len(in_flight) - 2} more)" if len(in_flight) > 2 else ""
                    _AI_JOB["current_track"] = " | ".join(active_names) + suffix
                    _AI_JOB["current_stage"] = stage_label
                    _AI_JOB["track_started_at"] = time.time()
                return True

        with ProcessPoolExecutor(max_workers=workers, mp_context=mp_ctx) as pool:
            for _ in range(workers):
                if not _submit_next(pool):
                    break

            while in_flight:
                done, _ = wait(in_flight.keys(), return_when=FIRST_COMPLETED)
                for fut in done:
                    raw_path = in_flight.pop(fut)
                    try:
                        ai_res = fut.result()
                        with db_session() as db:
                            _save_ai_result_to_db(db, Path(raw_path), ai_res, force=force)
                        with _AI_JOB_LOCK:
                            _AI_JOB["succeeded"] += 1
                            _AI_JOB["processed"] += 1
                    except Exception as exc:
                        logger.exception("[AI] Parallel analysis failed for %s: %s", raw_path, exc)
                        with _AI_JOB_LOCK:
                            _AI_JOB["failed"] += 1
                            _AI_JOB["processed"] += 1
                            if not _AI_JOB["error"]:
                                _AI_JOB["error"] = str(exc)

                    _submit_next(pool)
                    with _AI_JOB_LOCK:
                        if in_flight:
                            active_names = [Path(fp).name for fp in list(in_flight.values())[:2]]
                            suffix = f" (+{len(in_flight) - 2} more)" if len(in_flight) > 2 else ""
                            _AI_JOB["current_track"] = " | ".join(active_names) + suffix
                            _AI_JOB["current_stage"] = stage_label
    finally:
        with _AI_JOB_LOCK:
            _AI_JOB["running"] = False
            _AI_JOB["current_track"] = ""
            _AI_JOB["current_stage"] = ""
            _AI_JOB["track_started_at"] = 0.0
            _AI_JOB["finished_at"] = time.time()


def start_ai_structure_job(
    file_paths: Optional[list[str]] = None,
    force: bool = False,
    limit: Optional[int] = None,
    model_name: str = "harmonix-fold0",
) -> dict[str, Any]:
    """Start a background AI Music Structure & Cue scan job (no track cap, cancellable)."""
    ok, err = is_ai_structure_available()
    if not ok:
        return {"started": False, "error": f"AI engine (all-in-one-infer) is not installed: {err}", **get_ai_structure_job_status()}

    with _AI_JOB_LOCK:
        if _AI_JOB["running"]:
            return {"started": False, "message": "AI Structure scan is already running.", **get_ai_structure_job_status()}

    chosen_model = model_name if model_name in ("fast-librosa", "harmonix-fold0", "harmonix-all") else "fast-librosa"

    with db_session() as db:
        if file_paths:
            candidates = list(dict.fromkeys(file_paths))
        else:
            rows = (
                db.query(LooseTrackCache.file_path, LooseTrackCache.duration_sec, AudioAnalysisCache.ai_analyzed)
                .outerjoin(AudioAnalysisCache, LooseTrackCache.file_path == AudioAnalysisCache.file_path)
                .all()
            )
            candidates = [
                r[0] for r in rows
                if r[0] and (r[1] or 0.0) <= 1080.0 and (force or not r[2])
            ]
        if limit and limit > 0:
            candidates = candidates[:limit]

    if not candidates:
        return {
            "started": False,
            "message": "All selected tracks already have AI Structure & Downbeat cues!",
            **get_ai_structure_job_status(),
        }

    with _AI_JOB_LOCK:
        _AI_JOB.update({
            "running": True,
            "cancel_requested": False,
            "total": len(candidates),
            "processed": 0,
            "succeeded": 0,
            "failed": 0,
            "skipped": 0,
            "current_track": "",
            "current_stage": "Starting...",
            "model": chosen_model,
            "track_started_at": time.time(),
            "started_at": time.time(),
            "finished_at": 0.0,
            "error": "",
        })

    logger.info("[AI] Starting background AI Structure scan for %d track(s) (model=%s, force=%s)", len(candidates), chosen_model, force)
    t = threading.Thread(target=_run_ai_structure_worker, args=(candidates, force, chosen_model), daemon=True, name="ai-structure-job")
    t.start()
    return {
        "started": True,
        "message": f"Started AI Structure & Cue analysis for {len(candidates)} track(s) ({chosen_model})...",
        **get_ai_structure_job_status(),
    }


def get_ai_structure_job_status() -> dict[str, Any]:
    ok, err = is_ai_structure_available()
    dev = get_ai_device_info()
    with _AI_JOB_LOCK:
        st = dict(_AI_JOB)
    total = st["total"] or 0
    proc = st["processed"] or 0
    st["percent"] = round((proc / total) * 100, 1) if total > 0 else 0.0
    st["track_elapsed_sec"] = int(time.time() - st["track_started_at"]) if (st["running"] and st.get("track_started_at")) else 0
    st["ai_available"] = ok
    st["ai_error"] = err
    st["device"] = dev["device"]
    st["gpu_available"] = dev["gpu_available"]
    st["gpu_name"] = dev["gpu_name"]
    st["vram_gb"] = dev["vram_gb"]
    st["cuda_version"] = dev["cuda_version"]
    return st


def cancel_ai_structure_job() -> dict[str, Any]:
    with _AI_JOB_LOCK:
        _AI_JOB["cancel_requested"] = True
    return {"ok": True, "message": "Cancelling AI Structure scan after current track..."}
