"""In-memory ring buffer + persistent rotating file logger for Deckarr Settings -> Logs."""

import logging
import re
import threading
from collections import deque
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

from app.config import config

_LOG_LOCK = threading.Lock()
_LOG_RING: deque[dict[str, Any]] = deque(maxlen=1200)
_SETUP_DONE = False
_SECRET_RE = re.compile(r"((?:apikey|api_key|token|x-plex-token|password)=)[^&\s\"']+", re.IGNORECASE)


def _redact_secrets(text: str) -> str:
    return _SECRET_RE.sub(r"\1***", text)


class RingBufferHandler(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        try:
            msg = _redact_secrets(record.getMessage())
            if record.exc_info:
                msg = f"{msg}\n{_redact_secrets(self.formatException(record.exc_info))}"
            entry = {
                "ts": datetime.fromtimestamp(record.created, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
                "level": record.levelname,
                "logger": record.name,
                "message": msg,
            }
            with _LOG_LOCK:
                _LOG_RING.append(entry)
        except Exception:
            pass


class _RedactFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            if isinstance(record.msg, str) and _SECRET_RE.search(record.msg):
                record.msg = _redact_secrets(record.msg)
            if record.args:
                if isinstance(record.args, tuple):
                    record.args = tuple(_redact_secrets(a) if isinstance(a, str) else a for a in record.args)
                elif isinstance(record.args, dict):
                    record.args = {k: (_redact_secrets(v) if isinstance(v, str) else v) for k, v in record.args.items()}
        except Exception:
            pass
        return True


def get_log_file_path() -> Path:
    return config.config_dir / "deckarr.log"


def setup_deckarr_logging() -> None:
    """Attach both in-memory ring buffer and persistent /config/deckarr.log rotating file handler."""
    global _SETUP_DONE
    if _SETUP_DONE:
        return
    _SETUP_DONE = True

    root = logging.getLogger()
    level = getattr(logging, config.log_level.upper(), logging.INFO)
    root.setLevel(level)

    fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s")

    ring_handler = RingBufferHandler()
    ring_handler.setLevel(logging.DEBUG)
    root.addHandler(ring_handler)

    # Quiet noisy every-minute polling loggers so Settings -> Logs stays crisp and readable
    for noisy in ("httpx", "httpcore", "apscheduler.executors.default", "apscheduler.scheduler"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

    try:
        log_path = get_log_file_path()
        log_path.parent.mkdir(parents=True, exist_ok=True)
        fh = RotatingFileHandler(str(log_path), maxBytes=2 * 1024 * 1024, backupCount=2, encoding="utf-8")
        fh.setLevel(logging.INFO)
        fh.setFormatter(fmt)
        fh.addFilter(_RedactFilter())
        root.addHandler(fh)
    except Exception:
        pass


def get_recent_logs(level: str = "", q: str = "", limit: int = 400) -> list[dict[str, Any]]:
    with _LOG_LOCK:
        items = list(_LOG_RING)

    lvl = (level or "").strip().upper()
    if lvl in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"):
        if lvl == "WARNING":
            items = [i for i in items if i["level"] in ("WARNING", "ERROR", "CRITICAL")]
        elif lvl == "ERROR":
            items = [i for i in items if i["level"] in ("ERROR", "CRITICAL")]
        else:
            items = [i for i in items if i["level"] == lvl]

    needle = (q or "").strip().lower()
    if needle:
        items = [
            i for i in items
            if needle in i["message"].lower() or needle in i["logger"].lower() or needle in i["level"].lower()
        ]

    # Newest first for instant visibility in Settings -> Logs
    return list(reversed(items[-max(1, min(1200, limit)) :]))


def clear_logs() -> None:
    with _LOG_LOCK:
        _LOG_RING.clear()
    try:
        p = get_log_file_path()
        if p.exists():
            p.write_text("", encoding="utf-8")
    except Exception:
        pass
