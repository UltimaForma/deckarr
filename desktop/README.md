# Deckarr Desktop Player (Windows)

Lightweight native Windows player (Tauri v2 + Rust) for your **Deckarr Server** (hybrid "Plex + Plexamp" model).

## Key Features
- **Native Windows WASAPI Shared & Exclusive (Bit-Perfect):** Select your headphones or USB DAC/amp directly without Windows mixer resampling.
- **Zero-Clipping 64-bit Float DSP Engine:** 10-band EQ with automatic headroom guard, Bauer Headphone Crossfeed, EBU R128 ReplayGain (`-1.0 dBTP`), and a **5 ms Lookahead 4× True-Peak Brickwall Limiter (`-0.3 dBTP`)**.
- **Sample-Accurate Dual-Deck DJ Automix:** Lossless in-memory FLAC/MP3/WAV/M4A decoding via Symphonia, 0 ms Gapless (including automatic support for Mixed albums), Smooth Crossfade, and beatgrid-locked DJ transitions (`Bass-Swap`, `Echo Out`, `Filter Blend`, `Drop-Swap`, `Breakdown Wash`).
- **1-Click Expandable Dual-Deck DJ Mode (`D`):** Switch instantly from listening player to a full Dual-Deck DJ console with 60 FPS stacked zoomed beatgrid waveforms, phase meter, Play/Cue/Beat-Sync, Pitch slider, 3-band EQ + Kill switches, bipolar Pioneer Color Filter (LPF/HPF), Channel Faders + VU meters, Crossfader (`Constant Power` / `Linear` / `Sharp Cut`), and `[A]`/`[B]` deck loading.
- **4-Channel Master + Headphone Cue (PFL) WASAPI Routing:** Supports **4-channel DJ interfaces / Pioneer DDJ-FLX4** (`Ch 1–2 Master`, `Ch 3–4 Headphones`), **Dual-Device** (Master DAC + 2nd WASAPI headphone device with clock-drift resampler), and **Split-Mono** DJ splitter cables — with pre-master-volume `Cue ↔ Master` blend.
- **Native USB-MIDI Controller Support (WinMM + MIDI Learn):** Built-in plug-and-play **Pioneer/AlphaTheta DDJ-FLX4** 14-bit mapping with bidirectional LED & VU meter feedback, automatic USB hot-plug reconnect, JSON custom profiles, and live **MIDI Learn**.
- **Offline Mode & "Keep Played Music" Smart Cache:** Configurable GB disk cache automatically stores played tracks + AI TrackSense analysis locally, with 1-click **Pin Offline** for entire Smart Crates, albums, and DJ Sets plus a full offline library browser.
- **Client-Side EBU R128 Loudness & Peak Fallback:** Automatically measures integrated LUFS ReplayGain, 4× True-Peak, and waveform peaks in Rust during Symphonia decoding whenever a track hasn't been analyzed on the server yet.
- **Phone Remote, Party Sessions & Interactive Visualizers:** Host a LAN Party Session (`Radio` / `Fair Jukebox` / `Phone Remote` via QR code) straight from your Windows WASAPI player, and press `V` for fullscreen interactive **Vinyl / CDJ Platter**, **Analog Studio VU / Cassette**, and **Club Spectrum** visualizers (including **Live Audio Input**).
- **Windows Integration:** Native taskbar icon, System Tray background playback, and hardware media keys via Windows SMTC.

## Building on Windows

Requirements: Rust (`rustup`) + Visual Studio C++ Build Tools (MSVC).

```powershell
cd desktop\src-tauri
cargo build --release
```

The standalone Windows executable will be created at:
```text
desktop\src-tauri\target\release\deckarr-desktop.exe
```
