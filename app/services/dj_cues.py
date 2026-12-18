"""DJ Cuepoint reader/writer: reads Serato Markers2, custom DJ tags, Rekordbox XML, and manual IN/OUT cues."""

import base64
import json
import logging
import re
import struct
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Optional
from urllib.parse import unquote

from mutagen import File as MutagenFile
from sqlalchemy.orm import Session

from app.models import AudioAnalysisCache, LooseTrackCache

logger = logging.getLogger(__name__)


def _parse_float_sec(val: Any) -> Optional[float]:
    if val is None:
        return None
    s = str(val).strip()
    if not s:
        return None
    # Support "MM:SS.ms" or raw float seconds
    if ":" in s:
        parts = s.split(":")
        try:
            if len(parts) == 2:
                return round(int(parts[0]) * 60 + float(parts[1]), 3)
            if len(parts) == 3:
                return round(int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2]), 3)
        except ValueError:
            return None
    m = re.search(r"(\d+(?:\.\d+)?)", s)
    if not m:
        return None
    try:
        v = float(m.group(1))
        return round(v, 3) if v >= 0 else None
    except ValueError:
        return None


def _decode_serato_markers2(raw_b64: str) -> list[dict[str, Any]]:
    """
    Decode Serato Markers2 base64 payload (used by Serato DJ, Mixed In Key, Lexicon DJ, Engine DJ)
    to extract CUE timestamps (in seconds) and optional labels.
    """
    cues: list[dict[str, Any]] = []
    try:
        # Serato wraps base64 with newlines and sometimes a 2-byte version header
        cleaned = re.sub(r"\s+", "", raw_b64.strip())
        # Add padding if missing
        cleaned += "=" * ((4 - len(cleaned) % 4) % 4)
        blob = base64.b64decode(cleaned)
        # Skip optional inner "application/octet-stream\x00\x00Serato Markers2\x00" header
        idx = blob.find(b"Serato Markers2")
        if idx != -1:
            start = blob.find(b"\x00", idx)
            if start != -1:
                inner_b64 = re.sub(rb"\s+", b"", blob[start + 1 :])
                inner_b64 += b"=" * ((4 - len(inner_b64) % 4) % 4)
                blob = base64.b64decode(inner_b64)

        pos = 2 if len(blob) >= 2 and blob[:2] == b"\x01\x01" else 0
        while pos < len(blob):
            nul = blob.find(b"\x00", pos)
            if nul == -1:
                break
            entry_type = blob[pos:nul].decode("latin1", errors="ignore")
            pos = nul + 1
            if pos + 4 > len(blob):
                break
            entry_len = struct.unpack(">I", blob[pos : pos + 4])[0]
            pos += 4
            if pos + entry_len > len(blob):
                break
            data = blob[pos : pos + entry_len]
            pos += entry_len

            if entry_type == "CUE" and len(data) >= 13:
                # Byte 0: 0x00, Byte 1: index, Bytes 2..5: position_ms (big-endian uint32),
                # Byte 6: 0x00, Bytes 7..9: RGB, Bytes 10..11: 0x0000, Bytes 12..: UTF-8 name + NUL
                cue_idx = data[1]
                pos_ms = struct.unpack(">I", data[2:6])[0]
                name = data[12:].split(b"\x00", 1)[0].decode("utf-8", errors="ignore").strip()
                cues.append({
                    "index": cue_idx,
                    "sec": round(pos_ms / 1000.0, 3),
                    "name": name,
                })
    except Exception:
        return []
    return cues


def read_dj_cue_tags(file_path: Path, duration_sec: float = 0.0) -> Optional[dict[str, Any]]:
    """
    Read embedded DJ cuepoints from FLAC / MP3 / M4A files:
      1) Compilarr / standard custom tags: COMPILARR_MIX_IN / COMPILARR_MIX_OUT / MIX_IN / MIX_OUT / CUE_IN / CUE_OUT
      2) Serato Markers2 CUE points (written by Serato, Mixed In Key, Lexicon DJ)
    Returns {"mix_in_sec": float | None, "mix_out_sec": float | None, "source": "dj_tag"} or None.
    """
    try:
        audio = MutagenFile(str(file_path))
        if audio is None or not audio.tags:
            return None

        tags = audio.tags
        mix_in: Optional[float] = None
        mix_out: Optional[float] = None

        # 1) Direct custom tags (Vorbis comments, APEv2, ID3 TXXX)
        in_keys = ("compilarr_mix_in", "mix_in", "cue_in", "mix_in_sec")
        out_keys = ("compilarr_mix_out", "mix_out", "cue_out", "mix_out_sec")

        for k, v in tags.items():
            kl = str(k).lower()
            desc = ""
            if kl.startswith("txxx:"):
                desc = kl.split(":", 1)[1].strip()
            val_str = str(v[0]) if isinstance(v, (list, tuple)) and v else str(v)

            if kl in in_keys or desc in in_keys:
                parsed = _parse_float_sec(val_str)
                if parsed is not None:
                    mix_in = parsed
            elif kl in out_keys or desc in out_keys:
                parsed = _parse_float_sec(val_str)
                if parsed is not None:
                    mix_out = parsed

        if mix_in is not None or mix_out is not None:
            return {"mix_in_sec": mix_in, "mix_out_sec": mix_out, "source": "dj_tag"}

        # 2) Serato Markers2 cues (MP3 GEOB or FLAC SERATO_MARKERS_V2)
        serato_raw = None
        for k, v in tags.items():
            kl = str(k).lower()
            if "serato markers2" in kl or kl == "serato_markers_v2":
                if hasattr(v, "data"):
                    serato_raw = base64.b64encode(v.data).decode("ascii")
                elif isinstance(v, (list, tuple)) and v:
                    serato_raw = str(v[0])
                else:
                    serato_raw = str(v)
                break

        if serato_raw:
            cues = _decode_serato_markers2(serato_raw)
            if cues:
                cues.sort(key=lambda c: c["sec"])
                for c in cues:
                    nm = (c.get("name") or "").lower()
                    if mix_in is None and any(w in nm for w in ("mix in", "mixin", "intro", "in", "cue 1")):
                        mix_in = c["sec"]
                    if any(w in nm for w in ("mix out", "mixout", "outro", "out")):
                        mix_out = c["sec"]
                # Fallback if cues exist without explicit names: first cue in first 35% -> IN, last cue in last 40% -> OUT
                if duration_sec > 30:
                    if mix_in is None and cues[0]["sec"] < duration_sec * 0.35:
                        mix_in = cues[0]["sec"]
                    if mix_out is None and cues[-1]["sec"] > duration_sec * 0.60:
                        mix_out = cues[-1]["sec"]
                if mix_in is not None or mix_out is not None:
                    return {"mix_in_sec": mix_in, "mix_out_sec": mix_out, "source": "dj_tag"}
    except Exception as exc:
        logger.debug("DJ cue tag read skipped for %s: %s", file_path.name, exc)

    return None


def snap_sec_to_downbeats(sec: float, downbeats: list[float], max_snap_sec: float = 1.6) -> float:
    """Snap a cue timestamp to the nearest AI Bar-1 downbeat if one is within max_snap_sec."""
    if not downbeats:
        return round(max(0.0, sec), 3)
    best = min(downbeats, key=lambda d: abs(d - sec))
    if abs(best - sec) <= max_snap_sec:
        return round(max(0.0, best), 3)
    return round(max(0.0, sec), 3)


def snap_segments_to_downbeats(
    segments: list[dict[str, Any]],
    downbeats: list[float],
    bpm: Optional[float] = None,
) -> list[dict[str, Any]]:
    """
    Snap TrackSense segment boundaries to exact Bar-1 downbeats so section boxes
    (Intro, Groove, Buildup, Drop, Break, Outro) align pixel-for-pixel with the
    bar/phrase gridlines without leaving gaps or overlaps.
    """
    if not segments or not downbeats or len(downbeats) < 2:
        return segments

    dbs = sorted(float(d) for d in downbeats if isinstance(d, (int, float)) and d >= 0.0)
    if len(dbs) < 2:
        return segments

    if bpm and 65.0 <= bpm <= 200.0:
        bar_sec = 240.0 / float(bpm)
    else:
        diffs = sorted(dbs[i + 1] - dbs[i] for i in range(len(dbs) - 1) if 0.8 <= (dbs[i + 1] - dbs[i]) <= 4.5)
        bar_sec = diffs[len(diffs) // 2] if diffs else 1.8

    # Snap within 55% of a bar so AI boundary frame offsets align cleanly without jumping bars
    max_snap = min(1.35, max(0.45, bar_sec * 0.55))

    cleaned = [
        {"start": float(s["start"]), "end": float(s["end"]), "label": str(s["label"])}
        for s in segments
        if isinstance(s, dict) and s.get("end", 0) > s.get("start", 0) and s.get("label")
    ]
    if not cleaned:
        return segments

    for idx, seg in enumerate(cleaned):
        if idx > 0 or seg["start"] > 0.35:
            snapped_start = snap_sec_to_downbeats(seg["start"], dbs, max_snap_sec=max_snap)
            seg["start"] = snapped_start
            if idx > 0:
                cleaned[idx - 1]["end"] = snapped_start

    out: list[dict[str, Any]] = []
    for seg in cleaned:
        st = round(seg["start"], 3)
        en = round(seg["end"], 3)
        if en > st + 0.05:
            out.append({"start": st, "end": en, "label": seg["label"]})
    return out


def save_manual_cues(
    db: Session,
    file_path: Path,
    mix_in_sec: Optional[float] = None,
    mix_out_sec: Optional[float] = None,
    snap_to_downbeat: bool = True,
    reset_to_auto: bool = False,
) -> dict[str, Any]:
    """Save user-defined Mix-In / Mix-Out cues (or reset back to AI/auto cues) in SQLite."""
    key = str(file_path)
    row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == key).first()
    if row is None:
        raise FileNotFoundError("Track has not been analyzed yet — play or analyze it first.")

    downbeats: list[float] = []
    try:
        downbeats = [float(x) for x in json.loads(row.downbeats_json or "[]")]
    except Exception:
        downbeats = []

    if reset_to_auto:
        segments = []
        try:
            segments = json.loads(row.segments_json or "[]")
        except Exception:
            segments = []
        if segments and row.ai_analyzed:
            from app.services.ai_structure import compute_trance_cues_from_ai_segments
            mi, mo = compute_trance_cues_from_ai_segments(
                segments=segments,
                downbeats=downbeats,
                duration_sec=row.duration_sec or 0.0,
                bpm=row.bpm,
            )
            row.mix_in_sec = mi
            row.mix_out_sec = mo
            row.cue_source = "ai_allin1"
        else:
            row.cue_source = "heuristic"
        db.commit()
        return {
            "ok": True,
            "file_path": key,
            "mix_in_sec": row.mix_in_sec,
            "mix_out_sec": row.mix_out_sec,
            "cue_source": row.cue_source,
        }

    dur = row.duration_sec or 9999.0
    if mix_in_sec is not None:
        val = max(0.0, min(dur - 5.0, float(mix_in_sec)))
        row.mix_in_sec = snap_sec_to_downbeats(val, downbeats) if snap_to_downbeat else round(val, 3)
    if mix_out_sec is not None:
        val = max(5.0, min(dur - 2.0, float(mix_out_sec)))
        row.mix_out_sec = snap_sec_to_downbeats(val, downbeats) if snap_to_downbeat else round(val, 3)

    # Ensure Mix-Out is always after Mix-In
    if row.mix_in_sec is not None and row.mix_out_sec is not None and row.mix_out_sec <= row.mix_in_sec + 4.0:
        row.mix_out_sec = min(dur - 2.0, round(row.mix_in_sec + 16.0, 3))

    row.cue_source = "manual"
    db.commit()
    return {
        "ok": True,
        "file_path": key,
        "mix_in_sec": row.mix_in_sec,
        "mix_out_sec": row.mix_out_sec,
        "cue_source": row.cue_source,
    }


def import_rekordbox_xml_cues(db: Session, xml_content: str) -> dict[str, Any]:
    """
    Import Hot Cues, Memory Cues (Mix-In / Mix-Out), and BPM beatgrid offsets from a
    Pioneer Rekordbox XML export (File -> Export Collection in xml format) into Compilarr's cache!
    Matches tracks by filename (case-insensitive) across all cached Loose Tracks / AudioAnalysisCache.
    """
    try:
        root = ET.fromstring(xml_content)
    except ET.ParseError as exc:
        raise ValueError(f"Invalid Rekordbox XML: {exc}")

    # Build filename -> file_path index from Compilarr's database
    name_to_paths: dict[str, list[str]] = {}
    for fp, fn in db.query(LooseTrackCache.file_path, LooseTrackCache.file_name).all():
        key = (fn or Path(fp).name).lower()
        name_to_paths.setdefault(key, []).append(fp)
    for (fp,) in db.query(AudioAnalysisCache.file_path).all():
        key = Path(fp).name.lower()
        if fp not in name_to_paths.get(key, []):
            name_to_paths.setdefault(key, []).append(fp)

    matched_tracks = 0
    updated_cues = 0
    total_xml_tracks = 0

    for track_el in root.findall(".//COLLECTION/TRACK"):
        total_xml_tracks += 1
        loc = track_el.attrib.get("Location") or ""
        if not loc:
            continue
        fname = Path(unquote(loc.replace("file://localhost/", "").replace("file:///", ""))).name.lower()
        paths = name_to_paths.get(fname)
        if not paths:
            continue

        matched_tracks += 1
        dur = _parse_float_sec(track_el.attrib.get("TotalTime")) or 0.0
        bpm = _parse_float_sec(track_el.attrib.get("AverageBpm"))

        # Beatgrid offset from first <TEMPO Inizio="...">
        beat_offset: Optional[float] = None
        tempo_el = track_el.find("TEMPO")
        if tempo_el is not None:
            inizio = _parse_float_sec(tempo_el.attrib.get("Inizio"))
            tbpm = _parse_float_sec(tempo_el.attrib.get("Bpm"))
            if tbpm and tbpm > 60:
                bpm = tbpm
            if inizio is not None and bpm and bpm > 60:
                beat_offset = round(inizio % (60.0 / bpm), 4)

        # Extract cues from <POSITION_MARK> (Type="0" is Cue, Num="-1" is Memory Cue, Num="0..7" are Hot Cues)
        marks: list[dict[str, Any]] = []
        for pm in track_el.findall("POSITION_MARK"):
            start = _parse_float_sec(pm.attrib.get("Start"))
            if start is None:
                continue
            marks.append({
                "sec": start,
                "name": (pm.attrib.get("Name") or "").strip(),
                "num": pm.attrib.get("Num", "-1"),
            })

        mix_in: Optional[float] = None
        mix_out: Optional[float] = None
        if marks:
            marks.sort(key=lambda m: m["sec"])
            for m in marks:
                nm = m["name"].lower()
                if mix_in is None and any(w in nm for w in ("mix in", "mixin", "intro", "in")):
                    mix_in = m["sec"]
                if any(w in nm for w in ("mix out", "mixout", "outro", "out")):
                    mix_out = m["sec"]
            if dur > 30:
                if mix_in is None and marks[0]["sec"] < dur * 0.35:
                    mix_in = marks[0]["sec"]
                if mix_out is None and marks[-1]["sec"] > dur * 0.55:
                    mix_out = marks[-1]["sec"]

        if mix_in is None and mix_out is None and beat_offset is None:
            continue

        for fp in paths:
            row = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == fp).first()
            if row is None:
                continue
            if mix_in is not None:
                row.mix_in_sec = mix_in
            if mix_out is not None:
                row.mix_out_sec = mix_out
            if bpm and bpm >= 70:
                row.bpm = round(bpm, 2)
            if beat_offset is not None:
                row.beat_offset_sec = beat_offset
            row.cue_source = "dj_tag"
            updated_cues += 1

    db.commit()
    return {
        "ok": True,
        "total_xml_tracks": total_xml_tracks,
        "matched_tracks": matched_tracks,
        "updated_cues": updated_cues,
    }
