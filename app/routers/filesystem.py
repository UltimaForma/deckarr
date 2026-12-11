"""Server-side filesystem browser & folder validator (Lidarr/Sonarr-style folder picker)."""

import os
import shutil
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.database import get_db
from app.utils import get_setting, sanitize_filename

router = APIRouter(prefix="/api/fs", tags=["filesystem"])

COMMON_MOUNT_CANDIDATES = [
    "/allmusic",
    "/music",
    "/data",
    "/data/downloads",
    "/data/downloads/complete",
    "/downloads",
    "/media",
    "/mnt",
]


class MkdirRequest(BaseModel):
    path: str


class ValidateFoldersRequest(BaseModel):
    root_folder: str = ""
    downloads_folder: str = ""
    folder_artist_albums: str = ""
    folder_series_mixed: str = ""
    folder_series_unmixed: str = ""
    folder_compilations: str = ""
    folder_loose_tracks: str = ""


def resolve_library_folder(root_folder: str, value: str, default_sub: str) -> Path:
    """
    If `value` is an absolute path (e.g. '/allmusic/Trance/Series (Mixed)'), use it directly.
    Otherwise join it cleanly under `root_folder`.
    """
    raw = (value or "").strip() or default_sub
    p = Path(raw)
    if p.is_absolute():
        return p
    base = Path((root_folder or "./music").strip())
    return base / raw


def _dir_status(path: Path) -> dict[str, Any]:
    exists = path.exists() and path.is_dir()
    writable = False
    free_bytes = 0
    error = ""

    if exists:
        writable = os.access(str(path), os.W_OK | os.R_OK)
        try:
            free_bytes = shutil.disk_usage(str(path)).free
        except Exception:
            free_bytes = 0
        if not writable:
            error = "Directory exists but is not writable by Deckarr (check TrueNAS ACL / UID:GID)"
    else:
        # Check nearest existing ancestor to see if Compilarr can create this directory
        ancestor = path.parent
        while ancestor != ancestor.parent and not ancestor.exists():
            ancestor = ancestor.parent
        if ancestor.exists():
            can_create = os.access(str(ancestor), os.W_OK)
            try:
                free_bytes = shutil.disk_usage(str(ancestor)).free
            except Exception:
                free_bytes = 0
            if not can_create:
                error = f"Parent '{ancestor}' is not writable (cannot auto-create)"
        else:
            error = "Mount point not found inside container"

    return {
        "resolved_path": str(path),
        "exists": exists,
        "writable": writable,
        "free_bytes": free_bytes,
        "error": error,
    }


def _discover_quick_roots(db: Session) -> list[dict[str, Any]]:
    candidates: list[str] = []
    for key in (
        "root_folder",
        "downloads_folder",
        "folder_artist_albums",
        "folder_series_mixed",
        "folder_series_unmixed",
        "folder_compilations",
        "folder_loose_tracks",
    ):
        val = get_setting(db, key, "").strip()
        if val and Path(val).is_absolute():
            candidates.append(val)
    candidates.extend(COMMON_MOUNT_CANDIDATES)
    candidates.append("/")

    seen: set[str] = set()
    roots: list[dict[str, Any]] = []
    for raw in candidates:
        p = Path(raw)
        norm = str(p)
        if norm in seen or not p.exists() or not p.is_dir():
            continue
        seen.add(norm)
        free_bytes = 0
        try:
            free_bytes = shutil.disk_usage(norm).free
        except Exception:
            pass
        roots.append({
            "path": norm,
            "label": norm,
            "writable": os.access(norm, os.W_OK),
            "free_bytes": free_bytes,
        })
    return roots


@router.get("/browse")
def browse_filesystem(
    path: str = Query("", description="Directory to browse"),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Browse directories mounted inside the Compilarr container."""
    quick_roots = _discover_quick_roots(db)

    raw = path.strip()
    if not raw:
        # Start at configured root_folder if it exists, otherwise first mounted quick root
        configured_root = get_setting(db, "root_folder", "").strip()
        if configured_root and Path(configured_root).exists():
            target = Path(configured_root)
        elif quick_roots:
            target = Path(quick_roots[0]["path"])
        else:
            target = Path("/")
    else:
        target = Path(raw)
        if not target.exists():
            # Walk up to nearest existing parent so the browser still opens helpfully
            fallback = target.parent
            while fallback != fallback.parent and not fallback.exists():
                fallback = fallback.parent
            target = fallback if fallback.exists() else Path("/")

    if target.is_file():
        target = target.parent

    directories: list[dict[str, Any]] = []
    read_error = ""
    try:
        entries = sorted(target.iterdir(), key=lambda e: e.name.lower())
        for entry in entries:
            try:
                if not entry.is_dir():
                    continue
                if entry.name.startswith(".") and entry.name not in {".config"}:
                    continue
                directories.append({
                    "name": entry.name,
                    "path": str(entry),
                    "writable": os.access(str(entry), os.W_OK),
                })
            except PermissionError:
                continue
    except PermissionError:
        read_error = f"Permission denied reading '{target}'"
    except Exception as exc:
        read_error = str(exc)

    parent_path = str(target.parent) if target.parent != target else ""
    status = _dir_status(target)

    return {
        "current_path": str(target),
        "parent_path": parent_path,
        "writable": status["writable"],
        "free_bytes": status["free_bytes"],
        "error": read_error or status["error"],
        "quick_roots": quick_roots,
        "directories": directories,
    }


@router.post("/mkdir")
def create_directory(payload: MkdirRequest) -> dict[str, Any]:
    """Create a new folder inside a mounted directory."""
    raw = payload.path.strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Path is required")

    target = Path(raw)
    if not target.is_absolute():
        raise HTTPException(status_code=400, detail="Please provide an absolute path (starting with /)")

    # Sanitize only the leaf folder name
    clean_leaf = sanitize_filename(target.name)
    final_path = target.parent / clean_leaf
    try:
        final_path.mkdir(parents=True, exist_ok=True)
    except PermissionError:
        raise HTTPException(status_code=403, detail=f"Permission denied creating '{final_path}' (check TrueNAS ACL / UID:GID)")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    return {"ok": True, "path": str(final_path), **_dir_status(final_path)}


@router.post("/validate")
def validate_folders(payload: ValidateFoldersRequest) -> dict[str, Any]:
    """Validate all configured library & download folders and return live status/free space."""
    root = payload.root_folder.strip() or "/allmusic"
    checks = {
        "root_folder": Path(root),
        "downloads_folder": Path(payload.downloads_folder.strip() or "/data/downloads/complete"),
        "folder_artist_albums": resolve_library_folder(root, payload.folder_artist_albums, "Artist Albums"),
        "folder_series_mixed": resolve_library_folder(root, payload.folder_series_mixed, "Series (Mixed)"),
        "folder_series_unmixed": resolve_library_folder(root, payload.folder_series_unmixed, "Series (Unmixed)"),
        "folder_compilations": resolve_library_folder(root, payload.folder_compilations, "Compilations"),
        "folder_loose_tracks": resolve_library_folder(root, payload.folder_loose_tracks, "Loose Tracks"),
    }
    return {key: _dir_status(p) for key, p in checks.items()}


@router.post("/init-folders")
def initialize_library_folders(payload: ValidateFoldersRequest) -> dict[str, Any]:
    """Create any missing directories among the 5 configured library folders."""
    root = payload.root_folder.strip() or "/allmusic"
    targets = {
        "folder_artist_albums": resolve_library_folder(root, payload.folder_artist_albums, "Artist Albums"),
        "folder_series_mixed": resolve_library_folder(root, payload.folder_series_mixed, "Series (Mixed)"),
        "folder_series_unmixed": resolve_library_folder(root, payload.folder_series_unmixed, "Series (Unmixed)"),
        "folder_compilations": resolve_library_folder(root, payload.folder_compilations, "Compilations"),
        "folder_loose_tracks": resolve_library_folder(root, payload.folder_loose_tracks, "Loose Tracks"),
    }

    created: list[str] = []
    errors: list[str] = []
    statuses: dict[str, Any] = {}

    for key, path in targets.items():
        if not path.exists():
            try:
                path.mkdir(parents=True, exist_ok=True)
                created.append(str(path))
            except Exception as exc:
                errors.append(f"{path}: {exc}")
        statuses[key] = _dir_status(path)

    return {
        "ok": len(errors) == 0,
        "created": created,
        "errors": errors,
        "statuses": statuses,
    }
