# Deckarr — Roadmap & Changelog Notes

## Openstaande aanpassingen (To-Do)
- [ ] **UI-consistentie Loose Tracks kaart `⚠ NAME CONFLICTS`:** De oranje kleurrand staat nu aan de bovenkant (`border-top`) in plaats van aan de linkerkant (`border-left`) zoals bij de andere 4 kaarten.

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
