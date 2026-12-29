# Deckarr v2.20.0

**Deckarr** is a self-hosted `*arr` music manager and Dual-Deck AI DJ player built specifically for **trance, techno & electronic music**: Mix Series (**Mixed + Unmixed**), Compilations, Artist Albums, **Loose Tracks** curation with Chromaprint duplicate detection, **AI TrackSense structure analysis**, **Multi-Style DJ Automix**, and a **DJ Transition Brain**.

---

## 5-Folder Library Structure (Fully Configurable)

```text
/music/
├── Artist Albums/      ← Studio albums by artist (e.g. Tiësto / 2004 - Just Be)
├── Series (Mixed)/     ← Continuous mixed compilations (e.g. In Search of Sunrise)
├── Series (Unmixed)/   ← Unmixed / extended editions of the same mix series
├── Compilations/       ← Standard compilations (e.g. Trancemaster, Platipus Archive)
└── Loose Tracks/       ← Curated favorite tracks (+ Chromaprint duplicate report)
```

---

## Key Features

- **Mix Series (Mixed + Unmixed), Compilations & Artists:** Official MusicBrainz Series matching (`🎯 Match Series`), strict spin-off filtering, pre-add edition preview, Lidarr-style **`📁 Link`** folder mapping per release, per-disc DJ as `ALBUMARTIST`, and **`🧹 Sync & Clean Wanted`**.
- **Loose Tracks, Artist Discography Browser & Duplicate Report (Non-Destructive):** Click any artist in Loose Tracks (or use **🎤 Artist Discography**) to browse their full Discogs + MusicBrainz discography (Singles, EPs, Remixes & Studio Albums) with local ownership indicators, expandable tracklists, and 1-click search/download directly into **Loose Tracks** (incl. single-file Soulseek/slskd, Prowlarr & Usenet) or **Artist Albums**; plus Chromaprint acoustic fingerprinting, AcoustID recognition, Fake-FLAC transcode detection, BPM + Camelot Key analysis & tagging, and bulk filename/tag cleanup.
- **Dual-Deck Audiophile & Trance DJ Player:**
  - Direct Bypass, 0 ms Gapless (enabled automatically for Mixed albums without IN/OUT cues), Crossfade, EBU R128 ReplayGain (`-14` / `-16 LUFS`, `-1.0 dBTP` headroom), 10-Band EQ with automatic headroom guard, Bauer Crossfeed, 4× oversampled True-Peak Soft-Clipper (zero clipping), **Media Session API** (hardware media keys + lockscreen artwork), and installable **PWA Desktop Window**.
  - **Full-Width TrackSense Wavebar & Dual-Deck Stacked Transition View:** Color-coded song sections (`Intro`, `Groove`, `Buildup`, `Drop`, `Break`, `Outro`), pixel-locked 4-bar phrase gridlines, direct `[ IN` / `OUT ]` cue controls, Serato/Rekordbox XML cue import, **automatic djay Pro 6-style stacked Deck B waveform + live Bass-Swap / Echo Out / Filter automation strip** during DJ transitions (Web UI & Desktop Player), and **multi-core CPU or optional NVIDIA CUDA GPU AI analysis** in 3 modes (`⚡ Ultra-Fast Librosa`, `🧠 Deep AI harmonix-fold0`, `🧠 Deep AI Max harmonix-all`).
  - **Smooth Beatmatching & 6 DJ Automix Transition Styles:** Silent Pre-Roll Glide-Lock beatmatching (with live beatmatch telemetry) and `🧠 Smart Auto`, `🎛 Bass-Swap`, `🌊 Echo Out (3/4b DJM)`, `🎚 Dual Filter Blend`, `⚡ Drop-Swap`, `✨ Breakdown Wash`.
  - **🎧 DJ Transition Brain, Energy Score (1–10), DJ Set Arc & Up Next Queue:** Automatic Mixed In Key-style **Energy Score (1–10)** per track with zero-rescan startup backfill, configurable **DJ Set Arc** progressions (*Natural*, *Warm-Up*, *Peak-Time*, *Wave*, *Afterhours*), learned real DJ transitions from your own Mix Series / `.cue` sheets / pasted tracklists / Last.fm, an interactive **Up Next Queue** (drag-and-drop/↑↓ reorder, skip, `+ Auto-Fill 3`), **Top 5 Live DJ Suggestions**, and 1-click **`📻 Start DJ Radio`** from any track in Web UI and Desktop Player.
  - **🔴 Live Mix Recording + Automatic `.cue` Tracklist:** Record any live Auto-DJ session post-limiter / pre-volume (independent of speaker volume) with automatic Bar-1 `.cue` chapter timestamps — transcode on the server to **MP3 320 kbps / FLAC Lossless / M4A / WAV + `.cue`** in `Recorded Mixes/` (ready for Plexamp & car USB) or record lossless **WAV + `.cue`** directly in the Desktop Player.
  - **📦 Smart Crates & 📤 Rekordbox XML / M3U8 Export:** Save dynamic filter crates (BPM, multi-Camelot Keys, Energy 1–10, Lossless FLAC, AI TrackSense, keyword & default DJ Set Arc) synced across Web UI and Desktop Player, and export analyzed BPMs, Camelot Keys, Energy star ratings, AI Bar-1 beatgrids, Mix-In/Out & AI section Hot/Memory cues, and Smart Crate playlists to Pioneer/AlphaTheta **`rekordbox.xml`** or harmonically sorted **`.m3u8`** (with Docker→Windows/macOS path remapping).
- **📡 DJ Sets & Radio Shows (`yt-dlp` + Auto `.cue`), Set Tracklist Remake & 🔥 Electronic Charts:** Download SoundCloud, Mixcloud & YouTube DJ sets with cover art, metadata, and automatic `.cue` chapters into `DJ Sets/`, follow favorite artists & weekly radio shows (*ASOT*, *ABGT*, *Anjunadeep Edition*, *Pure Trance Radio*, *FSOE*, *GDJB* — auto-checked every 6 hours), inspect any downloaded or pasted 1001Tracklists/YouTube set tracklist for live `✓ In Loose` / `✓ Owned` badges with 1-click **Grab Missing Tracks** & **Local FLAC Remake**, and browse **Electronic Charts** (*Trance*, *Progressive House*, *Melodic Techno*, *Deep House*, *Techno*, *Psytrance*) with live local ownership checks.
- **💻 Deckarr Desktop Player (Windows, [`desktop/`](desktop/README.md)):** Lightweight native Windows player (Tauri v2 + Rust) connecting to your Deckarr server (hybrid "Plex + Plexamp" architecture), featuring **WASAPI Shared & Exclusive (Bit-Perfect)** output for DAC/Amp setups, 64-bit float DSP, **5 ms Lookahead 4× True-Peak Limiter**, **client-side EBU R128 loudness & peak fallback**, **Offline Mode & "Keep Played Music" Smart Cache** (1-click offline pinning for Smart Crates, albums & DJ Sets), sample-accurate Dual-Deck DJ Automix, **1-click Expandable Dual-Deck DJ Mode**, **4-Channel / Dual-Device / Split-Mono Headphone Cue (PFL)** routing, **native USB-MIDI controller support** (plug-and-play **Pioneer/AlphaTheta DDJ-FLX4** + LED/VU feedback + **MIDI Learn**), System Tray, and Windows SMTC hardware media keys.
- **📡 Local Party Sessions & 📱 Phone Remote (Radio / Fair Jukebox / Session):** Share any active Web UI or Windows Desktop WASAPI session over LAN via scannable QR code — choose **Radio** (read-only Now Playing), **Jukebox** (fair round-robin guest requests auto-mixed by Auto-DJ), or **Session / Phone Remote** (full playback, Mix Now, seek, volume & queue remote control).
- **✨ Interactive Player Skins, Fullscreen Club Visualizers & 🎙 Live Audio Input:** Press **`V`** (or click **`✨ Skins`**) in Web UI or Desktop Player for fullscreen interactive **Vinyl / CDJ Platter** (clickable tonearm + groove drop seek), **Analog Studio VU-Meter & Cassette**, and **Club Spectrum & Kick Pulse** visualizers — with 1-click **Live Audio Input** (microphone / line-in / mixer) mode.
- **16 Trance & Audiophile Themes** + live log viewer (`Settings → 📋 Logs`) with automatic API-key masking.
- **Full `*arr` Stack + Automated Import:** Prowlarr 1-click sync, Torznab, Newznab, Soulseek (`slskd`), SABnzbd, NZBGet, qBittorrent, Transmission, automatic post-processing into the right library folder + download client cleanup, automatic fallback search on failed downloads, and Plex Auto-Sync.

---

## Deployment & Updating with Docker

### Option 1 — Pre-built Image from GHCR (Recommended)
Every push to `main` automatically builds and publishes `linux/amd64` Docker images to GitHub Container Registry:
- **CPU-only (default):** `ghcr.io/ultimaforma/deckarr:latest`
- **NVIDIA CUDA GPU (e.g. RTX 2060+):** `ghcr.io/ultimaforma/deckarr:cuda`

```yaml
services:
  deckarr:
    image: ghcr.io/ultimaforma/deckarr:latest # or :cuda for NVIDIA GPU
    container_name: deckarr
    restart: unless-stopped
    ports:
      - "8687:8687"
    environment:
      - TZ=UTC
      - COMPILARR_CONFIG_DIR=/config
      - COMPILARR_MUSIC_DIR=/music
      - COMPILARR_DOWNLOADS_DIR=/downloads
    volumes:
      - ./config:/config
      - ./music:/music
      - ./downloads:/downloads
    # Optional: uncomment when using the :cuda image with an NVIDIA GPU
    # deploy:
    #   resources:
    #     reservations:
    #       devices:
    #         - driver: nvidia
    #           count: 1
    #           capabilities: [gpu]
```

To update in **Dockge** (or Portainer / Docker Compose), simply click **Update** (or run `docker compose pull && docker compose up -d`) and refresh your browser (`Ctrl+F5`).

### Option 2 — Build Locally from Source
```bash
# CPU-only (default):
git pull && docker build -t deckarr:local .

# Optional NVIDIA CUDA 12.4 GPU build:
git pull && docker build --build-arg PYTORCH_INDEX=https://download.pytorch.org/whl/cu124 -t deckarr:local .
```
Then recreate the container (in Dockge: **Edit → Save/Deploy** or **Down → Up**, not plain Restart) and refresh your browser (`Ctrl+F5`).
