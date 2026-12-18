# Deckarr v2.10.1

**Deckarr** is een standalone `*arr`-applicatie én Dual-Deck Trance DJ-player speciaal gebouwd voor **trance, techno & elektronische muziek**: Mix Series (**Mixed + Unmixed**), Compilaties, Artiesten-albums, **Loose Tracks**-curatie met Chromaprint duplicaat-detector, **AI TrackSense-structuur**, **Multi-Style DJ Automix** en **DJ Transition Brain**.

---

## 5-Mappenstructuur (volledig instelbaar)

```text
/allmusic/Trance/
├── Artist Albums/      ← Studioalbums per artiest (bijv. Tiësto / 2004 - Just Be)
├── Series (Mixed)/     ← Mix-series doorlopend gemixt (bijv. In Search of Sunrise)
├── Series (Unmixed)/   ← Dezelfde mix-series ongemixt / extended versies
├── Compilations/       ← Standaard compilaties (bijv. Trancemaster, Platipus Archive)
└── Loose Tracks/       ← Bewaarde toppers uit compilaties (+ Chromaprint duplicaat-rapport)
```

---

## Belangrijkste functies

- **Mix Series (Mixed + Unmixed), Compilations & Artists:** Officiële MusicBrainz Series-matching (`🎯 Match Series`), strikte spin-off filtering, pre-add edition preview, Lidarr-stijl **`📁 Link`** map-koppeling per release, per-disc DJ als `ALBUMARTIST`, en **`🧹 Sync & Clean Wanted`**.
- **Loose Tracks & Duplicaat-Rapport (niet-destructief):** Chromaprint akoestische fingerprinting, AcoustID herkenning, Fake-FLAC transcode detectie, BPM + Camelot Key analyse & tagging, en bulk naam/tag-opschoning.
- **Dual-Deck Audiophile & Trance DJ Player:**
  - Direct Bypass, 0 ms Gapless (ook standaard voor Mixed albums zonder IN/OUT-cues), Crossfade, EBU R128 ReplayGain (`-14` / `-16 LUFS`, `-1.0 dBTP` headroom), 10-Band EQ met auto-headroom, Bauer Crossfeed, 4× oversampled True-Peak Soft-Clipper (nul clipping), **Media Session API** (mediatoetsen + lockscreen cover) en **PWA Desktop-venster**.
  - **djay Pro-stijl TrackSense Wavebar** over de volledige breedte met secties (`Intro`, `Groove`, `Buildup`, `Drop`, `Break`, `Outro`), directe `[ IN` / `OUT ]` cue-knoppen, Serato/Rekordbox XML cue-import, en **multi-core CPU AI-analyse** in 3 modi (`⚡ Ultra-Fast Librosa`, `🧠 Deep AI harmonix-fold0`, `🧠 Deep AI Max harmonix-all`).
  - **Smooth Beatmatching & 6 DJ Automix Overgangsstijlen:** Silent Pre-Roll Glide-Lock beatmatching (met live beatmatch-telemetrie) en `🧠 Smart Auto`, `🎛 Bass-Swap`, `🌊 Echo Out (3/4b DJM)`, `🎚 Dual Filter Blend`, `⚡ Drop-Swap`, `✨ Breakdown Wash`.
  - **🎧 DJ Transition Brain:** Leert echte DJ-overgangen uit je eigen Mix-Series/`.cue`-sheets, handmatig geplakte tracklists (1001Tracklists / YouTube / SoundCloud) en optioneel Last.fm.
- **💻 Deckarr Desktop Player (Windows, `desktop/`):** Lichtgewicht native Windows-speler (Tauri v2 + Rust) die verbindt met je TrueNAS Deckarr-server (hybride "Plex + Plexamp"-model), met **WASAPI Shared & Exclusive (Bit-Perfect)** voor DAC/Amp, 64-bit float DSP, **5 ms Lookahead 4× True-Peak Limiter**, sample-accurate Dual-Deck DJ Automix, System Tray en Windows SMTC hardware-mediatoetsen.
- **16 Trance & Audiophile Thema's** + live log-viewer (`Settings → 📋 Logs`) met automatische API-key maskering.
- **Volledige `*arr`-stack + automatische import:** Prowlarr 1-klik sync, Torznab, Newznab, Soulseek (`slskd`), SABnzbd, NZBGet, qBittorrent, Transmission, automatische post-processing naar de juiste map + opruimen in downloadclient, automatische fallback-zoekactie bij mislukte SABnzbd-downloads + Plex Auto-Sync.

---

## Updaten op TrueNAS / Dockge (via GitHub)

### Optie 1 — Automatische Docker-image via GHCR (aanbevolen)
Bij elke push naar `main` bouwt GitHub Actions automatisch een nieuwe `linux/amd64` Docker-image op GitHub Container Registry:

```yaml
image: ghcr.io/ultimaforma/deckarr:latest
```

Zodra de GitHub Action klaar is, klik je in Dockge simpelweg op **Update** + `Ctrl+F5` in de browser. Geen handmatige shell-commando's meer nodig.

### Optie 2 — Handmatig lokaal bouwen op TrueNAS
```bash
sudo git -C /mnt/Apps/configs/deckarr/src pull && sudo docker build -t deckarr:local /mnt/Apps/configs/deckarr/src
```
Daarna **`deckarr`** in Dockge op **Edit → Save/Deploy** of **Down → Up** klikken (niet alleen Restart, zodat de nieuwe image gebruikt wordt) + `Ctrl+F5` in de browser.
