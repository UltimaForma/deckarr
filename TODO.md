# Deckarr — Roadmap & Changelog Notes

## Openstaande aanpassingen (To-Do)

### 🎧 Live DJ & Mix-beleving
- [ ] **Dual-Deck Stacked Waveforms tijdens overgang:** Zodra een DJ-overgang start, Deck B direct onder Deck A tonen op de TrackSense-wavebar (djay Pro 6-stijl) zodat beide secties en de Bass-Swap / Echo Out live zichtbaar zijn.
- [ ] **"Up Next" Queue & Live DJ-suggesties:** Uitklapbaar paneel naast de player met de komende Auto-DJ tracks (herschikken/overslaan) + Top 5 best passende volgende tracks (Camelot Key + BPM + DJ Transition Brain).
- [ ] **Energy-score (1–10) & DJ Set Arc:** Automatische Energy-level per track (zoals Mixed In Key) + instelbaar set-verloop bij Auto-DJ (*Warm-Up*, *Peak-Time*, *Golfbeweging*, *Afterhours*).
- [ ] **Live Mix Opnemen (`🔴 Rec Mix` + `.cue` tracklist):** Auto-DJ sessie opnemen als doorlopende mix met automatische `.cue` timestamps voor in de auto of Plexamp.

### 🎵 Bibliotheek, Export & Bediening
- [ ] **"Start DJ Radio vanaf deze track" & Smart Crates:** Met 1 klik een harmonische DJ-set starten vanaf elk nummer + opgeslagen slimme filter-crates (BPM/Key/Jaar/FLAC/AI).
- [ ] **Rekordbox XML & M3U8 Exporteren:** Alle berekende BPM, Camelot Keys, AI-downbeats en IN/OUT cuepoints exporteren naar `rekordbox.xml` / `.m3u8`.

### 💻 Windows Desktop Player (Hybride "Plex + Plexamp"-model)
- [ ] **Fase 3 — Uitklapbare Dual-Deck DJ-modus & Hardware:** Met 1 klik schakelen van luister-player naar volledige Dual-Deck DJ-weergave (stacked waveforms, EQ/faders), 4-kanaals **Master + Koptelefoon-Cue** routing, en **USB-MIDI** ondersteuning (met o.a. kant-en-klare mapping voor een Pioneer/AlphaTheta **DDJ-FLX4**).

## Afgerond in v2.10.1
- [x] **Automatisch herstel van losgeraakte AI-scans (`relink_orphaned_analysis_cache` in `loose_tracks.py`, `main.py`):**
  - Koppelt bij opstarten (en via `POST /api/loose-tracks/relink-cache`) wees-rijen uit `audio_analysis_cache` (zoals AI Structure-scans waarvan de bestandsnaam door *Clean Names & Tags* veranderde) automatisch en veilig terug op basis van genormaliseerde bestandsnaam + exacte speelduur (`duration_sec`), zodat reeds gescande tracks niet opnieuw geanalyseerd hoeven te worden.
- [x] **Bulletproof cache-migratie & SQLite stabiliteit (`loose_tracks.py`, `database.py`, `audio_analyzer.py`, `artwork.py`, `releases.py`):**
  - `PRAGMA busy_timeout=30000` toegevoegd tegen `database is locked` tijdens grote `Clean Names & Tags`-batches.
  - Atomaire SQL-migratie (`_migrate_analysis_row_safely`) met terugdraai-beveiliging als een DB-commit faalt na hernoemen op schijf, plus automatische `file_size`/`file_mtime`-sync na *Write BPM/Key* en *Fetch Covers* en bescherming tegen het overschrijven van AI-downbeats/cues bij een BPM/Key-herscan.
- [x] **Deckarr Desktop Player — 0,000 ms sample-exacte Gapless & directe preload (`desktop/`):**
  - Deck B wordt nu al na 1,5 s op de achtergrond voorgeladen (FLAC-decode parallel aan `/api/audio/analyze`) en schakelt bij `Gapless`, `Direct` en *Mixed albums* op exact dezelfde sample (0,000 ms) over naar Deck B.

## Afgerond in v2.10.0
- [x] **Fase 2 — Deckarr Desktop Player v1 (`desktop/`, Tauri v2 + Rust Native Audio Engine):**
  - **Native Windows WASAPI Shared & Exclusive (Bit-Perfect):** Directe apparaat-selectie (koptelefoon / USB-DAC / versterker), automatische native sample-rate switching in Exclusive-modus (24-bit/32-bit/16-bit) en heldere `BIT-PERFECT` status-indicator met veilige fallback naar Shared.
  - **64-bit Float Audio Engine & Zero-Clipping Limiter (`audio/dsp.rs`, `audio/decoder.rs`):** Lossless in-memory FLAC/MP3/WAV/M4A/OGG decoding via Symphonia, 10-band EQ met automatische headroom-guard, Bauer Headphone Crossfeed, EBU R128 ReplayGain (`-1.0 dBTP`), en een **5 ms Lookahead 4× True-Peak Brickwall Limiter (`-0.3 dBTP`)** met live L/R Peak & Limiter GR meters.
  - **Sample-Accurate Dual-Deck DJ Automix (`audio/engine.rs`):** 0 ms Gapless (ook automatisch voor Mixed albums), Smooth Crossfade en sample-nauwkeurige Beatgrid Phase-Lock DJ overgangen (`Smart Auto`, `Bass-Swap`, `Echo Out`, `Filter Blend`, `Drop-Swap`, `Breakdown Wash`) + 1-klik Infinite Auto-DJ.
  - **Plexamp-stijl Desktop UI & Windows OS-integratie (`desktop/ui/`, `media.rs`, `lib.rs`):** Bibliotheek-browser (Artist Albums, Series Mixed/Unmixed, Compilations, Loose Tracks), TrackSense AI-waveform met directe cuepoint-opslag op de server, System Tray voor achtergrondspelen en native Windows SMTC hardware-mediatoetsen.
- [x] **Server CORS ondersteuning (`app/main.py`):** Stelt Deckarr Desktop Player en lokale LAN-clients in staat om probleemloos API-data en albumhoezen op te halen.

## Afgerond in v2.9.2
- [x] **Zero-Clipping Master Audio Engine (`audio_engine.js`):**
  - 4× oversampled zero-latency **True-Peak Soft-Clipper (`WaveShaperNode`)** met `-0.3 dBFS` ceiling (100% bit-transparant lineair onder `-1.4 dBFS`), die snelle kick-transients opvangt vóór de Windows audio-mixer (ook tijdens Direct Bypass en 2-deck overgangen).
  - Snellere safety-limiter (`0.5 ms` attack, `-2.0 dB` threshold, `20:1`), `-1.2 dB` master mix-headroom tijdens DSP/Automix/Crossfade, gebalanceerde Echo/Reverb FX-returns, automatische EQ-boost preamp-bescherming, en EBU R128 `-1.0 dBTP` ReplayGain ceiling (+ veilige `-2.0` / `-3.5 dB` voorlopige trim op nog niet geanalyseerde tracks).
- [x] **Media Session API & Track Artwork (`app.js`, `loose_tracks.py`):**
  - Volledige ondersteuning voor toetsenbord-mediatoetsen, Bluetooth-koptelefoon en Windows/telefoon lockscreen (Play/Pause, Vorige/Volgende incl. Auto-DJ & CUE-chapters, Scrubben/Seek ±10s, live voortgangsbalk).
  - Nieuw endpoint `/api/audio/artwork` leest automatisch embedded albumhoezen uit FLAC/MP3/M4A (ook bij Loose Tracks!) of `cover.jpg`/`folder.jpg` met PNG-fallback.
- [x] **PWA Desktop-venster (`manifest.webmanifest`, `sw.js`, `icon-192.png`, `icon-512.png`, `main.py`, `index.html`):**
  - Installeerbaar via Chrome/Edge als los Windows-venster met eigen Deckarr taakbalk-icoon, met een veilige pass-through service worker die `/api/` en streaming FLAC Range-requests nooit stoort.

## Afgerond in v2.9.1
- [x] **Silent Pre-Roll Glide-Lock & Silky Pioneer DJM Transitions (`audio_engine.js`):**
  - Verwijderde de destructieve HTTP FLAC-seek op 55 ms én het 120 ms WSOLA-gestotter: Deck B start nu ~2,2 s vóór het mixpunt **volledig gemute**, warmt Chrome's FLAC-decoder & WSOLA op en glijdt met een stille tempobeweging naar exact **0 ms Beatlock** *voordat* de fader opengaat — daarna blijft `playbackRate` rotsvast staan (alleen elke 1,6 s een onhoorbare drift-check met ±20 ms deadband).
  - Bulletproof `_buildCleanBeatgrid`: kruiscontroleert AI `downbeats[]` tegen `meta.bpm` (vangt half-time / double-time / 3/4 / overgeslagen maten af) en neemt ook Deck A's actieve `playbackRate` mee.
  - Zijdezachte Pioneer DJM Equal-Power S-curves, warmere filter-Q (`0.85`), 2-beat bass-swap op een exacte maatgrens, zachte mid-dip tegen limiter-pompen, en rustige 12-seconden pitch-recovery zonder klikken of harde cuts.

## Afgerond in v2.9.0
- [x] **Pro Beatgrid PLL Beatmatch Engine (`audio_engine.js`):**
  - Exacte **0.01 BPM**-berekening rechtstreeks uit de AI `downbeats[]`-array rondom het mixpunt (weg met ±0.5 BPM afrondingsdrift!).
  - **Stille 55 ms Bar-1 Hard-Snap** terwijl Deck B nog op volume `0` staat — wist 100% van de browser `play()`-opstartvertraging (50–180 ms) uit vóór je de eerste noot hoort.
  - **Continue Closed-Loop PI Phase-Lock (elke 120 ms gedurende de hele overgang)** houdt de kicks continu binnen **< 5 ms** op elkaar van Beat 1 tot en met Beat 64 (i.p.v. na 620 ms te stoppen).
  - **Slimme BPM-sprong bescherming:** bij >9% BPM-verschil automatisch een schone `Echo Out` / `Breakdown Wash` i.p.v. botsende kicks.
  - **Achtergrond-tab timer (35 ms):** overgangen blijven ook strak op de tel als je in een ander browsertabblad kijkt.

## Afgerond in v2.8.1
- [x] **Volledige download-controle + automatische blocklist & fallback retry (`sabnzbd.py`, `scheduler.py`, `search_manager.py`):**
  - Detecteert mislukte/incomplete SABnzbd-downloads (missing articles, repair/unpack failed, encrypted, 0 audiobestanden, corrupte bestanden of <60% van verwachte tracks op een losse-track release — doorlopende 1-file/CUE mixen blijven gewoon geldig!).
  - Verwijdert mislukte/incomplete downloads + restbestanden automatisch uit SABnzbd/qBittorrent.
  - Blocklist de mislukte release automatisch zodat hij nooit opnieuw wordt gepakt, en zoekt direct via álle actieve indexers (**SABnzbd én qBittorrent**) naar het beste werkende alternatief (max 5 pogingen per release; aan/uit te zetten in Settings).

## Afgerond in v2.8.0
- [x] **Betrouwbare Auto-Import & automatische SABnzbd / qBittorrent opruiming (`scheduler.py`, `sabnzbd.py`, `qbittorrent.py`, `importer.py`):**
  - Slimme Docker/TrueNAS pad-herkenning: zoekt voltooide downloads niet alleen op het exacte client-pad, maar ook automatisch in Deckarr's ingestelde `Downloads Folder` (+ categorie-submappen & genormaliseerde mapnamen).
  - Verwijdert voltooide downloads automatisch uit **SABnzbd** (`history&name=delete&del_files=1`) en **qBittorrent** (`/api/v2/torrents/delete?deleteFiles=true`) zodra de import met ≥1 audiobestand gelukt is (instelbaar via **Settings → Remove Completed Downloads**, standaard **Enabled**).
  - Pollt nu elke 30 seconden (was 60s), meldt duidelijke pad-fouten in Activity & Logs, en werkt direct `track_count`, cover-art en Plex Auto-Sync bij.

## Afgerond in v2.7.0
- [x] **🎯 Match Official Series picker (`series.py`, `app.js`):** Kies bij elke bestaande serie uit een lijst van officiële MusicBrainz-series (bijv. *Anjunadeep* los van *Anjunadeep Explorations*, *The Yearbook*, *in Ibiza*; of *Anjunabeats Volume* los van *20 Years* / *Sampler*), inclusief **`👁 Preview`** van de exacte volumes en automatisch opschonen van niet-passende `WANTED`-items.
- [x] **Authoritative MusicBrainz Series modus (`aggregator.py`):** Zodra een officiële MusicBrainz-serie gekoppeld is, voegt Discogs nooit meer losse spin-offs of label-samplers toe (verrijkt alleen de echte volumes met covers/catalogusnummers).
- [x] **Strikte spin-off & label-sampler filter (`title_belongs_to_series` in `utils.py`, `discogs.py`, `musicbrainz.py`, `releases.py`):** Blokkeert en ruimt ook bij **🧹 Sync & Clean Wanted** automatisch spin-offs en promo-samplers op zonder geïmporteerde albums aan te raken.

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
