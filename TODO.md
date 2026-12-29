# Deckarr — Roadmap & Changelog Notes

## Upcoming Features (To-Do)

*All planned roadmap items through v2.20.0 are complete! New ideas can be added here.*

## Completed in v2.20.0
- [x] **Local Party Sessions & Phone Remote (`party_sessions.py`, `routers/sessions.py`, `session_guest.html`, `app.js`, `desktop/ui/app.js`, `requirements.txt`):**
  - Added server-hosted WebSocket & REST Party Session hub (`POST /api/sessions`, `/ws/sessions/{code}`, `/session/{code}`, offline SVG QR code `/api/sessions/{code}/qr.svg` via `segno`) usable by both **Web UI** and **Windows Desktop Player** as Host.
  - Supports 3 live-switchable modes: **Radio** (read-only Now Playing + Up Next), **Jukebox** (mobile library search + **Fair Round-Robin Queue Rotation** so every guest gets an equal turn, auto-mixed by Auto-DJ), and **Session / Phone Remote** (full playback, Mix Now, seek, volume, and queue control from any phone on LAN).
- [x] **Interactive Player Skins, Fullscreen Club Visualizers & Live Audio Input (`app/static/visualizer.js`, `desktop/ui/visualizer.js`, `app.js`, `desktop/ui/app.js`):**
  - Added 1-click **`✨ Skins`** (hotkey `V`) fullscreen mode in both Web UI and Desktop Player with 3 live audio-reactive skins: **💿 Vinyl / CDJ Platter** (spinning 33⅓ RPM record with artwork label, interactive tonearm pause/play, and groove-drop seek), **📼 Analog Studio VU-Meter & Cassette** (dual warm-backlit `-20..+3 dB` VU needles + spinning spools), and **🌌 Club Spectrum & Kick Pulse** (radial & mirrored 64-band theme-adaptive FFT spectrum + bass-reactive shockwave).
  - Added 1-click **🎙 Live Audio Input** toggle inside the Visualizer using Web Audio `getUserMedia` (mic / line-in / mixer) so visualizers & analog VU needles react in real time to external vinyl, hardware, or room audio.

## Completed in v2.19.0
- [x] **Offline Mode & "Keep Played Music" Smart Cache (`desktop/src-tauri/src/cache.rs`, `desktop/src-tauri/src/audio/decoder.rs`, `desktop/src-tauri/src/audio/engine.rs`, `desktop/src-tauri/src/lib.rs`, `desktop/ui/`):**
  - Added a local SSD Smart Cache (`%LOCALAPPDATA%\Deckarr\OfflineCache\`) with configurable GB storage budget (`2–100 GB`), **Keep Played Music** automatic LRU caching (never evicts pinned tracks), local caching of `/api/audio/analyze` TrackSense JSON (segments, AI downbeats, BPM, Camelot Key & Cues), and background batch **Pin for Offline** jobs with live progress & cancel support.
  - Added 1-click **`📌 Pin Offline`** buttons across **Loose Tracks / Smart Crates**, **Albums**, and **DJ Sets**, plus a dedicated **`💾 Offline & Cache`** view with Offline Mode toggle, Pinned vs Auto-Cache storage meter, Pinned Collection cards (*Play* / *Mix Offline* / *Unpin*), and a searchable Offline Library with `[A]`/`[B]` Dual-Deck DJ Mode loading.
- [x] **Client-Side EBU R128 Loudness & Peak Fallback in Rust (`desktop/src-tauri/src/audio/decoder.rs`, `desktop/src-tauri/src/audio/engine.rs`):**
  - Added fast single-pass ITU-R BS.1770-4 K-weighted dual-gate loudness (`LUFS`), `-14 LUFS` ReplayGain, 4× Catmull-Rom True-Peak (`dBTP`), and 480-bin waveform peak extraction directly inside Symphonia decoding whenever server analysis isn't present yet — eliminating volume jumps on newly added tracks, fresh DJ sets, and offline files.

## Completed in v2.18.0
- [x] **SoundCloud / Mixcloud / YouTube DJ Sets & Radio Shows Downloader (`yt-dlp` + Auto `.cue`) (`requirements.txt`, `models.py`, `database.py`, `dj_sets.py`, `routers/dj_sets.py`, `scheduler.py`, `app.js`, `index.html`, `styles.css`, `desktop/ui/`):**
  - Added `DjSetSubscription` & `DjSetItem` tables and a background `yt-dlp` + FFmpeg downloader storing audio, embedded cover art, and auto-generated `.cue` chapter sheets inside `<Music Dir>/DJ Sets/`.
  - Added 1-click **Followed Radio Shows & Artists** subscriptions (auto-checked every 6 hours by APScheduler + manual `Check Now`) with curated presets (*ASOT*, *ABGT*, *Anjunadeep Edition*, *Pure Trance Radio*, *FSOE*, *Global DJ Broadcast*).
  - Automatically parses description timestamps, YouTube/SoundCloud chapters, or pasted tracklists into clickable waveform `.cue` chapters and feeds every tracklist into the **DJ Transition Brain**. Also exposed downloaded DJ Sets directly inside the **Desktop Player** sidebar.
- [x] **Set Tracklist → "Grab Missing Tracks" & Local FLAC Remake (`dj_sets.py`, `routers/dj_sets.py`, `app.js`):**
  - Inspect any downloaded DJ set or pasted 1001Tracklists / SoundCloud / YouTube tracklist (`POST /api/dj-sets/inspect-tracklist` & `GET /api/dj-sets/{id}/inspect`) with live `✓ In Loose` (with format/BPM/Camelot + instant `▶ Play`), `✓ Owned Album`, `Missing`, and `ID` badges.
  - Added 1-click **`🔍 Grab → Loose`** per missing track, **`⚡ Auto-Grab Missing (Top 10)`** batch Soulseek/Prowlarr grabbing (`POST /api/dj-sets/grab-missing`), and 1-click **`🎧 Play Local FLAC Remake`** launching all matched local lossless tracks in exact set order in DJ Automix mode.
- [x] **Electronic Charts & Discover (`charts.py`, `routers/dj_sets.py`, `app.js`, `index.html`, `styles.css`):**
  - Added `GET /api/charts` covering 6 electronic genres (*Trance*, *Progressive House*, *Melodic Techno*, *Deep House*, *Techno*, *Psytrance*) blending Deezer, Apple Music, optional Last.fm tag charts, and optional Discogs Wanted releases with 1-hour caching and live local ownership matching, ownership filters (*All / Missing / Owned*), **`🔍 Grab → Loose`**, **`⚡ Auto-Grab Top 5 Missing`**, and **`🎤 Artist Discography`** links.

## Completed in v2.17.0
- [x] **Phase 3 — Expandable Dual-Deck DJ Mode, 4-Channel Headphone Cue (PFL) & USB-MIDI Controller Support (`desktop/src-tauri/src/audio/`, `desktop/src-tauri/src/midi.rs`, `desktop/src-tauri/src/lib.rs`, `desktop/ui/dj_console.js`, `desktop/ui/dj_console.css`, `desktop/ui/app.js`, `desktop/ui/index.html`):**
  - **1-Click Expandable Dual-Deck DJ Console (`🎛 DJ Mode` / shortcut `D`):** Expand a club-grade Dual-Deck performance console right above your library (Split-View or `⛶ Fullscreen`) with 60 FPS stacked zoomed beatgrid waveforms, live phase-lock meter, clickable TrackSense overview bars, Play/Pause, Pioneer momentary `CUE`, `SYNC` (closed-loop Beatgrid PLL), Pitch-Bend `−`/`+`, Tempo slider (`±16%`), 2× Trim + 3-Band EQ rotary knobs with `K` Kill switches, 2× Bipolar Pioneer Color Filter (`LPF ↔ HPF`), Channel Faders + vertical VU meters, Crossfader (`Constant Power` / `Linear` / `Sharp Cut`), 1-click **`⚡ Auto-Mix`**, and **`[A]`/`[B]`** deck load buttons across Loose Tracks, Albums, and Live DJ Suggestions.
  - **Hybrid 4-Channel Master + Headphone Cue (PFL) WASAPI Audio Router:** Added dual-bus `DualBusFrame { master, cue }` rendering with pre-fader PFL taps, equal-power `Cue ↔ Master` blend (pre-master-volume), soft headphone ceiling, and 4 output modes: **`StereoOnly`** (bit-perfect passthrough), **`Quad4ch`** (`KSAUDIO_SPEAKER_QUAD` Ch 1–2 Master / Ch 3–4 Headphones for Pioneer DDJ-FLX4 & 4ch interfaces), **`DualDevice`** (Master DAC + 2nd WASAPI Headphone DAC via lock-free SPSC ring buffer with PI clock-drift resampler), and **`SplitMono`** (L=Master / R=Cue for DJ splitter cables). Live Mix Recording always taps clean Master only.
  - **Native Rust USB-MIDI Engine (`midir = "0.11.2"` WinMM) + Pioneer DDJ-FLX4 Plug-and-Play & MIDI Learn:** Built-in sub-millisecond **Pioneer/AlphaTheta DDJ-FLX4** preset (14-bit CC faders, Trim, 3-band EQ, Smart CFX Filter, Tempo & Crossfader; relative Jog Wheel & Browse Encoder; Play/Cue/Sync/PFL/Load/Hot-Cue pads; 30 Hz bidirectional LED & Channel VU feedback; automatic USB hot-plug reconnect) plus JSON custom profiles and interactive **MIDI Learn** in *Audio / DAC & USB-MIDI* settings.

## Completed in v2.16.0
- [x] **Smart Crates (`loose_tracks.py`, `dj_cues.py`, `app.js`, `styles.css`, `desktop/ui/`):**
  - Added server-persisted Smart Crates (`GET/POST/DELETE /api/smart-crates`, pre-seeded with *Peak-Time Trance*, *Warm-Up & Deep*, *AI TrackSense FLAC*, and *Afterhours Chill*) filtering on BPM range, single or comma-separated Camelot Keys (`8A, 9A, 7A`), Energy Score (`1–10`), Lossless/FLAC only, AI TrackSense/DJ Cues only, Fake-FLAC exclusion, keywords, and an optional default **DJ Set Arc**.
  - Added a live **Smart Crates bar** in Loose Tracks (synced to both **Web UI** and **Desktop Player**) with live matching track counts, **`+ Save Crate`** (pre-filled from active filters), **`🎧 Mix Crate`** (harmonically sorted + applies the crate's DJ Set Arc), edit, and delete.
- [x] **Rekordbox XML & M3U8 Export (`dj_cues.py`, `loose_tracks.py`, `app.js`):**
  - Added `POST /api/audio/export/rekordbox` generating Pioneer/AlphaTheta Rekordbox 6/7-compliant `DJ_PLAYLISTS` XML with BPM, Camelot Tonality, Energy star ratings (`51–255`), AI Bar-1 `<TEMPO>` beatgrid anchors, Mix-In/Mix-Out Hot & Memory cues, AI Drop/Break/Buildup Hot cues, and all saved **Smart Crates** exported as Rekordbox playlists.
  - Added `POST /api/audio/export/m3u8` generating UTF-8 `#EXTM3U` playlists with optional **Camelot + BPM Harmonic Sort**.
  - Added an **Export Rekordbox XML / M3U8** modal (accessible from Loose Tracks `🛠️ Scan & Tools ▾` and the Smart Crates bar) with scope selection (*All / Active Crate / Selected*) and remembered Docker→Windows/macOS **Path Prefix Remapping** (e.g. `/music` → `Z:\Music`).
- [x] **Live Mix Recording Fix (`loose_tracks.py`):** Fixed `get_setting` import inside `_get_recorded_mixes_dir()` to use `app.utils`.

## Completed in v2.15.0
- [x] **Live Mix Recording (`🔴 Rec Mix` + Automatic `.cue` Tracklist) (`loose_tracks.py`, `audio_engine.js`, `app.js`, `index.html`, `styles.css`, `desktop/src-tauri/`, `desktop/ui/`):**
  - Added a studio-level **`🔴 Rec Mix`** recorder tapped post-EQ / post-ReplayGain / post-True-Peak Limiter and **pre-volume/mute** so your listening volume never affects the recorded mix level.
  - Automatically logs every track transition (timed cleanly to the Bar-1 Bass-Drop / deck handover) into a standards-compliant **`.cue`** sheet (`INDEX 01 MM:SS:FF`) plus a readable `.txt` tracklist.
  - **Web UI & Server Exporter (`POST /api/audio/recordings/save`):** Stop recording to open the **Save Recorded DJ Mix** modal, edit mix title / DJ name, copy the tracklist, download locally immediately, or transcode via server FFmpeg into **MP3 320 kbps (Car & Plexamp)**, **FLAC Lossless**, **M4A 256 kbps**, or **WAV** inside `<Music Dir>/Recorded Mixes/` with instant 1-click playback (including clickable CUE chapters) and file downloads.
  - **Desktop Player Native Lossless Recorder:** Added lock-free background 16-bit Stereo PCM `.wav` + `.cue` + `.txt` recording in Rust (`start_mix_recording` / `stop_mix_recording`) directly to `Music\Deckarr Mixes\`.

## Completed in v2.14.0
- [x] **Energy Score (1–10) & DJ Set Arc (`models.py`, `database.py`, `audio_analyzer.py`, `loose_tracks.py`, `album_inspector.py`, `main.py`, `app.js`, `audio_engine.js`, `desktop/ui/`):**
  - Added `energy_score` (`1..10`, Mixed In Key-style electronic energy rating computed from BPM drive, gated LUFS loudness density, waveform body/drop envelope, and kick-drum transient punch / AI drop structure) with safe in-place SQLite migration (`ALTER TABLE`) and instant zero-disk-I/O startup backfill (`backfill_missing_energy_scores`) for all previously analyzed tracks.
  - Added 5 configurable **DJ Set Arc** progressions (`⚖️ Natural Flow`, `🌅 Warm-Up`, `🔥 Peak-Time`, `🌊 Wave`, `🌙 Afterhours`) directly into `/api/audio/automix/pick` and `/api/audio/automix/suggest` — shaping both opener selection and track-to-track energy/BPM trajectories alongside Camelot Key harmony and the DJ Transition Brain.
  - Added color-coded **`⚡ E1–E10`** energy badges across the Player Bar, Loose Tracks table (with a quick **Energy Filter**: Chill / Warm-Up / Club / Peak), Album Track Drawer, Up Next Queue, and Live DJ Suggestions, plus live Set Arc switchers in both **Web UI** and **Desktop Player**.

## Completed in v2.13.0
- [x] **Dual-Deck Stacked Waveforms during Transitions (`audio_engine.js`, `app.js`, `index.html`, `styles.css`, `desktop/src-tauri/src/audio/`, `desktop/ui/`):**
  - As soon as a DJ transition or Crossfade starts (in both **Web UI** and **Desktop Player**), Deck B automatically slides open directly underneath Deck A (djay Pro 6-style) displaying its full TrackSense colored sections, pixel-locked 4-bar phrase gridlines, `IN`/`OUT` cues, live playhead, and highlighted transition zone with exact Bar-1 **`SWAP`** marker on both decks.
  - Added a real-time **Live DJ Automation Strip** right between Deck A and Deck B showing the active transition style (`🎛 BASS-SWAP`, `🌊 ECHO OUT`, `🎚 FILTER BLEND`, `⚡ DROP-SWAP`, `✨ REVERB WASH`, `🔀 CROSSFADE`), live transition timeline with glowing Bar-1 Bass-Drop tick & countdown (`Swap in X.Xs` → `🔥 BASS DROPPED`), and live Deck A/B **Volume**, **Bass**, and active **FX** (`ECHO`, `REV`, `HPF`, `LPF`) meters running smoothly at 60 FPS (Web) / 16 Hz native telemetry (Desktop Rust).
  - Kept 0 ms Gapless and Mixed albums clean and undisturbed (single-deck wavebar without popping Deck B).

## Completed in v2.12.0
- [x] **"Up Next" Queue & Live DJ Suggestions (`loose_tracks.py`, `audio_engine.js`, `index.html`, `app.js`, `styles.css`, `desktop/ui/`):**
  - Added `POST /api/audio/automix/suggest` sharing the Auto-DJ scoring engine (DJ Transition Brain + Camelot Wheel harmonic compatibility + BPM beatmatch proximity + AI/DJ Cues + artist diversity) to return the **Top 5 best-matching next tracks** with match percentages (`%`) and color-coded reason tags.
  - Added an expandable **`📜 Up Next`** slide-up panel in the Web UI (and upgraded the Desktop Player **Wachtrij** view + player bar pill) with **drag-and-drop & ↑/↓ reordering**, skip/remove, **`+ Auto-Fill 3`**, collapsible played history, and live Deck B standby preload invalidation (`invalidateStandbyPreload()`) whenever the immediate next track changes.
  - Live DJ Suggestions let you toggle matching against the **Current** track or **Queue End**, refresh fresh alternatives (`🔄`), and add any suggestion with **`+ Next`**, **`+ End`**, or instant beatmatched **`🎛 Mix`**.
- [x] **1-Click "Start DJ Radio from this Track" (`app.js`, `desktop/ui/app.js`):**
  - Added a **`📻`** DJ Radio button directly on every track row in **Loose Tracks** and unmixed **Albums / Series / Compilations**, plus a **`📻 DJ Radio`** button in the Up Next header to seamlessly seed a harmonic 5-track Auto-DJ queue after the currently playing track without interrupting playback.

## Completed in v2.11.0
- [x] **True Club-DJ Transitions — Mids & Highs In First + Crisp Bar-1 Bass-Drop (`app/static/audio_engine.js`, `desktop/src-tauri/src/audio/engine.rs`, `desktop/src-tauri/src/audio/mod.rs`, `desktop/ui/app.js`):**
  - Replaced early dip-and-swell Equal-Power crossfades and muffled `520–850 Hz` LPF sweeps across all 5 Automix styles with authentic club-DJ 3-band EQ mixing: Track A now stays at **100% full energy** right up to the Bar-1 swap downbeat (preferring TrackSense AI `outro`/`break` section boundaries when present), while Track B's **Mids & Highs** rise clearly and brightly beforehand with its bass fully killed (`260 Hz` high-pass + `-22 dB` low-shelf).
  - Replaced the slow 2-beat bass crossfade with a crisp **~150 ms Bar-1 Bass-Drop** right after Beat 4 (Track A bass out, Track B bass full in at `1.00`), followed by a smooth post-swap fade-out of Track A's remaining Mids & Highs (and optional gentle `950 Hz` HPF tail) — completely eliminating the mid-transition volume dip.
  - Tuned `Smart Auto` to favor Club Bass-Swap (~60% on beatmatched tracks) alongside the upgraded `Filter Blend`, `Echo Out`, and `Reverb Wash` transitions in both Web UI and Desktop Player.
- [x] **Artist Discography Browser from Loose Tracks (`discography.py`, `discogs.py`, `musicbrainz.py`, `slskd_search.py`, `search_manager.py`, `scheduler.py`, `loose_tracks.py`, `app.js`, `styles.css`):**
  - Click any artist in Loose Tracks (or open **🎤 Artist Discography** from the topbar) to explore their full combined **Discogs + MusicBrainz** discography across **Singles & EPs**, **Studio Albums**, **Remixes**, and **Compilations**, complete with Discogs aliases, collaborator quick-switch chips, artist disambiguation switcher, and live local ownership badges (`✓ In Loose` with instant `▶` playback, `✓ Album Owned`).
  - Expand any Single, EP, Remix, or Album inline (`▾ Tracks`) to view its official tracklist/mix versions and check which individual mixes are already in your Loose Tracks folder.
  - **Direct Loose Track & Full Album Search/Download:** Search Soulseek (`slskd` single-track & EP search), Prowlarr, Torznab, and Newznab right inside the modal (with customizable query & `← Back to Discography` navigation); single tracks/EPs/remixes auto-import straight into `Loose Tracks`, while full albums auto-add and import into `Artist Albums`.

## Completed in v2.10.4
- [x] **Optional NVIDIA CUDA GPU acceleration for Deep AI (`Dockerfile`, `.github/workflows/docker-publish.yml`, `ai_structure.py`, `app.js`):**
  - Added optional `ARG PYTORCH_INDEX` to `Dockerfile` (defaults to CPU-only so every CPU server works out of the box) and added a `:cuda` (`:X.Y.Z-cuda`, CUDA 12.4) GHCR image variant alongside `:latest`.
  - Added automatic CUDA GPU detection (`get_ai_device_info()` with `DECKARR_AI_DEVICE=auto|cuda|cpu` and safe CPU fallback), single warm in-process VRAM session + `torch.cuda.empty_cache()` between tracks to prevent OOM on 6 GB GPUs (e.g. RTX 2060), and a live GPU status banner / badge in the AI Structure scan modal and progress bar.

## Completed in v2.10.3
- [x] **Per-section self-healing 4-bar phrase grid (`desktop/ui/app.js`, `app/static/app.js`):**
  - Replaced global 4-bar phase modulo with per-section phrase resets (`computePhraseFlags`): every TrackSense section (`Intro`, `Groove`, `Buildup`, `Drop`, `Break`, `Outro`) starts cleanly on Bar 0 (and `Intro` counts backwards into the next section), so even if AI drops/adds a bar inside a beatless breakdown, every single section boundary stays 0 px locked across the entire track.
- [x] **Reliable Loose Tracks loading in Desktop Player (`desktop/ui/app.js`, `desktop/src-tauri/src/lib.rs`):**
  - Increased the Desktop HTTP client timeout from 30 s to 120 s for cold NAS/large Loose Tracks scans, replaced the silent `.catch(() => {})` failure handler with automatic retry when opening Loose Tracks, and added an explicit error state with a **Retry** button so the tab never stalls on *"Loose Tracks laden..."*.

## Completed in v2.10.2
- [x] **Pixel-locked TrackSense section boxes & 4-bar phrase gridlines (`dj_cues.py`, `ai_structure.py`, `audio_analyzer.py`, `desktop/ui/app.js`, `app/static/app.js`):**
  - Added `snap_segments_to_downbeats()` to snap AI section boundaries cleanly onto exact Bar-1 `downbeats[]` (both on new AI scans and dynamically on cached `/api/audio/analyze` responses, so already-analyzed tracks align immediately without rescanning).
  - Replaced hardcoded `i % 4 === 0` phrase highlighting with automatic `computePhrasePhase()` voting across section boundaries, eliminating 1-bar phrase drift on tracks with intro pickup bars and locking section dividers, white 4-bar phrase lines, and `IN`/`OUT` cues onto the exact same pixel coordinate in both Desktop Player and Web UI.

## Completed in v2.10.1
- [x] **Automatic recovery of orphaned AI scans (`relink_orphaned_analysis_cache` in `loose_tracks.py`, `main.py`):**
  - Automatically and safely relinks orphaned `audio_analysis_cache` rows on startup (and via `POST /api/loose-tracks/relink-cache`)—such as AI Structure scans whose filename changed during *Clean Names & Tags*—matching on normalized filename + exact track duration (`duration_sec`), avoiding redundant re-analysis.
- [x] **Bulletproof cache migration & SQLite stability (`loose_tracks.py`, `database.py`, `audio_analyzer.py`, `artwork.py`, `releases.py`):**
  - Added `PRAGMA busy_timeout=30000` to prevent `database is locked` errors during large *Clean Names & Tags* batches.
  - Atomic SQL migration (`_migrate_analysis_row_safely`) with rollback safety if a DB commit fails after renaming on disk, automatic `file_size`/`file_mtime` sync after *Write BPM/Key* and *Fetch Covers*, and protection against overwriting AI downbeats/cues during a BPM/Key rescan.
- [x] **Deckarr Desktop Player — 0.000 ms sample-accurate Gapless & early preload (`desktop/`):**
  - Deck B now preloads in the background after 1.5 s (FLAC decoding in parallel with `/api/audio/analyze`) and transitions at the exact sample boundary (0.000 ms) for `Gapless`, `Direct`, and *Mixed albums*.

## Completed in v2.10.0
- [x] **Phase 2 — Deckarr Desktop Player v1 (`desktop/`, Tauri v2 + Rust Native Audio Engine):**
  - **Native Windows WASAPI Shared & Exclusive (Bit-Perfect):** Direct device selection (headphones / USB DAC / amp), automatic native sample-rate switching in Exclusive mode (24-bit/32-bit/16-bit), and a clear `BIT-PERFECT` status indicator with safe fallback to Shared mode.
  - **64-bit Float Audio Engine & Zero-Clipping Limiter (`audio/dsp.rs`, `audio/decoder.rs`):** Lossless in-memory FLAC/MP3/WAV/M4A/OGG decoding via Symphonia, 10-band EQ with automatic headroom guard, Bauer Headphone Crossfeed, EBU R128 ReplayGain (`-1.0 dBTP`), and a **5 ms Lookahead 4× True-Peak Brickwall Limiter (`-0.3 dBTP`)** with live L/R Peak & Limiter GR meters.
  - **Sample-Accurate Dual-Deck DJ Automix (`audio/engine.rs`):** 0 ms Gapless (including automatic support for Mixed albums), Smooth Crossfade, and sample-accurate Beatgrid Phase-Lock DJ transitions (`Smart Auto`, `Bass-Swap`, `Echo Out`, `Filter Blend`, `Drop-Swap`, `Breakdown Wash`) + 1-click Infinite Auto-DJ.
  - **Plexamp-Style Desktop UI & Windows OS Integration (`desktop/ui/`, `media.rs`, `lib.rs`):** Library browser (Artist Albums, Series Mixed/Unmixed, Compilations, Loose Tracks), TrackSense AI waveform with direct server cuepoint saving, System Tray background playback, and native Windows SMTC hardware media keys.
- [x] **Server CORS Support (`app/main.py`):** Enables Deckarr Desktop Player and local LAN clients to fetch API data and album artwork seamlessly.

## Completed in v2.9.2
- [x] **Zero-Clipping Master Audio Engine (`audio_engine.js`):**
  - 4× oversampled zero-latency **True-Peak Soft-Clipper (`WaveShaperNode`)** with `-0.3 dBFS` ceiling (100% bit-transparent linear below `-1.4 dBFS`), catching fast kick transients before the OS audio mixer (including during Direct Bypass and 2-deck transitions).
  - Faster safety limiter (`0.5 ms` attack, `-2.0 dB` threshold, `20:1`), `-1.2 dB` master mix headroom during DSP/Automix/Crossfade, balanced Echo/Reverb FX returns, automatic EQ-boost preamp protection, and EBU R128 `-1.0 dBTP` ReplayGain ceiling (+ safe `-2.0` / `-3.5 dB` provisional trim for unanalyzed tracks).
- [x] **Media Session API & Track Artwork (`app.js`, `loose_tracks.py`):**
  - Full support for keyboard media keys, Bluetooth headphones, and Windows/mobile lockscreen controls (Play/Pause, Previous/Next incl. Auto-DJ & CUE chapters, Seek ±10s, live progress bar).
  - New `/api/audio/artwork` endpoint automatically extracts embedded cover art from FLAC/MP3/M4A (including Loose Tracks) or `cover.jpg`/`folder.jpg` with PNG fallback.
- [x] **PWA Desktop Window (`manifest.webmanifest`, `sw.js`, `icon-192.png`, `icon-512.png`, `main.py`, `index.html`):**
  - Installable via Chrome/Edge as a standalone desktop window with its own Deckarr taskbar icon, backed by a safe pass-through service worker that never interferes with `/api/` or streaming FLAC Range requests.

## Completed in v2.9.1
- [x] **Silent Pre-Roll Glide-Lock & Silky Pioneer DJM Transitions (`audio_engine.js`):**
  - Removed the destructive 55 ms HTTP FLAC seek and 120 ms WSOLA stutter: Deck B now starts ~2.2 s before the mix point **completely muted**, warms up Chrome's FLAC decoder & WSOLA, and glides silently into exact **0 ms Beatlock** *before* the fader opens—after which `playbackRate` stays rock-steady (only an inaudible drift check every 1.6 s with a ±20 ms deadband).
  - Bulletproof `_buildCleanBeatgrid`: cross-checks AI `downbeats[]` against `meta.bpm` (catching half-time / double-time / 3/4 / skipped bars) and accounts for Deck A's active `playbackRate`.
  - Silky Pioneer DJM Equal-Power S-curves, warmer filter Q (`0.85`), 2-beat bass-swap on an exact bar boundary, subtle mid-dip to prevent limiter pumping, and smooth 12-second pitch recovery without clicks or harsh cuts.

## Completed in v2.9.0
- [x] **Pro Beatgrid PLL Beatmatch Engine (`audio_engine.js`):**
  - Exact **0.01 BPM** calculation directly from the AI `downbeats[]` array around the mix point (eliminating ±0.5 BPM rounding drift).
  - **Silent 55 ms Bar-1 Hard-Snap** while Deck B is still at volume `0`—canceling 100% of browser `play()` startup latency (50–180 ms) before the first audible note.
  - **Continuous Closed-Loop PI Phase-Lock (every 120 ms throughout the transition)** keeping kicks locked within **< 5 ms** from Beat 1 through Beat 64.
  - **Smart BPM-Jump Protection:** automatically selects a clean `Echo Out` / `Breakdown Wash` when BPM differs by >9% instead of clashing kicks.
  - **Background-Tab Timer (35 ms):** transitions stay tight on beat even while viewing another browser tab.

## Completed in v2.8.1
- [x] **Full Download Verification + Automatic Blocklist & Fallback Retry (`sabnzbd.py`, `scheduler.py`, `search_manager.py`):**
  - Detects failed/incomplete SABnzbd downloads (missing articles, repair/unpack failed, encrypted, 0 audio files, corrupt files, or <60% of expected tracks on a multi-track release—continuous 1-file/CUE mixes remain valid).
  - Automatically removes failed/incomplete downloads and leftover files from SABnzbd/qBittorrent.
  - Automatically blocklists the failed release so it is never grabbed again, and immediately searches across all active indexers (**SABnzbd and qBittorrent**) for the best working alternative (up to 5 retries per release; toggleable in Settings).

## Completed in v2.8.0
- [x] **Reliable Auto-Import & Automatic SABnzbd / qBittorrent Cleanup (`scheduler.py`, `sabnzbd.py`, `qbittorrent.py`, `importer.py`):**
  - Smart Docker/NAS path resolution: locates completed downloads not only at the exact client path, but also inside Deckarr's configured `Downloads Folder` (+ category subfolders & normalized folder names).
  - Automatically removes completed downloads from **SABnzbd** (`history&name=delete&del_files=1`) and **qBittorrent** (`/api/v2/torrents/delete?deleteFiles=true`) once ≥1 audio file is imported successfully (configurable via **Settings → Remove Completed Downloads**, enabled by default).
  - Polls every 30 seconds (down from 60s), reports clear path errors in Activity & Logs, and immediately updates `track_count`, cover art, and Plex Auto-Sync.

## Completed in v2.7.0
- [x] **🎯 Match Official Series Picker (`series.py`, `app.js`):** Pick from official MusicBrainz series on any existing series (e.g., *Anjunadeep* separate from *Anjunadeep Explorations*, *The Yearbook*, or *in Ibiza*; *Anjunabeats Volume* separate from *20 Years* / *Sampler*), including **`👁 Preview`** of exact volumes and automatic cleanup of non-matching `WANTED` entries.
- [x] **Authoritative MusicBrainz Series Mode (`aggregator.py`):** Once an official MusicBrainz series is linked, Discogs never injects stray spin-offs or label samplers (only enriches real volumes with artwork/catalog numbers).
- [x] **Strict Spin-Off & Label-Sampler Filter (`title_belongs_to_series` in `utils.py`, `discogs.py`, `musicbrainz.py`, `releases.py`):** Blocks spin-offs and promo samplers and automatically cleans them up during **🧹 Sync & Clean Wanted** without touching imported albums.

## Completed in v2.6.2
- [x] **Multi-Core Parallel Scanners (`ai_structure.py`, `audio_analyzer.py`, `fingerprint.py`):**
  - **⚡ Ultra-Fast Librosa:** up to **6 parallel processes** on a 12-thread CPU (~4×–5× faster).
  - **🧠 Deep AI (`harmonix-fold0` / `harmonix-all`):** automatically uses **2 parallel processes × 3 PyTorch threads** on servers with ≥8 threads & ≥12 GB RAM (saturating 6 physical cores without FFmpeg/post-processing pauses).
  - **🎵 BPM/Key/FLAC & 🧬 Fingerprint:** automatically scale from 4 to **8 workers** (~2× faster).

## Completed in v2.6.1
- [x] **UI Consistency on Loose Tracks `⚠ NAME CONFLICTS` Card:** Orange accent border aligned cleanly on the left (`.kpi-card.conflict`, matching the 4px left border of the other 4 KPI cards).
- [x] **Cleaner, Streamlined Loose Tracks Page:**
  - All 5 KPI cards act directly as clickable filters (removed duplicate filter-pill row & busy color legend).
  - One clean toolbar: search bar + spacious `BPM min` / `BPM max` / `Key` inputs on the left, and only `🎧 Harmonic DJ Mix` + a tidy `🛠️ Scan & Tools ▾` dropdown on the right containing all scans, Rekordbox XML, Fake-FLAC/Duplicates filters, and Audio Match %.
  - Selection bar (`Clean Names & Tags` / `Delete Selected`) now only appears once ≥1 track is checked.

## Completed in v2.6.0
- [x] **Multi-Style DJ Automix Transitions (`audio_engine.js`):**
  - `🧠 Smart Auto` (automatically picks and varies transitions based on BPM difference)
  - `🎛 Classic Trance Bass-Swap` (260 Hz Isolator + HPF sweep)
  - `🌊 Pioneer DJM 3/4-Beat Echo Out` (pre-fader tempo-synced echo send)
  - `🎚 Dual Filter Blend` (LPF In + HPF Out)
  - `⚡ Phrase Cut / Drop-Swap` (Bar-1 cut with echo tail)
  - `✨ Breakdown Wash` (Stereo Hall Reverb + Filter swell)
- [x] **DJ Transition Brain (Transition Graph) (`transition_graph.py`, `DjTransitionEdge`):**
  - Automatic indexing of local `Series (Mixed)`, `Series (Unmixed)`, `Compilations`, and `.cue` sheets (`🔄 Index Mix-Series`)
  - Manual tracklist pasting (`📋 Paste Tracklist` — supports 1001Tracklists, YouTube timestamps, SoundCloud)
  - Optional free **Last.fm API** (`track.getSimilar`) integration in Settings
  - Integrated directly into **Infinite Auto-DJ** (`/api/audio/automix/pick`) with live match reasons (`🔥 Mixed by X DJs`, `💿 Same Mix CD`, `🎵 Last.fm Match`)
