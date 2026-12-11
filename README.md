# Deckarr v2.6.0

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

- **Mix Series (Mixed + Unmixed), Compilations & Artists:** Pre-add edition preview, slimme edition-defaults, Lidarr-stijl **`📁 Link`** map-koppeling per release, per-disc DJ als `ALBUMARTIST`, en **`🧹 Sync & Clean Wanted`**.
- **Loose Tracks & Duplicaat-Rapport (niet-destructief):** Chromaprint akoestische fingerprinting, AcoustID herkenning, Fake-FLAC transcode detectie, BPM + Camelot Key analyse & tagging.
- **Dual-Deck Audiophile & Trance DJ Player:**
  - Direct Bypass, 0 ms Gapless, Crossfade, EBU R128 ReplayGain (`-14` / `-16 LUFS`), 10-Band EQ, Bauer Crossfeed & Limiter.
  - **djay Pro-stijl TrackSense Wavebar** over de volledige breedte met secties (`Intro`, `Groove`, `Buildup`, `Drop`, `Break`, `Outro`), directe `[ IN` / `OUT ]` cue-knoppen, Serato/Rekordbox XML cue-import, en **3 AI-scan modi** (`⚡ Ultra-Fast Librosa`, `🧠 Deep AI harmonix-fold0`, `🧠 Deep AI Max harmonix-all`).
  - **6 DJ Automix Overgangsstijlen:** `🧠 Smart Auto`, `🎛 Bass-Swap`, `🌊 Echo Out (3/4b DJM)`, `🎚 Dual Filter Blend`, `⚡ Drop-Swap`, `✨ Breakdown Wash`.
  - **🎧 DJ Transition Brain:** Leert echte DJ-overgangen uit je eigen Mix-Series/`.cue`-sheets, handmatig geplakte tracklists (1001Tracklists / YouTube / SoundCloud) en optioneel Last.fm.
- **16 Trance & Audiophile Thema's** + live log-viewer (`Settings → 📋 Logs`) met automatische API-key maskering.
- **Volledige `*arr`-stack:** Prowlarr 1-klik sync, Torznab, Newznab, Soulseek (`slskd`), SABnzbd, NZBGet, qBittorrent, Transmission + Plex Auto-Sync.

---

## Updaten op TrueNAS / Dockge (via GitHub)

```bash
cd /mnt/Apps/configs/deckarr/src
sudo git pull
sudo docker build -t deckarr:local .
```
Daarna **`deckarr`** herstarten in Dockge + `Ctrl+F5` in de browser.
