# Deckarr Desktop Player (Windows)

Lightweight native Windows player (Tauri v2 + Rust) for your **Deckarr Server** (hybrid "Plex + Plexamp" model).

## Key Features
- **Native Windows WASAPI Shared & Exclusive (Bit-Perfect):** Select your headphones or USB DAC/amp directly without Windows mixer resampling.
- **Zero-Clipping 64-bit Float DSP Engine:** 10-band EQ with automatic headroom guard, Bauer Headphone Crossfeed, EBU R128 ReplayGain (`-1.0 dBTP`), and a **5 ms Lookahead 4× True-Peak Brickwall Limiter (`-0.3 dBTP`)**.
- **Sample-Accurate Dual-Deck DJ Automix:** Lossless in-memory FLAC/MP3/WAV/M4A decoding via Symphonia, 0 ms Gapless (including automatic support for Mixed albums), Smooth Crossfade, and beatgrid-locked DJ transitions (`Bass-Swap`, `Echo Out`, `Filter Blend`, `Drop-Swap`, `Breakdown Wash`).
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
