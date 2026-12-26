"""DJ Cuepoint reader/writer: reads Serato Markers2, custom DJ tags, Rekordbox XML, and manual IN/OUT cues."""

import base64
import json
import logging
import re
import struct
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote, unquote
from xml.dom import minidom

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


def _remap_export_path(raw_path: str, prefix_from: str = "", prefix_to: str = "") -> str:
    """Remap container paths (e.g. /music/...) to local Windows/macOS DJ paths (e.g. Z:\\Music\\...)."""
    p = str(raw_path or "").strip()
    pf = (prefix_from or "").strip()
    pt = (prefix_to or "").strip()
    if pf and pt:
        p_norm = p.replace("\\", "/")
        pf_norm = pf.replace("\\", "/").rstrip("/")
        if p_norm.lower().startswith(pf_norm.lower()):
            rest = p_norm[len(pf_norm) :]
            if "\\" in pt and "/" not in pt:
                pt_clean = pt.rstrip("\\")
                return pt_clean + rest.replace("/", "\\")
            pt_clean = pt.rstrip("/")
            return pt_clean + rest
    return p


def _path_to_rekordbox_location(path_str: str) -> str:
    """Format an OS path as a Rekordbox-compatible file://localhost/... URI."""
    norm = (path_str or "").replace("\\", "/")
    if norm.startswith("//"):
        # Windows UNC path (\\NAS\share\...) -> file://localhost//NAS/share/...
        encoded = quote(norm, safe="/:@")
        return f"file://localhost{encoded}"
    if len(norm) >= 2 and norm[1] == ":":
        # Windows drive letter (Z:/Music/...) -> file://localhost/Z:/Music/...
        encoded = quote(norm, safe="/:@")
        return f"file://localhost/{encoded}"
    if not norm.startswith("/"):
        norm = "/" + norm
    encoded = quote(norm, safe="/:@")
    return f"file://localhost{encoded}"


def _energy_to_rekordbox_rating(energy_score: Optional[int]) -> str:
    """Map Mixed In Key 1..10 energy score onto Rekordbox 0..255 star ratings (51 per star)."""
    if energy_score is None:
        return "0"
    e = max(1, min(10, int(energy_score)))
    if e <= 2:
        return "51"   # 1 star
    if e <= 4:
        return "102"  # 2 stars
    if e <= 6:
        return "153"  # 3 stars
    if e <= 8:
        return "204"  # 4 stars
    return "255"      # 5 stars


def filter_tracks_by_smart_crate(tracks: list[dict[str, Any]], crate: dict[str, Any]) -> list[dict[str, Any]]:
    """Evaluate a Smart Crate rule definition against a list of Loose Track dicts."""
    q = str(crate.get("search") or "").strip().lower()
    bpm_min = crate.get("bpm_min")
    bpm_max = crate.get("bpm_max")
    energy_min = crate.get("energy_min")
    energy_max = crate.get("energy_max")
    key_raw = str(crate.get("camelot_key") or "").strip().lower()
    key_tokens = [k.strip() for k in re.split(r"[,;/\s]+", key_raw) if k.strip()] if key_raw else []
    flac_only = bool(crate.get("flac_only"))
    ai_only = bool(crate.get("ai_only"))
    exclude_transcodes = bool(crate.get("exclude_transcodes"))

    out: list[dict[str, Any]] = []
    for t in tracks:
        if q:
            hay = f"{t.get('artist') or ''} {t.get('title') or ''} {t.get('file_name') or ''}".lower()
            if q not in hay:
                continue
        if bpm_min is not None and str(bpm_min) != "":
            bv = t.get("bpm")
            if bv is None or float(bv) < float(bpm_min):
                continue
        if bpm_max is not None and str(bpm_max) != "":
            bv = t.get("bpm")
            if bv is None or float(bv) > float(bpm_max):
                continue
        if energy_min is not None and str(energy_min) != "":
            ev = t.get("energy_score")
            if ev is None or int(ev) < int(energy_min):
                continue
        if energy_max is not None and str(energy_max) != "":
            ev = t.get("energy_score")
            if ev is None or int(ev) > int(energy_max):
                continue
        if key_tokens:
            ck = str(t.get("camelot_key") or "").strip().lower()
            mk = str(t.get("musical_key") or "").strip().lower()
            if not any(tok == ck or (len(tok) >= 2 and tok in mk) for tok in key_tokens):
                continue
        if flac_only:
            fmt = str(t.get("format") or "").upper()
            ext = Path(str(t.get("file_path") or "")).suffix.lower()
            if "FLAC" not in fmt and ext not in {".flac", ".wav", ".aiff", ".alac"}:
                continue
        if ai_only:
            if not t.get("ai_analyzed") and t.get("cue_source") not in ("ai_allin1", "manual", "dj_tag"):
                continue
        if exclude_transcodes and t.get("is_transcode") is True:
            continue
        out.append(t)
    return out


def _collect_export_tracks(db: Session, file_paths: Optional[list[str]] = None) -> list[dict[str, Any]]:
    """Fetch full LooseTrackCache + AudioAnalysisCache records for Rekordbox / M3U8 export."""
    query = (
        db.query(LooseTrackCache, AudioAnalysisCache)
        .outerjoin(AudioAnalysisCache, LooseTrackCache.file_path == AudioAnalysisCache.file_path)
    )
    if file_paths:
        wanted = set(file_paths)
        rows = [r for r in query.all() if r[0].file_path in wanted]
        # Preserve caller's explicit track ordering if provided
        order_map = {fp: idx for idx, fp in enumerate(file_paths)}
        rows.sort(key=lambda r: order_map.get(r[0].file_path, 999999))
    else:
        rows = query.order_by(LooseTrackCache.artist.asc(), LooseTrackCache.title.asc()).all()

    items: list[dict[str, Any]] = []
    for lt, aa in rows:
        downbeats: list[float] = []
        segments: list[dict[str, Any]] = []
        if aa is not None:
            try:
                downbeats = [float(x) for x in json.loads(aa.downbeats_json or "[]")]
            except Exception:
                downbeats = []
            try:
                segments = json.loads(aa.segments_json or "[]")
            except Exception:
                segments = []
        items.append({
            "file_path": lt.file_path,
            "file_name": lt.file_name or Path(lt.file_path).name,
            "file_size": int(lt.file_size or 0),
            "artist": lt.artist or "Unknown Artist",
            "title": lt.title or Path(lt.file_path).stem,
            "album": lt.album or "",
            "format": lt.format or Path(lt.file_path).suffix.lstrip(".").upper(),
            "bitrate_kbps": int(lt.bitrate_kbps or 0),
            "sample_rate": int(lt.sample_rate or 44100),
            "duration_sec": float(lt.duration_sec or (aa.duration_sec if aa else 0.0) or 0.0),
            "bpm": float(aa.bpm) if (aa and aa.bpm is not None) else None,
            "camelot_key": (aa.camelot_key or "") if aa else "",
            "musical_key": (aa.musical_key or "") if aa else "",
            "energy_score": int(aa.energy_score) if (aa and aa.energy_score is not None) else None,
            "beat_offset_sec": float(aa.beat_offset_sec) if (aa and aa.beat_offset_sec is not None) else None,
            "mix_in_sec": float(aa.mix_in_sec) if (aa and aa.mix_in_sec is not None) else None,
            "mix_out_sec": float(aa.mix_out_sec) if (aa and aa.mix_out_sec is not None) else None,
            "ai_analyzed": bool(aa and aa.ai_analyzed),
            "cue_source": (aa.cue_source or "heuristic") if aa else "",
            "is_transcode": aa.is_transcode if aa else None,
            "downbeats": downbeats,
            "segments": segments,
        })
    return items


def export_rekordbox_xml(
    db: Session,
    file_paths: Optional[list[str]] = None,
    playlist_name: str = "Deckarr Collection",
    path_prefix_from: str = "",
    path_prefix_to: str = "",
    smart_crates: Optional[list[dict[str, Any]]] = None,
) -> tuple[str, int]:
    """
    Generate a Pioneer/AlphaTheta Rekordbox 6/7-compliant DJ_PLAYLISTS XML containing
    BPM, Camelot Tonality, Energy Star Ratings, AI Bar-1 Downbeat Beatgrids (<TEMPO>),
    Mix-In / Mix-Out & AI Section Hot/Memory Cues (<POSITION_MARK>), and Smart Crate Playlists.
    """
    from app import __version__

    tracks = _collect_export_tracks(db, file_paths=file_paths)

    root = ET.Element("DJ_PLAYLISTS", Version="1.0.0")
    ET.SubElement(root, "PRODUCT", Name="Deckarr", Version=__version__, Company="Deckarr")
    collection = ET.SubElement(root, "COLLECTION", Entries=str(len(tracks)))

    path_to_tid: dict[str, str] = {}
    kind_map = {
        ".flac": "FLAC File",
        ".mp3": "MP3 File",
        ".wav": "WAV File",
        ".m4a": "M4A File",
        ".aiff": "AIFF File",
        ".aif": "AIFF File",
        ".ogg": "OGG File",
    }

    for idx, t in enumerate(tracks, start=1):
        tid = str(idx)
        path_to_tid[t["file_path"]] = tid
        mapped_path = _remap_export_path(t["file_path"], path_prefix_from, path_prefix_to)
        ext = Path(t["file_path"]).suffix.lower()

        comment_parts = []
        if t["energy_score"] is not None:
            comment_parts.append(f"Energy {t['energy_score']}/10")
        if t["ai_analyzed"]:
            comment_parts.append("Deckarr AI TrackSense")
        elif t["cue_source"] == "manual":
            comment_parts.append("Deckarr Manual Cues")

        attrib = {
            "TrackID": tid,
            "Name": t["title"],
            "Artist": t["artist"],
            "Album": t["album"],
            "Kind": kind_map.get(ext, f"{t['format']} File"),
            "Size": str(t["file_size"]),
            "TotalTime": str(int(round(t["duration_sec"]))),
            "AverageBpm": f"{t['bpm']:.2f}" if t["bpm"] else "0.00",
            "BitRate": str(t["bitrate_kbps"]),
            "SampleRate": str(t["sample_rate"]),
            "Tonality": t["camelot_key"] or t["musical_key"] or "",
            "Rating": _energy_to_rekordbox_rating(t["energy_score"]),
            "Comments": " • ".join(comment_parts),
            "Location": _path_to_rekordbox_location(mapped_path),
        }
        tr_el = ET.SubElement(collection, "TRACK", attrib)

        # Beatgrid anchor (<TEMPO>): prefer exact AI Bar-1 downbeat #0 + measured BPM
        bpm_val = t["bpm"]
        if bpm_val and 60.0 <= bpm_val <= 220.0:
            dbs = t["downbeats"]
            inizio = dbs[0] if dbs else (t["beat_offset_sec"] if t["beat_offset_sec"] is not None else 0.0)
            ET.SubElement(
                tr_el,
                "TEMPO",
                Inizio=f"{max(0.0, float(inizio)):.3f}",
                Bpm=f"{bpm_val:.2f}",
                Metro="4/4",
                Battito="1",
            )

        # Hot Cue A (Num="0", green) & Memory Cue (Num="-1") for Mix-In
        if t["mix_in_sec"] is not None and t["mix_in_sec"] >= 0.0:
            s_in = f"{t['mix_in_sec']:.3f}"
            ET.SubElement(
                tr_el, "POSITION_MARK",
                Name="Mix In", Type="0", Start=s_in, Num="0", Red="40", Green="226", Blue="20",
            )
            ET.SubElement(
                tr_el, "POSITION_MARK",
                Name="Mix In", Type="0", Start=s_in, Num="-1",
            )

        # Hot Cue B (Num="1", pink) & Memory Cue (Num="-1") for Mix-Out
        if t["mix_out_sec"] is not None and t["mix_out_sec"] > 5.0:
            s_out = f"{t['mix_out_sec']:.3f}"
            ET.SubElement(
                tr_el, "POSITION_MARK",
                Name="Mix Out", Type="0", Start=s_out, Num="1", Red="244", Green="114", Blue="182",
            )
            ET.SubElement(
                tr_el, "POSITION_MARK",
                Name="Mix Out", Type="0", Start=s_out, Num="-1",
            )

        # Hot Cues C..E for key AI TrackSense sections (First Drop, Breakdown, Buildup)
        if t["segments"]:
            added_kinds: set[str] = set()
            hot_num = 2
            section_defs = [
                (("chorus", "drop", "inst"), "Drop", ("124", "58", "237")),
                (("break", "breakdown"), "Break", ("148", "163", "184")),
                (("bridge", "buildup", "solo"), "Buildup", ("245", "158", "11")),
            ]
            for seg in t["segments"]:
                if hot_num > 5 or not isinstance(seg, dict):
                    continue
                lbl = str(seg.get("label") or "").lower()
                st_sec = float(seg.get("start") or 0.0)
                if st_sec <= 1.0:
                    continue
                for keys, cue_name, (r, g, b) in section_defs:
                    if lbl in keys and cue_name not in added_kinds:
                        added_kinds.add(cue_name)
                        ET.SubElement(
                            tr_el, "POSITION_MARK",
                            Name=cue_name, Type="0", Start=f"{st_sec:.3f}",
                            Num=str(hot_num), Red=r, Green=g, Blue=b,
                        )
                        hot_num += 1
                        break

    # Build <PLAYLISTS> with main exported playlist + all matching Smart Crates
    playlists_el = ET.SubElement(root, "PLAYLISTS")
    root_node = ET.SubElement(playlists_el, "NODE", Type="0", Name="ROOT", Count="1")
    deckarr_folder = ET.SubElement(root_node, "NODE", Name="Deckarr", Type="0", Count="0")

    child_count = 0
    main_pl = ET.SubElement(
        deckarr_folder, "NODE",
        Name=playlist_name or "Deckarr Collection", Type="1", KeyType="0", Entries=str(len(tracks)),
    )
    for t in tracks:
        ET.SubElement(main_pl, "TRACK", Key=path_to_tid[t["file_path"]])
    child_count += 1

    if smart_crates:
        for crate in smart_crates:
            if not isinstance(crate, dict) or not crate.get("name"):
                continue
            matched = filter_tracks_by_smart_crate(tracks, crate)
            if not matched:
                continue
            c_node = ET.SubElement(
                deckarr_folder, "NODE",
                Name=str(crate["name"]), Type="1", KeyType="0", Entries=str(len(matched)),
            )
            for mt in matched:
                ET.SubElement(c_node, "TRACK", Key=path_to_tid[mt["file_path"]])
            child_count += 1

    deckarr_folder.attrib["Count"] = str(child_count)

    rough = ET.tostring(root, encoding="utf-8")
    pretty = minidom.parseString(rough).toprettyxml(indent="  ", encoding="utf-8").decode("utf-8")
    return pretty, len(tracks)


def _camelot_sort_tracks(tracks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Greedy harmonic Camelot + BPM sorter for M3U8 playlist export."""
    cam_re = re.compile(r"^(\d{1,2})([AB])$", re.IGNORECASE)

    def _parse(code: str) -> Optional[tuple[int, str]]:
        m = cam_re.match((code or "").strip())
        if not m:
            return None
        n = int(m.group(1))
        return (n, m.group(2).upper()) if 1 <= n <= 12 else None

    with_meta = [t for t in tracks if t.get("bpm") and _parse(t.get("camelot_key") or "")]
    without_meta = [t for t in tracks if not (t.get("bpm") and _parse(t.get("camelot_key") or ""))]
    if len(with_meta) <= 1:
        return tracks

    with_meta.sort(key=lambda t: (float(t["bpm"]), t["camelot_key"]))
    ordered = [with_meta.pop(0)]
    while with_meta:
        cur = ordered[-1]
        c1 = _parse(cur["camelot_key"])
        b1 = float(cur["bpm"])
        best_i = 0
        best_sc = -1e9
        for i, cand in enumerate(with_meta):
            c2 = _parse(cand["camelot_key"])
            b2 = float(cand["bpm"])
            sc = 0.0
            if c1 and c2:
                diff = min((c2[0] - c1[0]) % 12, (c1[0] - c2[0]) % 12)
                if c1[1] == c2[1] and diff == 0:
                    sc += 55
                elif c1[1] == c2[1] and diff == 1:
                    sc += 50
                elif c1[1] != c2[1] and diff == 0:
                    sc += 45
                elif c1[1] == c2[1] and (c2[0] - c1[0]) % 12 == 2:
                    sc += 28
                else:
                    sc -= 15
            bdiff = b2 - b1
            sc += max(-60.0, 50.0 - abs(bdiff) * 7.0)
            if 0.0 <= bdiff <= 3.0:
                sc += 8.0
            if sc > best_sc:
                best_sc = sc
                best_i = i
        ordered.append(with_meta.pop(best_i))
    return ordered + without_meta


def export_m3u8_playlist(
    db: Session,
    file_paths: Optional[list[str]] = None,
    playlist_name: str = "Deckarr Playlist",
    path_prefix_from: str = "",
    path_prefix_to: str = "",
    harmonic_sort: bool = False,
) -> tuple[str, int]:
    """Generate a UTF-8 #EXTM3U / .m3u8 playlist with optional harmonic sorting & path remapping."""
    tracks = _collect_export_tracks(db, file_paths=file_paths)
    if harmonic_sort:
        tracks = _camelot_sort_tracks(tracks)

    lines = ["#EXTM3U", f"#PLAYLIST:{playlist_name or 'Deckarr Playlist'}"]
    for t in tracks:
        dur_int = int(round(t["duration_sec"] or 0))
        artist = t["artist"] or "Unknown Artist"
        title = t["title"] or Path(t["file_path"]).stem
        meta_bits = []
        if t["bpm"]:
            meta_bits.append(f"BPM={t['bpm']:.1f}")
        if t["camelot_key"]:
            meta_bits.append(f"KEY={t['camelot_key']}")
        if t["energy_score"] is not None:
            meta_bits.append(f"ENERGY={t['energy_score']}")
        if meta_bits:
            lines.append(f"#EXT-X-DECKARR:{','.join(meta_bits)}")
        lines.append(f"#EXTINF:{dur_int},{artist} - {title}")
        lines.append(_remap_export_path(t["file_path"], path_prefix_from, path_prefix_to))

    return "\n".join(lines) + "\n", len(tracks)
