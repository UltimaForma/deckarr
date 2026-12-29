"""FastAPI application entrypoint for Compilarr v1.1."""

import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app import __version__
from app.config import config
from app.database import db_session, init_db
from app.routers import activity, dj_sets, filesystem, loose_tracks, releases, series, sessions, settings
from app.services.audio_analyzer import backfill_missing_energy_scores
from app.services.log_buffer import setup_deckarr_logging
from app.services.loose_tracks import relink_orphaned_analysis_cache
from app.services.scheduler import start_scheduler, stop_scheduler

logging.basicConfig(
    level=getattr(logging, config.log_level.upper(), logging.INFO),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
setup_deckarr_logging()

STATIC_DIR = Path(__file__).resolve().parent / "static"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    try:
        with db_session() as db:
            relink_orphaned_analysis_cache(db)
            backfill_missing_energy_scores(db)
    except Exception:
        logging.getLogger(__name__).exception("Startup analysis cache maintenance failed")
    start_scheduler()
    try:
        yield
    finally:
        stop_scheduler()


app = FastAPI(
    title="Deckarr",
    description="Series, Compilation & Electronic Artist *arr manager with Mixed/Unmixed tracking and Loose Tracks curation",
    version=__version__,
    lifespan=lifespan,
)

# Allow Deckarr Desktop Player (Tauri WebView) and local LAN clients to talk to the API & load covers
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(series.router)
app.include_router(releases.router)
app.include_router(loose_tracks.router)
app.include_router(dj_sets.router)
app.include_router(sessions.router)
app.include_router(activity.router)
app.include_router(settings.router)
app.include_router(filesystem.router)

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/", include_in_schema=False)
def serve_index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/favicon.svg", include_in_schema=False)
def serve_favicon():
    return FileResponse(STATIC_DIR / "favicon.svg", media_type="image/svg+xml")


@app.get("/manifest.webmanifest", include_in_schema=False)
def serve_manifest():
    return FileResponse(
        STATIC_DIR / "manifest.webmanifest",
        media_type="application/manifest+json",
        headers={"Cache-Control": "no-cache"},
    )


@app.get("/sw.js", include_in_schema=False)
def serve_service_worker():
    return FileResponse(
        STATIC_DIR / "sw.js",
        media_type="application/javascript",
        headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"},
    )


@app.get("/health", tags=["system"])
def health_check():
    return {"status": "ok", "app": "deckarr", "version": __version__}
