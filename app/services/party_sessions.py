"""Local Party Sessions & Phone Remote Hub (Radio / Jukebox / Session) with WebSocket sync & fair Jukebox rotation."""

from __future__ import annotations

import asyncio
import logging
import random
import socket
import string
import time
from dataclasses import dataclass, field
from typing import Any, Optional

from fastapi import WebSocket

logger = logging.getLogger(__name__)

VALID_MODES = {"radio", "jukebox", "session"}
_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


@dataclass
class JukeboxRequest:
    id: str
    guest_id: str
    guest_name: str
    track: dict[str, Any]
    created_at: float
    status: str = "queued"  # queued | dispatched


@dataclass
class PartySession:
    code: str
    host_token: str
    host_name: str
    mode: str = "jukebox"  # radio | jukebox | session
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    state: dict[str, Any] = field(default_factory=dict)
    jukebox_queue: list[JukeboxRequest] = field(default_factory=list)
    guest_request_counts: dict[str, int] = field(default_factory=dict)
    host_sockets: set[WebSocket] = field(default_factory=set)
    guest_sockets: dict[WebSocket, dict[str, str]] = field(default_factory=dict)

    def public_summary(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "host_name": self.host_name,
            "mode": self.mode,
            "guest_count": len(self.guest_sockets),
            "host_connected": len(self.host_sockets) > 0,
            "state": self.state,
            "jukebox_requests": [
                {
                    "id": r.id,
                    "guest_name": r.guest_name,
                    "label": r.track.get("label") or f"{r.track.get('artist', '')} — {r.track.get('title', '')}",
                    "bpm": r.track.get("bpm"),
                    "camelot_key": r.track.get("camelot_key"),
                    "energy_score": r.track.get("energy_score"),
                    "file_path": r.track.get("file_path"),
                    "status": r.status,
                }
                for r in self.jukebox_queue[-30:]
            ],
            "updated_at": self.updated_at,
        }


def compute_fair_jukebox_insert_index(
    existing_requests: list[JukeboxRequest],
    guest_id: str,
) -> int:
    """
    Fair round-robin Jukebox rotation:
    - Each guest's N-th pending request sits in Round N (so every guest gets 1st turn before anyone gets a 2nd!).
    - Returns the exact insertion index inside `existing_requests`.
    """
    pending = [r for r in existing_requests if r.status == "queued"]
    my_round = sum(1 for r in pending if r.guest_id == guest_id)

    # Walk through existing_requests tracking each guest's round counter
    seen_per_guest: dict[str, int] = {}
    for idx, req in enumerate(existing_requests):
        if req.status != "queued":
            continue
        r_num = seen_per_guest.get(req.guest_id, 0)
        seen_per_guest[req.guest_id] = r_num + 1
        if r_num > my_round:
            return idx
    return len(existing_requests)


def detect_lan_ip() -> str:
    """Best-effort LAN IP detection for helpful QR share links (falls back to empty string)."""
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.settimeout(0.2)
        sock.connect(("8.8.8.8", 80))
        ip = sock.getsockname()[0]
        sock.close()
        if ip and not ip.startswith("127."):
            return ip
    except Exception:
        pass
    return ""


class PartySessionManager:
    """In-memory manager for active LAN Party & Remote Control sessions."""

    def __init__(self) -> None:
        self._sessions: dict[str, PartySession] = {}

    def _prune_stale(self) -> None:
        cutoff = time.time() - 12 * 3600
        stale = [
            code
            for code, s in self._sessions.items()
            if s.updated_at < cutoff and not s.host_sockets and not s.guest_sockets
        ]
        for code in stale:
            self._sessions.pop(code, None)

    def _gen_code(self) -> str:
        for _ in range(50):
            code = "".join(random.choice(_CODE_ALPHABET) for _ in range(4))
            if code not in self._sessions:
                return code
        return "".join(random.choice(_CODE_ALPHABET) for _ in range(6))

    def _gen_token(self) -> str:
        return "".join(random.choice(string.ascii_letters + string.digits) for _ in range(24))

    def create_session(self, host_name: str = "Deckarr Host", mode: str = "jukebox") -> PartySession:
        self._prune_stale()
        m = (mode or "jukebox").strip().lower()
        if m not in VALID_MODES:
            m = "jukebox"
        code = self._gen_code()
        sess = PartySession(
            code=code,
            host_token=self._gen_token(),
            host_name=(host_name or "Deckarr Host").strip()[:60],
            mode=m,
        )
        self._sessions[code] = sess
        return sess

    def get(self, code: str) -> Optional[PartySession]:
        return self._sessions.get((code or "").strip().upper())

    def end_session(self, code: str, host_token: str) -> bool:
        sess = self.get(code)
        if not sess or sess.host_token != host_token:
            return False
        self._sessions.pop(sess.code, None)
        return True

    def list_active(self) -> list[dict[str, Any]]:
        self._prune_stale()
        return [s.public_summary() for s in self._sessions.values()]

    async def broadcast_state(self, sess: PartySession) -> None:
        payload = {"kind": "session_state", "session": sess.public_summary()}
        dead_guests: list[WebSocket] = []
        for ws in list(sess.guest_sockets.keys()):
            try:
                await ws.send_json(payload)
            except Exception:
                dead_guests.append(ws)
        for ws in dead_guests:
            sess.guest_sockets.pop(ws, None)

        dead_hosts: list[WebSocket] = []
        for ws in list(sess.host_sockets):
            try:
                await ws.send_json(payload)
            except Exception:
                dead_hosts.append(ws)
        for ws in dead_hosts:
            sess.host_sockets.discard(ws)

    async def send_to_hosts(self, sess: PartySession, message: dict[str, Any]) -> bool:
        delivered = False
        dead: list[WebSocket] = []
        for ws in list(sess.host_sockets):
            try:
                await ws.send_json(message)
                delivered = True
            except Exception:
                dead.append(ws)
        for ws in dead:
            sess.host_sockets.discard(ws)
        return delivered

    async def enqueue_jukebox_request(
        self,
        sess: PartySession,
        guest_id: str,
        guest_name: str,
        track: dict[str, Any],
    ) -> dict[str, Any]:
        # Prevent duplicate pending request of the exact same track
        fp = (track.get("file_path") or "").strip()
        if not fp:
            raise ValueError("Ontbrekend trackpad.")
        for existing in sess.jukebox_queue:
            if existing.status == "queued" and existing.track.get("file_path") == fp:
                raise ValueError("Deze track staat al in de Jukebox-wachtrij.")

        req = JukeboxRequest(
            id=f"req_{int(time.time() * 1000)}_{random.randint(100, 999)}",
            guest_id=(guest_id or "guest")[:48],
            guest_name=(guest_name or "Guest").strip()[:32] or "Guest",
            track=track,
            created_at=time.time(),
            status="queued",
        )
        insert_pos = compute_fair_jukebox_insert_index(sess.jukebox_queue, req.guest_id)
        sess.jukebox_queue.insert(insert_pos, req)
        sess.updated_at = time.time()

        # Notify host immediately with exact fair insertion slot (relative to pending requests)
        pending_slot = sum(1 for r in sess.jukebox_queue[:insert_pos] if r.status == "queued")
        await self.send_to_hosts(
            sess,
            {
                "kind": "host_command",
                "command": "jukebox_add",
                "request_id": req.id,
                "guest_name": req.guest_name,
                "fair_slot": pending_slot,
                "track": track,
            },
        )
        await self.broadcast_state(sess)
        return {"ok": True, "request_id": req.id, "position": pending_slot + 1}


party_manager = PartySessionManager()
