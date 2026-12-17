# Deckarr Desktop Player (Windows)

Lichtgewicht native Windows-speler (Tauri v2 + Rust) voor je **Deckarr Server** (hybride "Plex + Plexamp"-model).

## Belangrijkste kenmerken
- **Native Windows WASAPI Shared & Exclusive (Bit-Perfect):** Kies direct je koptelefoon of USB-DAC/versterker zonder Windows-mixer resampling.
- **Zero-Clipping 64-bit Float DSP Engine:** 10-band EQ met automatische headroom-guard, Bauer Headphone Crossfeed, EBU R128 ReplayGain (`-1.0 dBTP`), en een **5 ms Lookahead 4× True-Peak Brickwall Limiter (`-0.3 dBTP`)**.
- **Sample-Accurate Dual-Deck DJ Automix:** Lossless in-memory FLAC/MP3/WAV/M4A decoding via Symphonia, 0 ms Gapless (ook voor Mixed albums), Smooth Crossfade en Beatgrid-locked DJ overgangen (`Bass-Swap`, `Echo Out`, `Filter Blend`, `Drop-Swap`, `Breakdown Wash`).
- **Windows-integratie:** Eigen taakbalk-icoon, System Tray (achtergrondspelen) en hardware-mediatoetsen via Windows SMTC.

## Zelf bouwen op Windows

Vereisten: Rust (`rustup`) + Visual Studio C++ Build Tools (MSVC).

```powershell
cd desktop\src-tauri
cargo build --release
```

De direct startbare Windows-app verschijnt daarna op:
```text
desktop\src-tauri\target\release\deckarr-desktop.exe
```
