"""Automatic Cover Art downloader (Discogs + Cover Art Archive) & audio tag embedder."""

import logging
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

import httpx
from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, ID3
from mutagen.mp4 import MP4, MP4Cover
from sqlalchemy.orm import Session

from app.config import config
from app.models import AudioAnalysisCache, Release
from app.services.importer import _collect_audio_files
from app.services.metadata.aggregator import MetadataAggregator, _pick_best_discogs_hit

logger = logging.getLogger(__name__)


async def download_and_embed_cover(
    db: Session,
    release: Release,
    embed_in_files: bool = True,
) -> dict[str, Any]:
    """
    Resolve high-res cover art from Discogs or Cover Art Archive, save as `cover.jpg`
    inside `release.local_path`, update DB cover_url, and optionally embed in all audio files.
    """
    aggregator = MetadataAggregator.from_db(db)
    image_url = await _resolve_best_cover_url(aggregator, release)

    if not image_url:
        return {"ok": False, "message": f"No cover art found on Discogs or Cover Art Archive for '{release.title}'."}

    img_bytes, content_type = await _download_image_bytes(image_url)
    if not img_bytes:
        return {"ok": False, "message": "Failed to download cover image bytes."}

    is_png = "png" in content_type.lower() or img_bytes[:8] == b"\x89PNG\r\n\x1a\n"
    mime = "image/png" if is_png else "image/jpeg"
    ext = ".png" if is_png else ".jpg"

    saved_path = ""
    embedded_count = 0

    if release.local_path:
        folder = Path(release.local_path)
        if folder.exists() and folder.is_dir():
            cover_file = folder / f"cover{ext}"
            cover_file.write_bytes(img_bytes)
            saved_path = str(cover_file)
            release.cover_url = f"/api/image/local?path={quote(saved_path, safe='')}"
            if release.series and not release.series.cover_url:
                release.series.cover_url = release.cover_url

            if embed_in_files:
                for af in _collect_audio_files(folder):
                    if _embed_cover_in_audio(af, img_bytes, mime):
                        embedded_count += 1
                        # Keep AudioAnalysisCache size/mtime synced so embedded artwork doesn't invalidate scans
                        try:
                            st = af.stat()
                            arow = db.query(AudioAnalysisCache).filter(
                                AudioAnalysisCache.file_path.in_([str(af), str(af.resolve())])
                            ).first()
                            if arow is not None:
                                arow.file_size = st.st_size
                                arow.file_mtime = st.st_mtime
                        except OSError:
                            pass
        else:
            release.cover_url = image_url
    else:
        release.cover_url = image_url

    if release.series and not release.series.cover_url and release.cover_url:
        release.series.cover_url = release.cover_url

    db.commit()
    return {
        "ok": True,
        "cover_url": release.cover_url,
        "saved_path": saved_path,
        "embedded_count": embedded_count,
        "source_url": image_url,
    }


async def _resolve_best_cover_url(aggregator: MetadataAggregator, release: Release) -> str:
    # 1. Existing external URL (if not already local)
    candidates: list[str] = []
    if release.cover_url and release.cover_url.startswith("http"):
        candidates.append(release.cover_url)

    # 2. Discogs master/release primary image (highest quality for electronic music!)
    if release.discogs_master_id:
        try:
            m = await aggregator.discogs._get(f"masters/{release.discogs_master_id}")
            for img in m.get("images") or []:
                uri = img.get("uri") or img.get("resource_url") or ""
                if uri and not uri.endswith("spacer.gif"):
                    candidates.insert(0, uri)
                    break
        except Exception:
            pass
    elif release.discogs_release_id:
        try:
            r = await aggregator.discogs._get(f"releases/{release.discogs_release_id}")
            for img in r.get("images") or []:
                uri = img.get("uri") or img.get("resource_url") or ""
                if uri and not uri.endswith("spacer.gif"):
                    candidates.insert(0, uri)
                    break
        except Exception:
            pass
    else:
        # Auto-search Discogs with strict volume matcher
        q = release.title
        if release.series and release.series.title.lower() not in release.title.lower():
            q = f"{release.series.title} {release.title}"
        try:
            dg = await aggregator.discogs._get("database/search", {"q": q, "per_page": 10})
            best = _pick_best_discogs_hit(dg.get("results") or [], release)
            if best:
                cover = best.get("cover_image") or ""
                if cover and not cover.endswith("spacer.gif"):
                    candidates.insert(0, cover)
        except Exception:
            pass

    # 3. Cover Art Archive via MusicBrainz IDs
    if release.musicbrainz_release_id:
        candidates.append(f"https://coverartarchive.org/release/{release.musicbrainz_release_id}/front-1200")
    if release.musicbrainz_release_group_id:
        candidates.append(f"https://coverartarchive.org/release-group/{release.musicbrainz_release_group_id}/front-500")

    for url in candidates:
        if url:
            return url
    return ""


async def _download_image_bytes(url: str) -> tuple[bytes, str]:
    headers = {"User-Agent": config.musicbrainz_user_agent}
    async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
        resp = await client.get(url, headers=headers)
        if resp.status_code != 200 or len(resp.content) < 500:
            return b"", ""
        return resp.content, resp.headers.get("content-type", "image/jpeg")


def _embed_cover_in_audio(file_path: Path, img_bytes: bytes, mime: str) -> bool:
    ext = file_path.suffix.lower()
    try:
        if ext == ".flac":
            audio = FLAC(str(file_path))
            pic = Picture()
            pic.type = 3  # Front cover
            pic.mime = mime
            pic.desc = "Cover"
            pic.data = img_bytes
            audio.clear_pictures()
            audio.add_picture(pic)
            audio.save()
            return True
        if ext == ".mp3":
            try:
                tags = ID3(str(file_path))
            except Exception:
                tags = ID3()
            tags.delall("APIC")
            tags.add(APIC(encoding=3, mime=mime, type=3, desc="Cover", data=img_bytes))
            tags.save(str(file_path))
            return True
        if ext in {".m4a", ".alac"}:
            mp4 = MP4(str(file_path))
            fmt = MP4Cover.FORMAT_PNG if "png" in mime else MP4Cover.FORMAT_JPEG
            mp4["covr"] = [MP4Cover(img_bytes, imageformat=fmt)]
            mp4.save()
            return True
    except Exception as exc:
        logger.debug("Cover embed failed for %s: %s", file_path.name, exc)
    return False
