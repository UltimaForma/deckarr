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
- [ ] **Media Session API:** Ondersteuning voor toetsenbord-mediatoetsen, Bluetooth-koptelefoon en Windows/telefoon lockscreen (met tracktitel & cover).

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
