# Deckarr — Roadmap & Changelog Notes

## Openstaande aanpassingen (To-Do)
*(Momenteel leeg — alle wensen zijn verwerkt!)*

## Afgerond in v2.6.2
- [x] **Multi-core parallelle scanners** (`ai_structure.py`, `audio_analyzer.py`, `fingerprint.py`):
  - **⚡ Ultra-Fast Librosa:** tot **6 parallelle processen** op een 12-thread CPU (~4×–5× sneller).
  - **🧠 Deep AI (`harmonix-fold0` / `harmonix-all`):** automatisch **2 parallelle processen × 3 PyTorch-threads** op servers met ≥8 threads & ≥12 GB RAM (vult alle 6 fysieke Xeon-cores zonder pauzes bij FFmpeg/post-processing).
  - **🎵 BPM/Key/FLAC & 🧬 Fingerprint:** schalen automatisch van 4 naar **8 workers** (~2× sneller).

## Afgerond in v2.6.1
- [x] **UI-consistentie Loose Tracks kaart `⚠ NAME CONFLICTS`:** Oranje rand netjes aan de linkerkant (`.kpi-card.conflict`, zelfde 4px links als de andere 4 kaarten).
- [x] **Rustige, opgeschoonde Loose Tracks pagina:**
  - Alle 5 statistiek-kaarten zijn nu direct klikbare filters (dubbele filter-pill rij & drukke kleur-legenda verwijderd).
  - Eén strakke werkbalk: zoekbalk + ruime `BPM min` / `BPM max` / `Key`-velden links, en rechts alleen `🎧 Harmonic DJ Mix` + één opgeruimd `🛠️ Scan & Tools ▾`-menu met alle scans, Rekordbox XML, Fake-FLAC/Duplicates filters en Audio Match %.
  - Selectiebalk (`Clean Names & Tags` / `Delete Selected`) verschijnt nu alleen zodra je ≥1 track aanvinkt.

## Afgerond in v2.6.0
- [x] **Multi-Style DJ Automix Transitions** (`audio_engine.js`):
  - `🧠 Smart Auto` (kiest & varieert automatisch op basis van BPM-verschil)
  - `🎛 Classic Trance Bass-Swap` (260 Hz Isolator + HPF sweep)
  - `🌊 Pioneer DJM 3/4-Beat Echo Out` (pre-fader tempo-synced echo send)
  - `🎚 Dual Filter Blend` (LPF In + HPF Out)
  - `⚡ Phrase Cut / Drop-Swap` (Bar-1 cut met echo tail)
  - `✨ Breakdown Wash` (Stereo Hall Reverb + Filter swell)
- [x] **DJ Transition Brain (Transition Graph)** (`transition_graph.py`, `DjTransitionEdge`):
  - Automatische indexering van eigen `Series (Mixed)`, `Series (Unmixed)`, `Compilations` en `.cue`-sheets (`🔄 Index Mix-Series`)
  - Handmatig tracklists plakken (`📋 Paste Tracklist` — ondersteunt 1001Tracklists, YouTube-timestamps, SoundCloud)
  - Optionele gratis **Last.fm API** (`track.getSimilar`) koppeling in Settings
  - Direct geïntegreerd in **Infinite Auto-DJ** (`/api/audio/automix/pick`) met live match-reden (`🔥 Mixed by X DJs`, `💿 Same Mix CD`, `🎵 Last.fm Match`)
