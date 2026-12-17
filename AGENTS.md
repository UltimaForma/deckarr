---
description: Project guidelines, technical invariants, DJ audio guardrails, and release checklist for Deckarr.
---

# Deckarr — Project Rules

Deckarr is a self-hosted electronic music `*arr` manager (mix series, compilations, loose tracks) paired with a Web Audio Dual-Deck AI DJ player.

## 1. Communication & Collaboration
- **Language:** Always respond in **Dutch** (concise, practical, clear explanations without unnecessary jargon).
- **Roadmap:** Check `TODO.md` before proposing or starting new features, and keep it updated when features are added or finished.
- **No silent destructive actions:** Never auto-delete user audio files from disk without an explicit confirmation flow in the UI.
- **Privacy (Strict):** This repository is hosted on GitHub. **Never** include personal names, private email addresses, local LAN IPs, API keys, passwords, SSH/deploy keys, or user-specific local filesystem paths in any committed file, comment, or example.

## 2. Architecture & Key Files
- **Backend:** Python, FastAPI, SQLAlchemy (SQLite), FFmpeg, librosa, `allin1_infer` (CPU AI music structure).
  - `app/__init__.py` — single source of truth for `__version__`.
  - `app/main.py`, `app/models.py`, `app/schemas.py`, `app/database.py`, `app/config.py`
  - `app/routers/` — API endpoints (`series.py`, `releases.py`, `loose_tracks.py`, `activity.py`, `filesystem.py`, `settings.py`).
  - `app/services/` — core logic (`ai_structure.py`, `audio_analyzer.py`, `dj_cues.py`, `transition_graph.py`, `library_scanner.py`, `importer.py`, `loose_tracks.py`, `album_inspector.py`, `log_buffer.py`, `clients/`, `indexers/`, `metadata/`).
- **Frontend:** Vanilla JS + Web Audio API (no build step / bundler).
  - `app/static/audio_engine.js` — Dual-Deck DJ engine, beatgrid/beatmatching, transitions, waveforms.
  - `app/static/app.js` — SPA UI, modals, settings, queue, player controls.
  - `app/static/styles.css` — styling (dark theme).
  - `app/static/index.html` — shell + versioned `?v=X.Y.Z` script/style tags.

## 3. Hard Technical Invariants (Never Break)
- **Backwards compatibility:** Keep the SQLite database filename `compilarr.db`, all `COMPILARR_*` environment variables, and all `compilarr_*` `localStorage` keys intact so existing installations upgrade without losing data or settings.
- **Docker / Linux non-root runtime:** Deckarr runs inside a Docker container as non-root (`UID:GID 568:568`, port `8687`) on a multi-core CPU-only server (no GPU).
  - All cache, model, and temp directories **must** resolve to writable paths under `/config/...` or `/tmp/...` (never `/`, `/root`, or `/app`).
  - Use `spawn` multiprocessing for PyTorch / `allin1_infer` / librosa workers to avoid fork deadlocks and respect configurable CPU worker limits.
  - Never add mandatory CUDA/GPU dependencies; CPU execution must always work out of the box.
- **SQLite integrity:** Always call `db.flush()` immediately after `db.delete()` before issuing an `UPDATE` that touches unique-constrained columns, and guard release moves/imports against unique slot collisions.
- **Cross-platform paths & encoding:** Write clean UTF-8 files with LF line endings and handle Linux container paths safely.

## 4. DJ Audio Engine & Library Guardrails
- **Streaming FLAC stability (`app/static/audio_engine.js`):**
  - Never call post-`play()` `currentTime` micro-seeks on HTTP-streamed `<audio>` elements (triggers network Range seek stalls that break beat-sync).
  - Never mutate `HTMLAudioElement.playbackRate` in high-frequency loops (<1s) while `preservesPitch = true` (causes Chrome WSOLA buffer resets and audible stuttering).
  - Keep transitions smooth using silent pre-roll lock, clean beatgrids cross-checked against `meta.bpm`, Equal-Power curves, and gentle drift correction.
- **Mixed albums:** Releases with `edition="mixed"` (`is_mixed_album`) must hide IN/OUT cuepoints and always play 0ms Gapless from `0:00`.
- **Series metadata accuracy:** Respect Official MusicBrainz Series (`authoritative` mode) and strict spin-off filtering (`title_belongs_to_series()`) so label spin-offs do not pollute main series.
- **Download automation:** Completed downloads from SABnzbd/qBittorrent must be safely imported into the target library folder before cleanup; failed/incomplete downloads should trigger fallback search logic rather than silently stalling.

## 5. Release & Verification Checklist
Whenever making code changes for a new version:
1. **Version bump:** Update `__version__` in `app/__init__.py`.
2. **Cache busting:** Update `?v=X.Y.Z` on `styles.css`, `audio_engine.js`, and `app.js` in `app/static/index.html` to match `__version__`.
3. **Docs & Roadmap:** Update the version header (and feature summary when relevant) in `README.md`, and move completed items in `TODO.md` into a `## Afgerond in vX.Y.Z` section.
4. **Verification:** Run `node --check` on modified JS files (`app/static/audio_engine.js`, `app/static/app.js`) and `python -m py_compile` on modified Python files before finishing (check `%LOCALAPPDATA%\Programs\Python\Python314\python.exe` and `C:\Program Files\nodejs\node.exe` if not yet on `PATH`).
5. **Deployment reminder:** Briefly note the standard update flow when a release is ready, always giving a ready-to-paste GitHub Desktop commit Summary and the copy-pasteable TrueNAS command without `cd` (since `truenas_admin` lacks `cd` permission on the source folder):
   - GitHub Desktop: Explicitly remind the user to paste the suggested **Summary** (e.g. `vX.Y.Z: short summary of changes`), click **Commit to main**, and then click **Push origin** to send the commit to GitHub.
   - TrueNAS shell: `sudo git -C /mnt/Apps/configs/deckarr/src pull && sudo docker build -t deckarr:local /mnt/Apps/configs/deckarr/src`
   - Dockge: **Edit → Save/Deploy** or **Down → Up** (never plain Restart, so the rebuilt image is used) + browser `Ctrl+F5`.
