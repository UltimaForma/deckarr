/**
 * Compilarr v2.0 — Audiophile Dual-Deck Web Audio Engine
 * Features:
 *  - Dual-Deck (Deck A / Deck B) 0 ms Gapless Playback
 *  - EBU R128 LUFS / ReplayGain Normalization with True-Peak Protection
 *  - Advanced DSP Suite: 10-Band EQ, Presets, Preamp, Bauer Headphone Crossfeed, Brickwall Limiter, Direct Bypass
 *  - Smooth Equal-Power Crossfade (2–16s)
 *  - Trance DJ Automix: Beatmatching (Pitch-Lock preserving Camelot Key), Beatgrid Phase-Lock,
 *    3-Band EQ Bass-Swap, Pioneer-style High-Pass Filter Sweep, Smart Mix-In/Mix-Out Cue Points
 *  - Harmonic Camelot Wheel Set Sorter
 */

(function () {
  const EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const EQ_LABELS = ["32", "64", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];

  const EQ_PRESETS = {
    flat: { name: "Flat (Reference)", preamp: 0, gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    trance: { name: "Trance Clarity", preamp: -1.5, gains: [2.5, 3.0, 1.5, 0, -0.5, 0.5, 1.5, 2.5, 3.0, 2.0] },
    club: { name: "Club Sub-Bass", preamp: -2.5, gains: [4.5, 4.0, 2.0, 0.5, -1.0, 0, 1.0, 1.5, 2.0, 1.0] },
    vinyl: { name: "Warm Vinyl", preamp: -1.0, gains: [1.5, 2.5, 2.0, 1.0, 0.5, 0, -0.5, -1.0, -1.5, -2.5] },
    vocal: { name: "Vocal Lift", preamp: -1.5, gains: [0, 0.5, 0, -1.0, 1.0, 2.5, 3.0, 2.0, 1.0, 0.5] },
    night: { name: "Late Night", preamp: -2.0, gains: [3.0, 2.0, 0, -1.5, -1.5, -0.5, 0.5, 1.5, 2.5, 2.0] },
  };

  const DEFAULT_SETTINGS = {
    mode: "gapless",        // direct | gapless | crossfade | automix
    autoDj: true,           // automatically pick next harmonic+BPM track from library when queue ends
    dspBypass: false,       // true = pure direct pass-through (bypasses EQ, Crossfeed, Limiter)
    replayGain: "lufs14",   // off | lufs14 | lufs16
    crossfadeSec: 8,        // 2..16s (for crossfade mode)
    automixBeats: 32,       // 16 | 32 | 64 beats (for DJ automix)
    automixStyle: "smart",  // smart | bass_swap | echo_out | filter_blend | drop_swap | wash
    beatmatch: true,        // live BPM pitch-sync (preserves Camelot Key)
    bassSwap: true,         // 3-band DJ Isolator Bass-Swap at transition midpoint
    hpfSweep: true,         // Pioneer DJM-style High-Pass Filter sweep on outgoing track
    smartCues: true,        // use detected Mix-In / Mix-Out phrase cue points
    crossfeed: false,       // Bauer-style headphone stereo crossfeed
    eqPreset: "flat",
    preampDb: 0,
    eqGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    volume: 0.9,
  };

  function dbToLinear(db) {
    return Math.pow(10, (Number(db) || 0) / 20);
  }

  function makeEqualPowerCurve(fadeIn, steps = 64) {
    const curve = new Float32Array(steps);
    for (let i = 0; i < steps; i++) {
      const x = i / (steps - 1);
      curve[i] = fadeIn ? Math.sin(x * Math.PI * 0.5) : Math.cos(x * Math.PI * 0.5);
    }
    return curve;
  }

  const FADE_IN_CURVE = makeEqualPowerCurve(true, 64);
  const FADE_OUT_CURVE = makeEqualPowerCurve(false, 64);

  function parseCamelot(code) {
    const m = /^(\d{1,2})([AB])$/i.exec((code || "").trim());
    if (!m) return null;
    const num = parseInt(m[1], 10);
    if (num < 1 || num > 12) return null;
    return { num, letter: m[2].toUpperCase() };
  }

  function camelotCompatibilityScore(codeA, codeB) {
    const a = parseCamelot(codeA);
    const b = parseCamelot(codeB);
    if (!a || !b) return 40;
    const dist = Math.min((b.num - a.num + 12) % 12, (a.num - b.num + 12) % 12);
    if (dist === 0 && a.letter === b.letter) return 100; // Exact same key
    if (dist === 0 && a.letter !== b.letter) return 90;  // Relative major/minor (8A <-> 8B)
    if (dist === 1 && a.letter === b.letter) return 95;  // Adjacent energy shift (8A -> 9A / 7A)
    if (dist === 2 && a.letter === b.letter) return 72;  // +2 Trance energy boost (8A -> 10A)
    if (dist === 1 && a.letter !== b.letter) return 60;
    return Math.max(0, 40 - dist * 7);
  }

  function sortQueueHarmonically(tracks) {
    if (!Array.isArray(tracks) || tracks.length <= 2) return tracks ? [...tracks] : [];
    const withMeta = tracks.filter((t) => t.bpm && t.camelot_key);
    const withoutMeta = tracks.filter((t) => !t.bpm || !t.camelot_key);
    if (withMeta.length < 2) return [...tracks];

    // Start with lowest-to-mid BPM track for a natural progressive Trance DJ energy build
    const pool = [...withMeta].sort((a, b) => (a.bpm || 132) - (b.bpm || 132));
    const ordered = [pool.shift()];

    while (pool.length) {
      const cur = ordered[ordered.length - 1];
      let bestIdx = 0;
      let bestScore = -1e9;

      for (let i = 0; i < pool.length; i++) {
        const cand = pool[i];
        const keyScore = camelotCompatibilityScore(cur.camelot_key, cand.camelot_key);
        const bpmDiff = (cand.bpm || 134) - (cur.bpm || 134);
        const absBpm = Math.abs(bpmDiff);
        // Prefer smooth slight upward BPM progression (+0..+3 BPM) and penalize large jumps
        let bpmScore = 60 - absBpm * 8;
        if (bpmDiff >= 0 && bpmDiff <= 3.5) bpmScore += 12;
        if (absBpm > 8) bpmScore -= 45;
        const total = keyScore * 1.2 + bpmScore;
        if (total > bestScore) {
          bestScore = total;
          bestIdx = i;
        }
      }
      ordered.push(pool.splice(bestIdx, 1)[0]);
    }

    return [...ordered, ...withoutMeta];
  }

  class CompilarrAudioEngine {
    constructor() {
      this.settings = this._loadSettings();
      this.ctx = null;
      this.decks = [null, null];
      this.activeIdx = 0;
      this.standbyReady = false;
      this.standbySeeked = false;
      this.standbyStartSec = 0.0;
      this.standbyQueueIndex = -1;
      this.standbyMeta = null;
      this.isTransitioning = false;
      this.mixNowRequested = false;
      this.transitionStage = "";
      this.transitionNextLabel = "";
      this.transitionNextReason = "";
      this.lastAutomixStyle = "";
      this.transitionEndTimer = null;
      this.pitchRecoveryTimer = null;
      this._pllTimer = null;
      this._pllTrim = 0.0;
      this._extraTimers = [];
      this.muted = false;

      // Callbacks wired by app.js
      this.onActiveDeckChanged = null;   // (newQueueIdx, standbyMeta) => void
      this.onRequestNextMeta = null;     // () => Promise<{ queueIndex, track, analysis } | null>
      this.onTransitionStatus = null;    // (statusText) => void
      this.onPlaybackState = null;       // () => void

      this._preloadRequestedForIdx = -1;
      this._rafId = null;
      this._pollIntervalId = null;
      this._visualizerCanvas = null;
    }

    _loadSettings() {
      try {
        const raw = localStorage.getItem("compilarr_audio_dsp_v2");
        if (raw) {
          const parsed = JSON.parse(raw);
          const merged = { ...DEFAULT_SETTINGS, ...parsed };
          if (!Array.isArray(merged.eqGains) || merged.eqGains.length !== 10) {
            merged.eqGains = [...DEFAULT_SETTINGS.eqGains];
          }
          return merged;
        }
      } catch (_) {}
      return { ...DEFAULT_SETTINGS, eqGains: [...DEFAULT_SETTINGS.eqGains] };
    }

    saveSettings() {
      try {
        localStorage.setItem("compilarr_audio_dsp_v2", JSON.stringify(this.settings));
      } catch (_) {}
    }

    ensureContext() {
      if (this.ctx) {
        if (this.ctx.state === "suspended") {
          this.ctx.resume().catch(() => {});
        }
        return this.ctx;
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();

      // Master summing bus
      this.masterBus = this.ctx.createGain();
      this.masterBus.gain.value = 1.0;

      // Shared Pioneer DJM Tempo-Synced Echo Send Bus (zero dry coloration when idle)
      this.echoIn = this.ctx.createGain();
      this.echoIn.gain.value = 1.0;
      this.echoDelay = this.ctx.createDelay(2.5);
      this.echoDelay.delayTime.value = 0.34;
      this.echoToneHP = this.ctx.createBiquadFilter();
      this.echoToneHP.type = "highpass";
      this.echoToneHP.frequency.value = 320;
      this.echoToneLP = this.ctx.createBiquadFilter();
      this.echoToneLP.type = "lowpass";
      this.echoToneLP.frequency.value = 5200;
      this.echoFeedback = this.ctx.createGain();
      this.echoFeedback.gain.value = 0.0;
      this.echoOut = this.ctx.createGain();
      this.echoOut.gain.value = 0.75;

      this.echoIn.connect(this.echoDelay);
      this.echoDelay.connect(this.echoToneHP);
      this.echoToneHP.connect(this.echoToneLP);
      this.echoToneLP.connect(this.echoOut);
      this.echoToneLP.connect(this.echoFeedback);
      this.echoFeedback.connect(this.echoDelay);
      this.echoOut.connect(this.masterBus);

      // Shared Breakdown Wash Stereo Reverb Send Bus (procedurally generated silky hall IR)
      this.reverbIn = this.ctx.createGain();
      this.reverbIn.gain.value = 1.0;
      this.reverbConvolver = this.ctx.createConvolver();
      this.reverbConvolver.buffer = this._buildReverbImpulse(2.4, 2.8);
      this.reverbToneHP = this.ctx.createBiquadFilter();
      this.reverbToneHP.type = "highpass";
      this.reverbToneHP.frequency.value = 280;
      this.reverbOut = this.ctx.createGain();
      this.reverbOut.gain.value = 0.72;

      this.reverbIn.connect(this.reverbConvolver);
      this.reverbConvolver.connect(this.reverbToneHP);
      this.reverbToneHP.connect(this.reverbOut);
      this.reverbOut.connect(this.masterBus);

      // Path A: Direct Bypass (clean pass-through)
      this.directGain = this.ctx.createGain();

      // Path B: Advanced DSP Chain (Preamp -> 10-Band EQ -> Crossfeed -> Brickwall Limiter)
      this.dspPreamp = this.ctx.createGain();
      this.eqFilters = EQ_BANDS.map((freq, idx) => {
        const f = this.ctx.createBiquadFilter();
        f.type = idx === 0 ? "lowshelf" : idx === EQ_BANDS.length - 1 ? "highshelf" : "peaking";
        f.frequency.value = freq;
        f.Q.value = 1.4;
        f.gain.value = this.settings.eqGains[idx] || 0;
        return f;
      });

      // Wire EQ chain
      this.masterBus.connect(this.dspPreamp);
      let prev = this.dspPreamp;
      for (const f of this.eqFilters) {
        prev.connect(f);
        prev = f;
      }
      this.eqOut = prev;

      // Headphone Crossfeed Matrix (Bauer-style L <-> R delayed low-pass bleed)
      this.cfDryGain = this.ctx.createGain();
      this.cfWetGain = this.ctx.createGain();
      this.cfSplitter = this.ctx.createChannelSplitter(2);
      this.cfMerger = this.ctx.createChannelMerger(2);
      this.cfLtoRFilter = this.ctx.createBiquadFilter();
      this.cfLtoRFilter.type = "lowpass";
      this.cfLtoRFilter.frequency.value = 700;
      this.cfRtoLFilter = this.ctx.createBiquadFilter();
      this.cfRtoLFilter.type = "lowpass";
      this.cfRtoLFilter.frequency.value = 700;
      this.cfLtoRDelay = this.ctx.createDelay(0.01);
      this.cfLtoRDelay.delayTime.value = 0.00028; // 280 us interaural head delay
      this.cfRtoLDelay = this.ctx.createDelay(0.01);
      this.cfRtoLDelay.delayTime.value = 0.00028;
      this.cfCrossGainL = this.ctx.createGain();
      this.cfCrossGainR = this.ctx.createGain();
      this.cfCrossGainL.gain.value = 0.28;
      this.cfCrossGainR.gain.value = 0.28;

      this.eqOut.connect(this.cfDryGain);
      this.eqOut.connect(this.cfSplitter);
      // Direct L->L, R->R inside wet matrix
      this.cfSplitter.connect(this.cfMerger, 0, 0);
      this.cfSplitter.connect(this.cfMerger, 1, 1);
      // Cross-bleed L->R and R->L
      this.cfSplitter.connect(this.cfLtoRFilter, 0);
      this.cfLtoRFilter.connect(this.cfLtoRDelay);
      this.cfLtoRDelay.connect(this.cfCrossGainL);
      this.cfCrossGainL.connect(this.cfMerger, 0, 1);

      this.cfSplitter.connect(this.cfRtoLFilter, 1);
      this.cfRtoLFilter.connect(this.cfRtoLDelay);
      this.cfRtoLDelay.connect(this.cfCrossGainR);
      this.cfCrossGainR.connect(this.cfMerger, 0, 0);

      this.cfMerger.connect(this.cfWetGain);

      // Transparent Brickwall Limiter (prevents clipping when EQ boosts or during DJ crossfades)
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -0.8;
      this.limiter.knee.value = 3.0;
      this.limiter.ratio.value = 12.0;
      this.limiter.attack.value = 0.002;
      this.limiter.release.value = 0.08;

      this.dspOutGain = this.ctx.createGain();
      this.cfDryGain.connect(this.limiter);
      this.cfWetGain.connect(this.limiter);
      this.limiter.connect(this.dspOutGain);

      // Master Volume & Live Spectrum Analyser
      this.masterVol = this.ctx.createGain();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.82;

      this.masterBus.connect(this.directGain);
      this.directGain.connect(this.masterVol);
      this.dspOutGain.connect(this.masterVol);
      this.masterVol.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);

      // Build Deck A (existing #audio-player if present) & Deck B
      const audioA = document.getElementById("audio-player") || document.createElement("audio");
      const audioB = document.getElementById("audio-player-b") || document.createElement("audio");
      audioA.crossOrigin = "anonymous";
      audioB.crossOrigin = "anonymous";
      audioA.preload = "auto";
      audioB.preload = "auto";

      this.decks[0] = this._createDeckStrip(audioA, 0);
      this.decks[1] = this._createDeckStrip(audioB, 1);

      // Default Deck A full open, Deck B muted
      this.decks[0].xfadeGain.gain.value = 1.0;
      this.decks[1].xfadeGain.gain.value = 0.0;

      this.applyDSPSettings();
      this.setVolume(this.settings.volume);
      this._startLoop();
      return this.ctx;
    }

    _createDeckStrip(audioEl, idx) {
      const src = this.ctx.createMediaElementSource(audioEl);
      // Pioneer DJM Isolator Low-Cut (20 Hz open -> 260 Hz crisp bass kill during Bass-Swap)
      const lowCut = this.ctx.createBiquadFilter();
      lowCut.type = "highpass";
      lowCut.frequency.value = 20;
      lowCut.Q.value = 0.72;

      const lowShelf = this.ctx.createBiquadFilter();
      lowShelf.type = "lowshelf";
      lowShelf.frequency.value = 220;
      lowShelf.gain.value = 0;

      const midPeak = this.ctx.createBiquadFilter();
      midPeak.type = "peaking";
      midPeak.frequency.value = 1000;
      midPeak.Q.value = 0.7;
      midPeak.gain.value = 0;

      const highShelf = this.ctx.createBiquadFilter();
      highShelf.type = "highshelf";
      highShelf.frequency.value = 5500;
      highShelf.gain.value = 0;

      // Pioneer DJM Sound Color FX High-Pass & Low-Pass Filter Sweeps
      const hpf = this.ctx.createBiquadFilter();
      hpf.type = "highpass";
      hpf.frequency.value = 20;
      hpf.Q.value = 1.45;

      const lpf = this.ctx.createBiquadFilter();
      lpf.type = "lowpass";
      lpf.frequency.value = 22000;
      lpf.Q.value = 1.15;

      const rgGain = this.ctx.createGain();
      rgGain.gain.value = 1.0;

      const xfadeGain = this.ctx.createGain();
      xfadeGain.gain.value = idx === 0 ? 1.0 : 0.0;

      // Pre-fader DJM FX sends so Echo Out & Breakdown Wash tails ring cleanly after dry fader drops
      const echoSend = this.ctx.createGain();
      echoSend.gain.value = 0.0;
      const reverbSend = this.ctx.createGain();
      reverbSend.gain.value = 0.0;

      src.connect(lowCut);
      lowCut.connect(lowShelf);
      lowShelf.connect(midPeak);
      midPeak.connect(highShelf);
      highShelf.connect(hpf);
      hpf.connect(lpf);
      lpf.connect(rgGain);
      rgGain.connect(xfadeGain);
      xfadeGain.connect(this.masterBus);

      rgGain.connect(echoSend);
      echoSend.connect(this.echoIn);
      rgGain.connect(reverbSend);
      reverbSend.connect(this.reverbIn);

      return {
        idx,
        audio: audioEl,
        src,
        lowCut,
        lowShelf,
        midPeak,
        highShelf,
        hpf,
        lpf,
        rgGain,
        xfadeGain,
        echoSend,
        reverbSend,
        meta: null,
        queueIndex: -1,
      };
    }

    _buildReverbImpulse(durationSec = 2.4, decay = 2.8) {
      const rate = this.ctx.sampleRate || 44100;
      const len = Math.floor(rate * durationSec);
      const buf = this.ctx.createBuffer(2, len, rate);
      for (let ch = 0; ch < 2; ch++) {
        const data = buf.getChannelData(ch);
        let lp = 0;
        for (let i = 0; i < len; i++) {
          const env = Math.pow(1 - i / len, decay);
          const white = Math.random() * 2 - 1;
          lp = lp * 0.72 + white * 0.28; // warm stereo hall damping
          data[i] = lp * env;
        }
      }
      return buf;
    }

    getActiveDeck() {
      this.ensureContext();
      return this.decks[this.activeIdx];
    }

    getStandbyDeck() {
      this.ensureContext();
      return this.decks[1 - this.activeIdx];
    }

    getActiveAudio() {
      if (!this.ctx) return document.getElementById("audio-player");
      return this.decks[this.activeIdx].audio;
    }

    _resetDeckStrip(deck, gainVal = 1.0) {
      const now = this.ctx.currentTime;
      for (const p of [deck.lowShelf.gain, deck.midPeak.gain, deck.highShelf.gain]) {
        p.cancelScheduledValues(now);
        p.setValueAtTime(0, now);
      }
      deck.lowCut.frequency.cancelScheduledValues(now);
      deck.lowCut.frequency.setValueAtTime(20, now);
      deck.hpf.frequency.cancelScheduledValues(now);
      deck.hpf.frequency.setValueAtTime(20, now);
      if (deck.lpf) {
        deck.lpf.frequency.cancelScheduledValues(now);
        deck.lpf.frequency.setValueAtTime(22000, now);
      }
      if (deck.echoSend) {
        deck.echoSend.gain.cancelScheduledValues(now);
        deck.echoSend.gain.setValueAtTime(0, now);
      }
      if (deck.reverbSend) {
        deck.reverbSend.gain.cancelScheduledValues(now);
        deck.reverbSend.gain.setValueAtTime(0, now);
      }
      deck.xfadeGain.gain.cancelScheduledValues(now);
      deck.xfadeGain.gain.setValueAtTime(gainVal, now);
      deck.audio.playbackRate = 1.0;
      try {
        deck.audio.preservesPitch = true;
      } catch (_) {}
    }

    applyDeckReplayGain(deck, meta) {
      if (!deck || !this.ctx) return;
      const now = this.ctx.currentTime;
      deck.rgGain.gain.cancelScheduledValues(now);

      const isDirect = this.settings.mode === "direct" || this.settings.dspBypass;
      if (isDirect || this.settings.replayGain === "off" || !meta) {
        deck.rgGain.gain.setTargetAtTime(1.0, now, 0.03);
        return;
      }

      let db = typeof meta.replaygain_db === "number" ? meta.replaygain_db : 0.0;
      if (this.settings.replayGain === "lufs16") {
        db -= 2.0; // -16 LUFS audiophile headroom target
      }
      // True-Peak safety ceiling (-0.5 dBFS) so ReplayGain never causes digital clipping
      if (typeof meta.true_peak_db === "number" && meta.true_peak_db + db > -0.5) {
        db = -0.5 - meta.true_peak_db;
      }
      db = Math.max(-12.0, Math.min(9.0, db));
      deck.rgGain.gain.setTargetAtTime(dbToLinear(db), now, 0.04);
    }

    applyDSPSettings() {
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      const bypass = this.settings.mode === "direct" || this.settings.dspBypass;

      this.directGain.gain.cancelScheduledValues(now);
      this.dspOutGain.gain.cancelScheduledValues(now);
      this.directGain.gain.setTargetAtTime(bypass ? 1.0 : 0.0, now, 0.02);
      this.dspOutGain.gain.setTargetAtTime(bypass ? 0.0 : 1.0, now, 0.02);

      this.dspPreamp.gain.setTargetAtTime(dbToLinear(this.settings.preampDb || 0), now, 0.02);
      for (let i = 0; i < this.eqFilters.length; i++) {
        this.eqFilters[i].gain.setTargetAtTime(Number(this.settings.eqGains[i]) || 0, now, 0.02);
      }

      // Crossfeed dry/wet toggle
      this.cfDryGain.gain.setTargetAtTime(this.settings.crossfeed ? 0.0 : 1.0, now, 0.025);
      this.cfWetGain.gain.setTargetAtTime(this.settings.crossfeed ? 0.85 : 0.0, now, 0.025);

      // Re-apply per-deck ReplayGain
      for (const d of this.decks) {
        if (d) this.applyDeckReplayGain(d, d.meta);
      }
    }

    setVolume(val) {
      this.settings.volume = Math.max(0, Math.min(1, Number(val) || 0));
      this.saveSettings();
      if (this.masterVol && this.ctx) {
        this.masterVol.gain.setTargetAtTime(this.muted ? 0.0 : this.settings.volume, this.ctx.currentTime, 0.015);
      }
    }

    setMuted(m) {
      this.muted = Boolean(m);
      if (this.masterVol && this.ctx) {
        this.masterVol.gain.setTargetAtTime(this.muted ? 0.0 : this.settings.volume, this.ctx.currentTime, 0.015);
      }
    }

    updateSettings(patch) {
      Object.assign(this.settings, patch);
      this.saveSettings();
      this.applyDSPSettings();
    }

    applyEqPreset(presetKey) {
      const p = EQ_PRESETS[presetKey];
      if (!p) return;
      this.settings.eqPreset = presetKey;
      this.settings.preampDb = p.preamp;
      this.settings.eqGains = [...p.gains];
      this.saveSettings();
      this.applyDSPSettings();
    }

    setEqBand(idx, gainDb) {
      if (idx < 0 || idx >= 10) return;
      this.settings.eqGains[idx] = Math.max(-12, Math.min(12, Number(gainDb) || 0));
      this.settings.eqPreset = "custom";
      this.saveSettings();
      this.applyDSPSettings();
    }

    _clearExtraTimers() {
      for (const id of this._extraTimers) {
        clearTimeout(id);
      }
      this._extraTimers = [];
      if (this._pllTimer) {
        clearInterval(this._pllTimer);
        this._pllTimer = null;
      }
      this._pllTrim = 0.0;
    }

    cancelActiveTransition() {
      if (this.transitionEndTimer) {
        clearTimeout(this.transitionEndTimer);
        this.transitionEndTimer = null;
      }
      if (this.pitchRecoveryTimer) {
        clearInterval(this.pitchRecoveryTimer);
        this.pitchRecoveryTimer = null;
      }
      this._clearExtraTimers();
      this.isTransitioning = false;
      this.mixNowRequested = false;
      this.transitionStage = "";
      this.transitionNextLabel = "";
      this.transitionNextReason = "";
      this.standbyReady = false;
      this.standbySeeked = false;
      this.standbyStartSec = 0.0;
      this.standbyQueueIndex = -1;
      this.standbyMeta = null;
      this._preloadRequestedForIdx = -1;
      if (this.ctx) {
        if (this.echoFeedback) {
          const now = this.ctx.currentTime;
          this.echoFeedback.gain.cancelScheduledValues(now);
          this.echoFeedback.gain.setValueAtTime(0.0, now);
        }
        const standby = this.getStandbyDeck();
        standby.audio.pause();
        this._resetDeckStrip(standby, 0.0);
        this._resetDeckStrip(this.getActiveDeck(), 1.0);
      }
      if (this.onTransitionStatus) this.onTransitionStatus("");
    }

    loadTrackImmediate(url, queueIndex, startSec = 0, meta = null) {
      this.ensureContext();
      this.cancelActiveTransition();

      const active = this.getActiveDeck();
      const standby = this.getStandbyDeck();
      standby.audio.pause();
      standby.audio.removeAttribute("src");
      this._resetDeckStrip(standby, 0.0);

      this._resetDeckStrip(active, 1.0);
      active.queueIndex = queueIndex;
      active.meta = meta;
      this.applyDeckReplayGain(active, meta);

      active.audio.src = url;
      if (startSec > 0) {
        const seekOnce = () => {
          active.audio.currentTime = startSec;
          active.audio.removeEventListener("loadedmetadata", seekOnce);
        };
        active.audio.addEventListener("loadedmetadata", seekOnce);
      }
      active.audio.play().catch(() => {});
      if (this.onPlaybackState) this.onPlaybackState();
    }

    setActiveTrackMeta(meta) {
      if (!this.ctx) return;
      const active = this.getActiveDeck();
      active.meta = { ...(active.meta || {}), ...(meta || {}) };
      this.applyDeckReplayGain(active, active.meta);
    }

    togglePlayPause() {
      this.ensureContext();
      const active = this.getActiveDeck();
      if (active.audio.paused) {
        active.audio.play().catch(() => {});
        if (this.isTransitioning) {
          this.getStandbyDeck().audio.play().catch(() => {});
        }
      } else {
        active.audio.pause();
        if (this.isTransitioning) {
          this.getStandbyDeck().audio.pause();
        }
      }
      if (this.onPlaybackState) this.onPlaybackState();
    }

    seekActive(targetSec) {
      if (!this.ctx) return;
      const active = this.getActiveDeck();
      if (this.isTransitioning) this.cancelActiveTransition();
      active.audio.currentTime = Math.max(0, targetSec);
      this._preloadRequestedForIdx = -1;
    }

    stopAll() {
      this.cancelActiveTransition();
      if (this.ctx) {
        for (const d of this.decks) {
          if (d) {
            d.audio.pause();
            d.audio.removeAttribute("src");
          }
        }
      }
    }

    _computeExactLocalBpm(meta, aroundSec, fallbackBpm) {
      const fb = fallbackBpm && fallbackBpm >= 75 && fallbackBpm <= 190 ? fallbackBpm : (meta && meta.bpm && meta.bpm >= 75 && meta.bpm <= 190 ? meta.bpm : null);
      const dbs = meta && Array.isArray(meta.downbeats) ? meta.downbeats : null;
      if (!dbs || dbs.length < 6) return fb;

      // Collect clean 4/4 bar durations around the mix zone (eliminates ±0.5 BPM integer rounding drift!)
      const localBars = [];
      const allBars = [];
      for (let i = 0; i < dbs.length - 1; i++) {
        const barLen = dbs[i + 1] - dbs[i];
        if (barLen >= 1.25 && barLen <= 3.6) {
          allBars.push(barLen);
          if (Math.abs(dbs[i] - aroundSec) <= 75) {
            localBars.push(barLen);
          }
        }
      }
      const sample = localBars.length >= 6 ? localBars : allBars;
      if (sample.length < 4) return fb;
      sample.sort((a, b) => a - b);
      const medBar = sample[Math.floor(sample.length / 2)];
      // Average tight cluster within ±4% of median for sub-0.01 BPM accuracy
      const tight = sample.filter((x) => Math.abs(x - medBar) / medBar <= 0.04);
      const avgBar = tight.length >= 3 ? tight.reduce((s, v) => s + v, 0) / tight.length : medBar;
      const exactBpm = 240.0 / avgBar;
      if (exactBpm >= 75 && exactBpm <= 190) {
        return exactBpm;
      }
      return fb;
    }

    _snapToDownbeats(sec, downbeats, maxSnap = 1.8) {
      if (!Array.isArray(downbeats) || downbeats.length < 2) return null;
      let best = downbeats[0];
      let bestDiff = Math.abs(best - sec);
      for (let i = 1; i < downbeats.length; i++) {
        const d = Math.abs(downbeats[i] - sec);
        if (d < bestDiff) {
          bestDiff = d;
          best = downbeats[i];
        }
      }
      return bestDiff <= maxSnap ? best : null;
    }

    _getLocalBeatPhase(curSec, meta, fallbackBeatSec) {
      const dbs = meta && Array.isArray(meta.downbeats) ? meta.downbeats : null;
      if (dbs && dbs.length >= 4) {
        // Binary search for exact 4/4 bar [dbs[lo], dbs[lo+1]] containing curSec -> 0 ms drift!
        let lo = 0;
        let hi = dbs.length - 2;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (dbs[mid + 1] <= curSec) lo = mid + 1;
          else if (dbs[mid] > curSec) hi = mid - 1;
          else {
            lo = mid;
            break;
          }
        }
        const idx = Math.max(0, Math.min(dbs.length - 2, lo));
        const barLen = dbs[idx + 1] - dbs[idx];
        if (barLen > 0.8 && barLen < 4.5) {
          const barPhase = (curSec - dbs[idx]) / barLen; // 0..1 across 4 beats
          const beatInBar = barPhase * 4.0;
          const beatPhase = ((beatInBar % 1.0) + 1.0) % 1.0;
          return { beatPhase, barPhase: ((barPhase % 1.0) + 1.0) % 1.0, localBeatSec: barLen / 4.0, hasDownbeats: true };
        }
      }
      const off = meta && typeof meta.beat_offset_sec === "number" ? meta.beat_offset_sec : 0.0;
      const beatPhase = ((((curSec - off) % fallbackBeatSec) + fallbackBeatSec) % fallbackBeatSec) / fallbackBeatSec;
      return { beatPhase, barPhase: beatPhase, localBeatSec: fallbackBeatSec, hasDownbeats: false };
    }

    _computeTriggerPoint(active) {
      const dur = active.audio.duration;
      if (!dur || !Number.isFinite(dur) || dur < 8) return null;

      const mode = this.settings.mode;
      const metaA = active.meta || {};
      // Already-mixed DJ album tracks play 0 ms Gapless back-to-back (never double-mix or cut early on IN/OUT cues!)
      if (metaA.is_mixed_album || mode === "direct" || mode === "gapless") {
        return { triggerSec: Math.max(1, dur - 0.045), transitionSec: 0.03, mode: "gapless" };
      }

      if (mode === "crossfade") {
        const xf = Math.min(dur * 0.35, Math.max(2, Number(this.settings.crossfadeSec) || 8));
        return { triggerSec: Math.max(1, dur - xf), transitionSec: xf, mode: "crossfade" };
      }

      // Trance DJ Automix mode
      const bpmA = metaA.bpm && metaA.bpm >= 80 && metaA.bpm <= 185 ? metaA.bpm : 134;
      const beatSec = 60.0 / bpmA;
      const desiredBeats = Number(this.settings.automixBeats) || 32;
      const desiredBars = Math.max(4, Math.round(desiredBeats / 4));
      let transSec = Math.min(dur * 0.35, Math.max(6, desiredBeats * beatSec));

      let triggerSec = dur - transSec - 1.5;
      if (this.settings.smartCues && typeof metaA.mix_out_sec === "number" && metaA.mix_out_sec > 15 && metaA.mix_out_sec < dur - 5) {
        triggerSec = metaA.mix_out_sec;
        transSec = Math.min(transSec, Math.max(6, dur - triggerSec - 0.5));
      }

      // Prefer exact AI Bar-1 Downbeats array (0 ms drift even at 9:45!)
      const dbs = Array.isArray(metaA.downbeats) ? metaA.downbeats : null;
      const snappedDb = dbs ? this._snapToDownbeats(triggerSec, dbs, beatSec * 4.5) : null;
      if (snappedDb !== null) {
        triggerSec = Math.max(8, Math.min(dur - 5, snappedDb));
        // Compute exact phrase duration directly from Deck A's real Bar-1 downbeats!
        const dbIdx = dbs.indexOf(snappedDb);
        if (dbIdx >= 0 && dbIdx + desiredBars < dbs.length) {
          const exactPhrase = dbs[dbIdx + desiredBars] - dbs[dbIdx];
          if (exactPhrase >= 5 && triggerSec + exactPhrase < dur - 0.4) {
            transSec = exactPhrase;
          }
        }
      } else if (typeof metaA.beat_offset_sec === "number") {
        const k = Math.round((triggerSec - metaA.beat_offset_sec) / beatSec);
        triggerSec = Math.max(10, Math.min(dur - 4, metaA.beat_offset_sec + k * beatSec));
      }

      return { triggerSec, transitionSec: transSec, mode: "automix", bpmA, beatSec };
    }

    _computeSnappedStartB(metaB) {
      if (!metaB || metaB.is_mixed_album || !this.settings.smartCues) return 0.0;
      let startB = typeof metaB.mix_in_sec === "number" && metaB.mix_in_sec > 0.15 ? metaB.mix_in_sec : 0.0;
      const dbs = Array.isArray(metaB.downbeats) ? metaB.downbeats : null;
      if (dbs && dbs.length >= 2) {
        const snapped = this._snapToDownbeats(startB, dbs, 2.2);
        if (snapped !== null) return Math.max(0.0, snapped);
      }
      const bpmB = metaB.bpm && metaB.bpm >= 80 && metaB.bpm <= 185 ? metaB.bpm : null;
      if (bpmB && typeof metaB.beat_offset_sec === "number") {
        const bp = 60.0 / bpmB;
        const k = Math.max(0, Math.round((startB - metaB.beat_offset_sec) / bp));
        startB = Math.max(0.0, metaB.beat_offset_sec + k * bp);
      }
      return startB;
    }

    async _maybePreloadNext(active, plan, forceNow = false) {
      if (this.isTransitioning || !this.onRequestNextMeta) return;
      if (this._preloadRequestedForIdx === active.queueIndex) return;
      if (!forceNow && active.audio.currentTime < plan.triggerSec - 26) return;

      this._preloadRequestedForIdx = active.queueIndex;
      try {
        const nextInfo = await this.onRequestNextMeta();
        if (!nextInfo || !nextInfo.track) {
          if (forceNow) this._preloadRequestedForIdx = -1;
          return;
        }

        const standby = this.getStandbyDeck();
        this.standbyQueueIndex = nextInfo.queueIndex;
        this.standbyMeta = nextInfo.analysis || nextInfo.track;
        this.transitionNextLabel = nextInfo.track.label || "";
        this.transitionNextReason = nextInfo.track.match_reason || "";
        standby.queueIndex = nextInfo.queueIndex;
        standby.meta = this.standbyMeta;
        this._resetDeckStrip(standby, 0.0);
        this.applyDeckReplayGain(standby, this.standbyMeta);

        const startB = plan.mode === "automix" ? this._computeSnappedStartB(this.standbyMeta) : 0.0;
        this.standbyStartSec = startB;
        this.standbySeeked = startB <= 0.015;

        // Pre-seek Deck B right after metadata loads so it is ALREADY decoded & parked on Beat 1 before the mix!
        const onMetaLoaded = () => {
          standby.audio.removeEventListener("loadedmetadata", onMetaLoaded);
          if (startB > 0.015 && standby.audio.duration && startB < standby.audio.duration - 8) {
            const onSeekDone = () => {
              standby.audio.removeEventListener("seeked", onSeekDone);
              this.standbySeeked = true;
            };
            standby.audio.addEventListener("seeked", onSeekDone, { once: true });
            try {
              standby.audio.currentTime = startB;
            } catch (_) {
              this.standbySeeked = true;
            }
          } else {
            this.standbySeeked = true;
          }
        };
        standby.audio.addEventListener("loadedmetadata", onMetaLoaded, { once: true });

        standby.audio.src = `/api/audio/preview?path=${encodeURIComponent(nextInfo.track.file_path)}`;
        standby.audio.load();
        this.standbyReady = true;

        if (this.settings.mode === "automix" && !this.isTransitioning) {
          const rsn = this.transitionNextReason ? ` (${this.transitionNextReason})` : "";
          this._emitTransitionStatus(`🎧 Deck B Cued: ${this.transitionNextLabel}${rsn}`);
        }
      } catch (_) {
        this._preloadRequestedForIdx = -1;
      }
    }

    async triggerMixNow() {
      this.ensureContext();
      const active = this.getActiveDeck();
      if (!active || !active.audio.src || active.audio.paused) return false;
      if (this.isTransitioning) return false;

      // Ensure DJ Automix mode is active when user explicitly asks to DJ Mix Now!
      if (this.settings.mode !== "automix") {
        this.updateSettings({ mode: "automix" });
      }
      this.mixNowRequested = true;
      this._emitTransitionStatus("🎛 Preparing Beatmatched DJ Mix...");

      const plan = this._computeTriggerPoint(active) || {
        triggerSec: active.audio.currentTime + 0.5,
        transitionSec: 14,
        mode: "automix",
        bpmA: (active.meta && active.meta.bpm) || 134,
        beatSec: 60 / ((active.meta && active.meta.bpm) || 134),
      };

      if (!this.standbyReady) {
        this._preloadRequestedForIdx = -1;
        await this._maybePreloadNext(active, plan, true);
      }
      if (!this.standbyReady) {
        this.mixNowRequested = false;
        this._emitTransitionStatus("");
        return false;
      }
      return true;
    }

    _silentHardSnapPhase(active, standby, bpmA, bpmB) {
      if (!this.isTransitioning || !bpmA || !bpmB) return;
      const metaA = active.meta || {};
      const metaB = standby.meta || {};
      const beatSecA = 60.0 / bpmA;
      const beatSecB = 60.0 / bpmB;

      const curA = active.audio.currentTime;
      const curB = standby.audio.currentTime;
      const pA = this._getLocalBeatPhase(curA, metaA, beatSecA);
      const pB = this._getLocalBeatPhase(curB, metaB, beatSecB);

      let errSec = 0;
      if (pA.hasDownbeats && pB.hasDownbeats) {
        // Align Beat 1 of 4/4 Bar on Deck B directly onto Beat 1 of 4/4 Bar on Deck A!
        let errBars = pA.barPhase - pB.barPhase;
        if (errBars > 0.5) errBars -= 1.0;
        if (errBars < -0.5) errBars += 1.0;
        errSec = errBars * (pB.localBeatSec * 4.0);
        // If bar-snap would seek backward before start of file, fall back to kick-to-kick beat lock
        if (curB + errSec < 0.0) {
          let errBeats = pA.beatPhase - pB.beatPhase;
          if (errBeats > 0.5) errBeats -= 1.0;
          if (errBeats < -0.5) errBeats += 1.0;
          errSec = errBeats * pB.localBeatSec;
        }
      } else {
        let errBeats = pA.beatPhase - pB.beatPhase;
        if (errBeats > 0.5) errBeats -= 1.0;
        if (errBeats < -0.5) errBeats += 1.0;
        errSec = errBeats * pB.localBeatSec;
      }

      // Micro-seek while Deck B fader is still muted (0.0001) to wipe out 100% of Chrome play() startup latency!
      if (Math.abs(errSec) > 0.012 && curB + errSec >= 0 && standby.audio.duration && curB + errSec < standby.audio.duration - 4) {
        try {
          standby.audio.currentTime = curB + errSec;
        } catch (_) {}
      }
    }

    _startContinuousPhaseLock(active, standby, bpmA, bpmB, matchedRate) {
      if (this._pllTimer) {
        clearInterval(this._pllTimer);
        this._pllTimer = null;
      }
      if (!bpmA || !bpmB) return;
      this._pllTrim = 0.0;
      const metaA = active.meta || {};
      const metaB = standby.meta || {};
      const beatSecA = 60.0 / bpmA;
      const beatSecB = 60.0 / bpmB;

      // Closed-loop Proportional-Integral (PI) Beatgrid PLL running every 120 ms across the ENTIRE transition!
      this._pllTimer = setInterval(() => {
        if (!this.isTransitioning || active.audio.paused || standby.audio.paused) return;
        const pA = this._getLocalBeatPhase(active.audio.currentTime, metaA, beatSecA);
        const pB = this._getLocalBeatPhase(standby.audio.currentTime, metaB, beatSecB);

        let errBeats = pA.beatPhase - pB.beatPhase; // >0 means Deck B lags behind Deck A's kick
        if (errBeats > 0.5) errBeats -= 1.0;
        if (errBeats < -0.5) errBeats += 1.0;

        if (Math.abs(errBeats) <= 0.010) {
          // Locked within ~4 ms! Hold steady at trimmed rate.
          const holdRate = Math.max(0.85, Math.min(1.18, matchedRate * (1.0 + this._pllTrim)));
          try {
            if (Math.abs(standby.audio.playbackRate - holdRate) > 0.001) {
              standby.audio.playbackRate = holdRate;
            }
          } catch (_) {}
          return;
        }

        // Integral drift trim learns exact sub-0.05 BPM difference so drift settles to 0.00 ms
        this._pllTrim = Math.max(-0.025, Math.min(0.025, this._pllTrim + errBeats * 0.010));
        // Smooth inaudible proportional jog-wheel bend (±5.5% max)
        const pBend = Math.max(-0.055, Math.min(0.055, errBeats * 0.45));
        const targetRate = Math.max(0.85, Math.min(1.18, matchedRate * (1.0 + this._pllTrim + pBend)));
        try {
          standby.audio.playbackRate = targetRate;
        } catch (_) {}
      }, 120);
    }

    _pickAutomixStyle(active, standby, bpmA, bpmB, matchedRate) {
      const requested = this.settings.automixStyle || "smart";
      if (requested !== "smart") {
        this.lastAutomixStyle = requested;
        return requested;
      }

      // Smart Auto DJ style picker: adapts to BPM delta & alternates naturally so sets never feel repetitive!
      const bpmGap = bpmB ? Math.abs(bpmA - bpmB) : 0;
      const rateDiff = Math.abs(matchedRate - 1.0);

      let pool;
      if (bpmGap > 6.5 || rateDiff > 0.055) {
        pool = ["echo_out", "wash"];
      } else if (bpmGap <= 2.2) {
        pool = ["bass_swap", "filter_blend", "bass_swap", "echo_out", "drop_swap", "wash"];
      } else {
        pool = ["filter_blend", "echo_out", "bass_swap", "wash"];
      }

      const filtered = pool.filter((s) => s !== this.lastAutomixStyle);
      const choices = filtered.length ? filtered : pool;
      const chosen = choices[Math.floor(Math.random() * choices.length)];
      this.lastAutomixStyle = chosen;
      return chosen;
    }

    _executeTransition(active, standby, plan) {
      this.isTransitioning = true;
      this.mixNowRequested = false;
      this._clearExtraTimers();

      const durRem = Math.max(4, (active.audio.duration || 60) - active.audio.currentTime - 0.35);

      // Compute exact sub-0.01 BPM locally from AI downbeats[] around the mix zone (eliminates integer-BPM drift!)
      const metaA = active.meta || {};
      const metaB = standby.meta || {};
      const bpmA = this._computeExactLocalBpm(metaA, active.audio.currentTime, plan.bpmA || metaA.bpm || 134) || 134;
      const bpmB = this._computeExactLocalBpm(metaB, this.standbyStartSec || 0, metaB.bpm || null);
      const beatSec = 60.0 / bpmA;
      let matchedRate = 1.0;
      let canBeatmatch = false;

      if (plan.mode === "automix" && this.settings.beatmatch && bpmB) {
        let ratio = bpmA / bpmB;
        if (ratio > 1.8 && ratio < 2.2) ratio /= 2;
        else if (ratio > 0.45 && ratio < 0.56) ratio *= 2;
        if (ratio >= 0.91 && ratio <= 1.09) {
          matchedRate = ratio;
          canBeatmatch = true;
        }
      }

      // If BPM gap is too large (>9%) to beatmatch cleanly, use a shorter Echo Out / Wash instead of clashing kicks!
      const T =
        plan.mode === "gapless"
          ? 0.03
          : plan.mode === "automix" && !canBeatmatch && bpmB
            ? Math.min(durRem, Math.max(6, Math.min(11, plan.transitionSec)))
            : Math.min(durRem, Math.max(4, plan.transitionSec));

      try {
        standby.audio.preservesPitch = true;
        standby.audio.playbackRate = matchedRate;
      } catch (_) {}

      const beginPlayback = () => {
        if (!this.isTransitioning) return;
        const t0 = this.ctx.currentTime;

        if (plan.mode === "gapless") {
          active.xfadeGain.gain.cancelScheduledValues(t0);
          standby.xfadeGain.gain.cancelScheduledValues(t0);
          active.xfadeGain.gain.setValueAtTime(1.0, t0);
          active.xfadeGain.gain.linearRampToValueAtTime(0.0, t0 + 0.025);
          standby.xfadeGain.gain.setValueAtTime(0.0, t0);
          standby.xfadeGain.gain.linearRampToValueAtTime(1.0, t0 + 0.025);
          this._emitTransitionStatus("Gapless 0ms Handover");
        } else if (plan.mode === "crossfade") {
          active.xfadeGain.gain.cancelScheduledValues(t0);
          standby.xfadeGain.gain.cancelScheduledValues(t0);
          active.xfadeGain.gain.setValueCurveAtTime(FADE_OUT_CURVE, t0, T);
          standby.xfadeGain.gain.setValueCurveAtTime(FADE_IN_CURVE, t0, T);
          this._emitTransitionStatus(`Crossfade (${Math.round(T)}s) → ${this.transitionNextLabel}`);
        } else {
          // --- MULTI-STYLE PIONEER CDJ/DJM TRANCE DJ AUTOMIX WITH CONTINUOUS PLL PHASE-LOCK ---
          let style = this._pickAutomixStyle(active, standby, bpmA, bpmB, matchedRate);
          if (!canBeatmatch && bpmB && (style === "bass_swap" || style === "drop_swap")) {
            // Never overlay two un-beatmatchable kick drums! Switch cleanly to Echo Out / Breakdown Wash.
            style = this.lastAutomixStyle === "echo_out" ? "wash" : "echo_out";
            this.lastAutomixStyle = style;
          }

          const pctDiff = (matchedRate - 1.0) * 100;
          const syncText = !canBeatmatch && bpmB
            ? `BPM Jump ${bpmA.toFixed(1)}→${bpmB.toFixed(1)} (Echo/Wash)`
            : Math.abs(pctDiff) >= 0.12
              ? `PLL Sync ${bpmA.toFixed(1)} BPM (${pctDiff > 0 ? "+" : ""}${pctDiff.toFixed(1)}%)`
              : `PLL Beatlocked ${bpmA.toFixed(1)} BPM`;
          const keyStr = metaB.camelot_key ? ` [${metaB.camelot_key}]` : "";

          // Keep Deck B muted for 180 ms while silent hard-snap wipes out browser play() startup latency!
          const silentLockDelay = canBeatmatch ? 0.18 : 0.02;
          const tIn = t0 + silentLockDelay;
          const swapSec = T * 0.5;
          const swapTime = t0 + swapSec;
          const swapDur = Math.max(0.28, Math.min(0.95, beatSec * 1.1));
          const echoTime = Math.max(0.16, Math.min(1.2, beatSec * 0.75)); // 3/4-beat Pioneer DJM trance echo

          if (canBeatmatch && bpmB) {
            // 1) Silent hard-snap at 55ms (locks Beat 1 to <5ms BEFORE Deck B's fader rises!)
            this._extraTimers.push(
              setTimeout(() => this._silentHardSnapPhase(active, standby, bpmA, bpmB), 55)
            );
            // 2) Continuous Closed-Loop PI Phase-Lock across the ENTIRE transition (every 120ms)
            this._extraTimers.push(
              setTimeout(() => this._startContinuousPhaseLock(active, standby, bpmA, bpmB, matchedRate), 210)
            );
          }

          if (style === "echo_out") {
            // === STYLE 2: PIONEER DJM 3/4-BEAT ECHO OUT ===
            this.echoDelay.delayTime.cancelScheduledValues(t0);
            this.echoDelay.delayTime.setValueAtTime(echoTime, t0);
            this.echoFeedback.gain.cancelScheduledValues(t0);
            this.echoFeedback.gain.setValueAtTime(0.56, t0);
            this.echoFeedback.gain.setValueAtTime(0.54, t0 + T * 0.72);
            this.echoFeedback.gain.linearRampToValueAtTime(0.0, t0 + T);

            standby.xfadeGain.gain.cancelScheduledValues(t0);
            standby.xfadeGain.gain.setValueAtTime(0.0001, t0);
            standby.xfadeGain.gain.setValueAtTime(0.0001, tIn);
            standby.xfadeGain.gain.linearRampToValueAtTime(1.0, Math.max(tIn + 0.5, swapTime));
            standby.lowCut.frequency.cancelScheduledValues(t0);
            standby.lowCut.frequency.setValueAtTime(220, t0);
            standby.lowCut.frequency.exponentialRampToValueAtTime(20, Math.max(tIn + 0.5, swapTime));

            active.echoSend.gain.cancelScheduledValues(t0);
            active.echoSend.gain.setValueAtTime(0.0, t0);
            active.echoSend.gain.linearRampToValueAtTime(0.82, Math.max(t0 + 0.5, swapTime - beatSec));
            active.echoSend.gain.setValueAtTime(0.82, swapTime);
            active.echoSend.gain.linearRampToValueAtTime(0.0, swapTime + Math.min(2.2, beatSec * 3));

            active.hpf.frequency.cancelScheduledValues(t0);
            active.hpf.frequency.setValueAtTime(20, t0);
            active.hpf.frequency.exponentialRampToValueAtTime(1850, swapTime + beatSec);

            active.xfadeGain.gain.cancelScheduledValues(t0);
            active.xfadeGain.gain.setValueAtTime(1.0, t0);
            active.xfadeGain.gain.linearRampToValueAtTime(0.85, Math.max(t0 + 0.5, swapTime - beatSec));
            active.xfadeGain.gain.linearRampToValueAtTime(0.0001, swapTime + beatSec * 0.5);

            this._emitTransitionStatus(
              `🌊 Echo Out (3/4b DJM Echo • ${syncText}) → ${this.transitionNextLabel}${keyStr}`
            );
          } else if (style === "filter_blend") {
            // === STYLE 3: DUAL FILTER BLEND (LPF IN + HPF OUT) ===
            standby.xfadeGain.gain.cancelScheduledValues(t0);
            standby.xfadeGain.gain.setValueAtTime(0.0001, t0);
            standby.xfadeGain.gain.setValueCurveAtTime(FADE_IN_CURVE, tIn, Math.max(1.0, T - silentLockDelay));
            standby.lpf.frequency.cancelScheduledValues(t0);
            standby.lpf.frequency.setValueAtTime(380, t0);
            standby.lpf.frequency.exponentialRampToValueAtTime(22000, t0 + T * 0.85);
            standby.lowCut.frequency.cancelScheduledValues(t0);
            standby.lowCut.frequency.setValueAtTime(210, t0);
            standby.lowCut.frequency.exponentialRampToValueAtTime(20, swapTime);

            active.xfadeGain.gain.cancelScheduledValues(t0);
            active.xfadeGain.gain.setValueCurveAtTime(FADE_OUT_CURVE, t0, T);
            active.hpf.frequency.cancelScheduledValues(t0);
            active.hpf.frequency.setValueAtTime(20, t0);
            active.hpf.frequency.exponentialRampToValueAtTime(3400, t0 + T);

            this._emitTransitionStatus(
              `🎚 Dual Filter Blend (LPF In / HPF Out • ${syncText}) → ${this.transitionNextLabel}${keyStr}`
            );
          } else if (style === "drop_swap") {
            // === STYLE 4: PHRASE CUT / DROP-SWAP ===
            const cutDur = Math.max(0.14, beatSec * 0.35);
            this.echoDelay.delayTime.cancelScheduledValues(t0);
            this.echoDelay.delayTime.setValueAtTime(echoTime, t0);
            this.echoFeedback.gain.cancelScheduledValues(t0);
            this.echoFeedback.gain.setValueAtTime(0.52, t0);
            this.echoFeedback.gain.setValueAtTime(0.48, swapTime + beatSec * 2);
            this.echoFeedback.gain.linearRampToValueAtTime(0.0, t0 + T);

            standby.xfadeGain.gain.cancelScheduledValues(t0);
            standby.xfadeGain.gain.setValueAtTime(0.0001, t0);
            standby.xfadeGain.gain.setValueAtTime(0.0001, tIn);
            standby.xfadeGain.gain.linearRampToValueAtTime(0.72, Math.max(tIn + 0.4, swapTime - cutDur));
            standby.xfadeGain.gain.linearRampToValueAtTime(1.0, swapTime + cutDur * 0.5);

            standby.lowCut.frequency.cancelScheduledValues(t0);
            standby.lowCut.frequency.setValueAtTime(280, t0);
            standby.lowCut.frequency.setValueAtTime(280, swapTime - cutDur * 0.4);
            standby.lowCut.frequency.exponentialRampToValueAtTime(20, swapTime + cutDur * 0.5);

            active.echoSend.gain.cancelScheduledValues(t0);
            active.echoSend.gain.setValueAtTime(0.0, t0);
            active.echoSend.gain.setValueAtTime(0.0, Math.max(t0, swapTime - beatSec * 1.2));
            active.echoSend.gain.linearRampToValueAtTime(0.85, Math.max(t0 + 0.1, swapTime - 0.05));
            active.echoSend.gain.linearRampToValueAtTime(0.0, swapTime + beatSec * 0.6);

            active.xfadeGain.gain.cancelScheduledValues(t0);
            active.xfadeGain.gain.setValueAtTime(1.0, t0);
            active.xfadeGain.gain.setValueAtTime(1.0, swapTime - cutDur * 0.25);
            active.xfadeGain.gain.linearRampToValueAtTime(0.0001, swapTime + cutDur * 0.5);

            this._emitTransitionStatus(
              `⚡ Drop-Swap Cue (${syncText} • Cut in ${Math.round(swapSec)}s) → ${this.transitionNextLabel}${keyStr}`
            );
            this._extraTimers.push(
              setTimeout(() => {
                if (!this.isTransitioning) return;
                this._emitTransitionStatus(`⚡ DROP-SWAP! (Echo Tail) → ${this.transitionNextLabel}${keyStr}`);
              }, Math.max(100, Math.round(swapSec * 1000)))
            );
          } else if (style === "wash") {
            // === STYLE 5: BREAKDOWN WASH (STEREO REVERB + FILTER SWELL) ===
            standby.xfadeGain.gain.cancelScheduledValues(t0);
            standby.xfadeGain.gain.setValueAtTime(0.0001, t0);
            standby.xfadeGain.gain.setValueAtTime(0.0001, tIn);
            standby.xfadeGain.gain.linearRampToValueAtTime(0.92, Math.max(tIn + 0.5, swapTime));
            standby.xfadeGain.gain.linearRampToValueAtTime(1.0, t0 + T * 0.85);
            standby.lpf.frequency.cancelScheduledValues(t0);
            standby.lpf.frequency.setValueAtTime(900, t0);
            standby.lpf.frequency.exponentialRampToValueAtTime(22000, t0 + T * 0.78);
            standby.lowCut.frequency.cancelScheduledValues(t0);
            standby.lowCut.frequency.setValueAtTime(240, t0);
            standby.lowCut.frequency.setValueAtTime(240, swapTime - swapDur * 0.4);
            standby.lowCut.frequency.exponentialRampToValueAtTime(20, swapTime + swapDur * 0.6);

            active.reverbSend.gain.cancelScheduledValues(t0);
            active.reverbSend.gain.setValueAtTime(0.0, t0);
            active.reverbSend.gain.linearRampToValueAtTime(0.78, swapTime);
            active.reverbSend.gain.linearRampToValueAtTime(0.0, t0 + T * 0.92);

            active.hpf.frequency.cancelScheduledValues(t0);
            active.hpf.frequency.setValueAtTime(20, t0);
            active.hpf.frequency.exponentialRampToValueAtTime(2600, t0 + T * 0.9);

            active.xfadeGain.gain.cancelScheduledValues(t0);
            active.xfadeGain.gain.setValueAtTime(1.0, t0);
            active.xfadeGain.gain.linearRampToValueAtTime(0.0001, t0 + T * 0.82);

            this._emitTransitionStatus(
              `✨ Breakdown Wash (Hall Reverb + Filter • ${syncText}) → ${this.transitionNextLabel}${keyStr}`
            );
          } else {
            // === STYLE 1: CLASSIC TRANCE DJ ISOLATOR BASS-SWAP ===
            standby.xfadeGain.gain.cancelScheduledValues(t0);
            standby.xfadeGain.gain.setValueAtTime(0.0001, t0);
            standby.xfadeGain.gain.setValueAtTime(0.0001, tIn);
            standby.xfadeGain.gain.linearRampToValueAtTime(0.88, Math.max(tIn + 0.5, t0 + T * 0.32));
            standby.xfadeGain.gain.linearRampToValueAtTime(1.0, swapTime + swapDur * 0.4);

            standby.highShelf.gain.cancelScheduledValues(t0);
            standby.highShelf.gain.setValueAtTime(-3.5, t0);
            standby.highShelf.gain.linearRampToValueAtTime(0.0, t0 + T * 0.38);

            active.xfadeGain.gain.cancelScheduledValues(t0);
            active.xfadeGain.gain.setValueAtTime(1.0, t0);
            active.xfadeGain.gain.setValueAtTime(0.95, swapTime);
            active.xfadeGain.gain.linearRampToValueAtTime(0.0001, t0 + T);

            if (this.settings.bassSwap) {
              standby.lowCut.frequency.cancelScheduledValues(t0);
              standby.lowCut.frequency.setValueAtTime(260, t0);
              standby.lowCut.frequency.setValueAtTime(260, swapTime - swapDur * 0.35);
              standby.lowCut.frequency.exponentialRampToValueAtTime(20, swapTime + swapDur * 0.55);

              standby.lowShelf.gain.cancelScheduledValues(t0);
              standby.lowShelf.gain.setValueAtTime(-18.0, t0);
              standby.lowShelf.gain.setValueAtTime(-18.0, swapTime - swapDur * 0.35);
              standby.lowShelf.gain.linearRampToValueAtTime(0.0, swapTime + swapDur * 0.55);

              active.lowCut.frequency.cancelScheduledValues(t0);
              active.lowCut.frequency.setValueAtTime(20, t0);
              active.lowCut.frequency.setValueAtTime(20, swapTime - swapDur * 0.35);
              active.lowCut.frequency.exponentialRampToValueAtTime(270, swapTime + swapDur * 0.55);

              active.lowShelf.gain.cancelScheduledValues(t0);
              active.lowShelf.gain.setValueAtTime(0.0, t0);
              active.lowShelf.gain.setValueAtTime(0.0, swapTime - swapDur * 0.35);
              active.lowShelf.gain.linearRampToValueAtTime(-20.0, swapTime + swapDur * 0.55);
            }

            if (this.settings.hpfSweep) {
              active.hpf.frequency.cancelScheduledValues(t0);
              active.hpf.frequency.setValueAtTime(20, t0);
              active.hpf.frequency.setValueAtTime(26, swapTime);
              active.hpf.frequency.exponentialRampToValueAtTime(2400, t0 + T);
            }

            this._emitTransitionStatus(
              `🎛 Mixing In (${syncText} • Bass-Swap in ${Math.round(swapSec)}s) → ${this.transitionNextLabel}${keyStr}`
            );
            if (this.settings.bassSwap) {
              this._extraTimers.push(
                setTimeout(() => {
                  if (!this.isTransitioning) return;
                  this._emitTransitionStatus(
                    `🔥 BASS-SWAP!${this.settings.hpfSweep ? " • HPF Filter Sweep Out" : ""} → ${this.transitionNextLabel}${keyStr}`
                  );
                }, Math.max(100, Math.round(swapSec * 1000)))
              );
            }
          }
        }

        // Complete handover once transition finishes
        this.transitionEndTimer = setTimeout(() => {
          const finalRate = matchedRate * (1.0 + (this._pllTrim || 0.0));
          this._finishTransition(active, standby, finalRate);
        }, Math.max(40, Math.round(T * 1000)));
      };

      // Only seek at launch if pre-seek didn't finish yet
      if (!this.standbySeeked && this.standbyStartSec > 0.05) {
        try {
          standby.audio.currentTime = this.standbyStartSec;
        } catch (_) {}
      }
      standby.audio.play().then(beginPlayback).catch(() => {
        this.cancelActiveTransition();
      });
    }

    _finishTransition(oldActive, newActive, startedRate) {
      this._clearExtraTimers();
      oldActive.audio.pause();
      if (this.echoFeedback && this.ctx) {
        const now = this.ctx.currentTime;
        this.echoFeedback.gain.cancelScheduledValues(now);
        this.echoFeedback.gain.setValueAtTime(0.0, now);
      }
      this._resetDeckStrip(oldActive, 0.0);
      this._resetDeckStrip(newActive, 1.0);
      // Preserve matched rate briefly for smooth DJ pitch-ride recovery back to 1.000
      if (Math.abs(startedRate - 1.0) > 0.002) {
        newActive.audio.playbackRate = startedRate;
        let step = 0;
        const totalSteps = 30; // 6 seconds @ 200ms
        this.pitchRecoveryTimer = setInterval(() => {
          step++;
          const frac = Math.min(1, step / totalSteps);
          newActive.audio.playbackRate = startedRate + (1.0 - startedRate) * frac;
          if (step >= totalSteps) {
            newActive.audio.playbackRate = 1.0;
            clearInterval(this.pitchRecoveryTimer);
            this.pitchRecoveryTimer = null;
          }
        }, 200);
      }

      this.activeIdx = newActive.idx;
      const promotedIdx = this.standbyQueueIndex;
      const promotedMeta = this.standbyMeta;

      this.isTransitioning = false;
      this.mixNowRequested = false;
      this.standbyReady = false;
      this.standbySeeked = false;
      this.standbyStartSec = 0.0;
      this.standbyQueueIndex = -1;
      this.standbyMeta = null;
      this._preloadRequestedForIdx = -1;
      this._emitTransitionStatus("");

      if (this.onActiveDeckChanged) {
        this.onActiveDeckChanged(promotedIdx, promotedMeta);
      }
    }

    _emitTransitionStatus(msg) {
      this.transitionStage = msg;
      if (this.onTransitionStatus) this.onTransitionStatus(msg);
    }

    attachVisualizerCanvas(canvasEl) {
      this._visualizerCanvas = canvasEl;
    }

    _drawMiniVisualizer() {
      const canvas = this._visualizerCanvas;
      if (!canvas || !this.analyser || canvas.offsetParent === null) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const dpr = window.devicePixelRatio || 1;
      const w = Math.floor(rect.width);
      const h = Math.floor(rect.height);
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      const ctx = canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const bins = new Uint8Array(this.analyser.frequencyBinCount);
      this.analyser.getByteFrequencyData(bins);

      const cs = getComputedStyle(document.documentElement);
      const c1 = cs.getPropertyValue("--accent").trim() || "#22d3ee";
      const c2 = cs.getPropertyValue("--accent-2").trim() || "#818cf8";
      const grad = ctx.createLinearGradient(0, h, 0, 0);
      grad.addColorStop(0, c1);
      grad.addColorStop(1, c2);

      const bars = 32;
      const gap = 2;
      const bw = Math.max(2, (w - gap * (bars - 1)) / bars);
      for (let i = 0; i < bars; i++) {
        // Log-ish frequency mapping across 128 bins
        const binIdx = Math.min(bins.length - 1, Math.floor(Math.pow(i / bars, 1.55) * (bins.length * 0.85)));
        const val = bins[binIdx] / 255;
        const bh = Math.max(2, val * (h - 4));
        ctx.fillStyle = grad;
        ctx.fillRect(i * (bw + gap), h - bh, bw, bh);
      }
    }

    _isOnDownbeat(active, beatSec) {
      const meta = active.meta || {};
      const p = this._getLocalBeatPhase(active.audio.currentTime, meta, beatSec);
      if (p.hasDownbeats) {
        // Launch strictly on Beat 1 of the next 4/4 bar!
        return p.barPhase < 0.035 || 1.0 - p.barPhase < 0.035;
      }
      return p.beatPhase < 0.08 || 1.0 - p.beatPhase < 0.08;
    }

    _checkTransitionTick() {
      if (!this.ctx) return;
      const active = this.getActiveDeck();
      if (!active || active.audio.paused || !active.audio.duration) return;

      // Skip automatic mixing when playing a single-file CUE continuous DJ mix
      if (window.playerState && window.playerState.cueChapters && window.playerState.cueChapters.length > 0) {
        return;
      }

      const plan = this._computeTriggerPoint(active);
      if (!plan) return;

      if (!this.isTransitioning) {
        this._maybePreloadNext(active, plan);

        if (this.standbyReady) {
          const standby = this.getStandbyDeck();
          const deckReady = standby.audio.readyState >= 2 && (this.standbySeeked || plan.mode !== "automix");
          if (!deckReady) return;

          if (this.mixNowRequested) {
            if (this._isOnDownbeat(active, plan.beatSec || 0.44)) {
              this._executeTransition(active, standby, plan);
            }
          } else if (active.audio.currentTime >= plan.triggerSec) {
            // In automix mode, snap launch to the exact downbeat/beat within 1 beat window so transitions never start mid-beat!
            if (
              plan.mode !== "automix" ||
              this._isOnDownbeat(active, plan.beatSec || 0.44) ||
              active.audio.currentTime >= plan.triggerSec + (plan.beatSec || 0.44)
            ) {
              this._executeTransition(active, standby, plan);
            }
          }
        }
      }
    }

    _startLoop() {
      if (this._rafId) return;
      const tick = () => {
        this._rafId = requestAnimationFrame(tick);
        if (!this.ctx) return;
        this._drawMiniVisualizer();
        this._checkTransitionTick();
      };
      this._rafId = requestAnimationFrame(tick);

      // Background-tab backup timer (rAF pauses when switching tabs; 35 ms interval keeps Auto-DJ beat-locked!)
      if (!this._pollIntervalId) {
        this._pollIntervalId = setInterval(() => this._checkTransitionTick(), 35);
      }
    }
  }

  window.COMPILARR_EQ_BANDS = EQ_BANDS;
  window.COMPILARR_EQ_LABELS = EQ_LABELS;
  window.COMPILARR_EQ_PRESETS = EQ_PRESETS;
  window.sortQueueHarmonically = sortQueueHarmonically;
  window.CompilarrEngine = new CompilarrAudioEngine();
})();
