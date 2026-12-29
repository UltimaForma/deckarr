"""REST & WebSocket endpoints for Local Party Sessions & Phone Remote (Radio / Jukebox / Session)."""

from __future__ import annotations

import io
import logging
import time
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import AudioAnalysisCache, LooseTrackCache
from app.services.party_sessions import VALID_MODES, detect_lan_ip, party_manager

logger = logging.getLogger(__name__)
router = APIRouter(tags=["party-sessions"])

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"


class CreateSessionRequest(BaseModel):
    host_name: str = Field(default="Deckarr Host", max_length=60)
    mode: str = Field(default="jukebox")


class UpdateSessionModeRequest(BaseModel):
    host_token: str
    mode: str


class HostStatePushRequest(BaseModel):
    host_token: str
    state: dict[str, Any]


class GuestRequestTrackPayload(BaseModel):
    guest_id: str = Field(default="guest", max_length=48)
    guest_name: str = Field(default="Guest", max_length=32)
    file_path: str


class GuestCommandPayload(BaseModel):
    guest_name: str = Field(default="Remote", max_length=32)
    command: str  # toggle | play | pause | next | prev | mix_now | seek | volume | play_queue_idx | remove_queue_idx
    value: Optional[Any] = None


@router.get("/session/{code}", include_in_schema=False)
def serve_guest_session_page(code: str):
    """Serve the standalone mobile-friendly Guest & Phone Remote UI."""
    return FileResponse(STATIC_DIR / "session_guest.html")


@router.post("/api/sessions")
def create_party_session(payload: CreateSessionRequest, request: Request) -> dict[str, Any]:
    sess = party_manager.create_session(host_name=payload.host_name, mode=payload.mode)
    base_url = str(request.base_url).rstrip("/")
    lan_ip = detect_lan_ip()
    share_url = f"{base_url}/session/{sess.code}"
    if lan_ip and ("127.0.0.1" in base_url or "localhost" in base_url):
        port = request.url.port or 8687
        share_url = f"http://{lan_ip}:{port}/session/{sess.code}"

    return {
        "ok": True,
        "code": sess.code,
        "host_token": sess.host_token,
        "mode": sess.mode,
        "share_url": share_url,
        "qr_url": f"/api/sessions/{sess.code}/qr.svg?url={share_url}",
        "session": sess.public_summary(),
    }


@router.get("/api/sessions")
def list_party_sessions() -> dict[str, Any]:
    return {"sessions": party_manager.list_active()}


@router.get("/api/sessions/{code}")
def get_party_session(code: str) -> dict[str, Any]:
    sess = party_manager.get(code)
    if not sess:
        raise HTTPException(status_code=404, detail="Sessie niet gevonden of beëindigd.")
    return {"session": sess.public_summary()}


@router.get("/api/sessions/{code}/qr.svg")
def get_session_qr_svg(code: str, request: Request, url: str = Query("")) -> Response:
    """Generate a crisp offline SVG QR code for scanning with any phone camera."""
    sess = party_manager.get(code)
    if not sess:
        raise HTTPException(status_code=404, detail="Sessie niet gevonden.")
    target_url = (url or "").strip() or f"{str(request.base_url).rstrip('/')}/session/{sess.code}"
    try:
        import segno  # type: ignore

        qr = segno.make(target_url, error="m")
        buf = io.BytesIO()
        qr.save(buf, kind="svg", scale=6, border=2, dark="#0b0f17", light="#ffffff", xmldecl=False)
        return Response(content=buf.getvalue(), media_type="image/svg+xml")
    except Exception:
        # Clean fallback SVG showing room code if segno isn't installed in dev env
        svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 220">'
            f'<rect width="220" height="220" rx="14" fill="#ffffff"/>'
            f'<text x="110" y="95" text-anchor="middle" font-family="monospace" font-size="14" fill="#334155">DECKARR SESSION</text>'
            f'<text x="110" y="138" text-anchor="middle" font-family="monospace" font-weight="bold" font-size="42" fill="#0b0f17">{sess.code}</text>'
            f'</svg>'
        )
        return Response(content=svg.encode("utf-8"), media_type="image/svg+xml")


@router.put("/api/sessions/{code}/mode")
async def update_session_mode(code: str, payload: UpdateSessionModeRequest) -> dict[str, Any]:
    sess = party_manager.get(code)
    if not sess:
        raise HTTPException(status_code=404, detail="Sessie niet gevonden.")
    if sess.host_token != payload.host_token:
        raise HTTPException(status_code=403, detail="Ongeldige host-token.")
    mode = (payload.mode or "").strip().lower()
    if mode not in VALID_MODES:
        raise HTTPException(status_code=400, detail="Ongeldige modus (radio | jukebox | session).")
    sess.mode = mode
    sess.updated_at = time.time()
    await party_manager.broadcast_state(sess)
    return {"ok": True, "session": sess.public_summary()}


@router.post("/api/sessions/{code}/state")
async def push_host_state(code: str, payload: HostStatePushRequest) -> dict[str, Any]:
    sess = party_manager.get(code)
    if not sess:
        raise HTTPException(status_code=404, detail="Sessie niet gevonden.")
    if sess.host_token != payload.host_token:
        raise HTTPException(status_code=403, detail="Ongeldige host-token.")
    sess.state = payload.state
    sess.updated_at = time.time()
    await party_manager.broadcast_state(sess)
    return {"ok": True}


@router.delete("/api/sessions/{code}")
async def end_party_session(code: str, host_token: str = Query(...)) -> dict[str, Any]:
    sess = party_manager.get(code)
    if not sess:
        raise HTTPException(status_code=404, detail="Sessie niet gevonden.")
    if sess.host_token != host_token:
        raise HTTPException(status_code=403, detail="Ongeldige host-token.")
    for ws in list(sess.guest_sockets.keys()):
        try:
            await ws.send_json({"kind": "session_ended"})
            await ws.close()
        except Exception:
            pass
    party_manager.end_session(code, host_token)
    return {"ok": True}


@router.get("/api/sessions/{code}/search")
def search_tracks_for_guest(
    code: str,
    q: str = Query("", max_length=120),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Allow Jukebox & Session guests to search Deckarr's Loose Tracks library from their phone."""
    sess = party_manager.get(code)
    if not sess:
        raise HTTPException(status_code=404, detail="Sessie niet gevonden.")
    if sess.mode == "radio":
        raise HTTPException(status_code=403, detail="Deze sessie staat in Radio-modus (alleen luisteren).")

    term = (q or "").strip()
    query = db.query(LooseTrackCache)
    if term:
        like = f"%{term}%"
        query = query.filter(
            or_(
                LooseTrackCache.artist.ilike(like),
                LooseTrackCache.title.ilike(like),
                LooseTrackCache.file_name.ilike(like),
            )
        )
    rows = query.order_by(LooseTrackCache.artist.asc(), LooseTrackCache.title.asc()).limit(35).all()
    paths = [r.file_path for r in rows]
    ana_map = {
        a.file_path: a
        for a in db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path.in_(paths)).all()
    } if paths else {}

    tracks = []
    for r in rows:
        a = ana_map.get(r.file_path)
        tracks.append({
            "file_path": r.file_path,
            "artist": r.artist or "",
            "title": r.title or r.file_name,
            "label": f"{r.artist or 'Unknown'} — {r.title or r.file_name}",
            "format": r.format or "",
            "bpm": a.bpm if a else None,
            "camelot_key": a.camelot_key if a else "",
            "energy_score": a.energy_score if a else None,
        })
    return {"tracks": tracks}


@router.post("/api/sessions/{code}/request")
async def guest_request_track(
    code: str,
    payload: GuestRequestTrackPayload,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Queue a guest's track request using Fair Round-Robin Jukebox rotation."""
    sess = party_manager.get(code)
    if not sess:
        raise HTTPException(status_code=404, detail="Sessie niet gevonden.")
    if sess.mode == "radio":
        raise HTTPException(status_code=403, detail="Radio-modus staat geen verzoeknummers toe.")

    lt = db.query(LooseTrackCache).filter(LooseTrackCache.file_path == payload.file_path).first()
    if lt is None:
        raise HTTPException(status_code=404, detail="Track niet gevonden in bibliotheek.")
    ana = db.query(AudioAnalysisCache).filter(AudioAnalysisCache.file_path == lt.file_path).first()
    track_obj = {
        "file_path": lt.file_path,
        "artist": lt.artist or "",
        "title": lt.title or lt.file_name,
        "label": f"{lt.artist or 'Unknown'} — {lt.title or lt.file_name}",
        "format": lt.format or "",
        "bpm": ana.bpm if ana else None,
        "camelot_key": ana.camelot_key if ana else "",
        "musical_key": ana.musical_key if ana else "",
        "energy_score": ana.energy_score if ana else None,
        "loudness_lufs": ana.loudness_lufs if ana else None,
        "replaygain_db": ana.replaygain_db if ana else None,
        "beat_offset_sec": ana.beat_offset_sec if ana else None,
        "mix_in_sec": ana.mix_in_sec if ana else None,
        "mix_out_sec": ana.mix_out_sec if ana else None,
        "is_mixed_album": False,
        "match_reason": f"🎉 Request: {payload.guest_name}",
    }
    try:
        return await party_manager.enqueue_jukebox_request(
            sess=sess,
            guest_id=payload.guest_id,
            guest_name=payload.guest_name,
            track=track_obj,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/api/sessions/{code}/command")
async def guest_send_remote_command(code: str, payload: GuestCommandPayload) -> dict[str, Any]:
    """Send playback/remote control commands (Session mode only — Phone Remote!)."""
    sess = party_manager.get(code)
    if not sess:
        raise HTTPException(status_code=404, detail="Sessie niet gevonden.")
    if sess.mode != "session":
        raise HTTPException(status_code=403, detail="Afstandsbediening is alleen actief in Session-modus.")

    allowed = {"toggle", "play", "pause", "next", "prev", "mix_now", "seek", "volume", "play_queue_idx", "remove_queue_idx"}
    if payload.command not in allowed:
        raise HTTPException(status_code=400, detail="Onbekend commando.")

    delivered = await party_manager.send_to_hosts(
        sess,
        {
            "kind": "host_command",
            "command": payload.command,
            "value": payload.value,
            "guest_name": payload.guest_name,
        },
    )
    return {"ok": True, "delivered": delivered}


@router.websocket("/ws/sessions/{code}")
async def session_websocket(
    websocket: WebSocket,
    code: str,
    role: str = Query("guest"),
    token: str = Query(""),
    name: str = Query("Guest"),
):
    sess = party_manager.get(code)
    if not sess:
        await websocket.close(code=4404, reason="Session not found")
        return

    is_host = role == "host" and token == sess.host_token
    await websocket.accept()

    if is_host:
        sess.host_sockets.add(websocket)
    else:
        sess.guest_sockets[websocket] = {"name": (name or "Guest")[:32]}

    await party_manager.broadcast_state(sess)

    try:
        while True:
            msg = await websocket.receive_json()
            if not isinstance(msg, dict):
                continue
            kind = msg.get("kind")
            if is_host and kind == "state_update" and isinstance(msg.get("state"), dict):
                sess.state = msg["state"]
                sess.updated_at = time.time()
                await party_manager.broadcast_state(sess)
            elif is_host and kind == "request_dispatched":
                req_id = msg.get("request_id")
                for r in sess.jukebox_queue:
                    if r.id == req_id:
                        r.status = "dispatched"
                await party_manager.broadcast_state(sess)
            elif not is_host and kind == "ping":
                await websocket.send_json({"kind": "pong"})
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        if is_host:
            sess.host_sockets.discard(websocket)
        else:
            sess.guest_sockets.pop(websocket, None)
        await party_manager.broadcast_state(sess)
