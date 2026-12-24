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
    trance: { name: "Trance Clarity", preamp: -3.0, gains: [2.5, 3.0, 1.5, 0, -0.5, 0.5, 1.5, 2.5, 3.0, 2.0] },
    club: { name: "Club Sub-Bass", preamp: -4.5, gains: [4.5, 4.0, 2.0, 0.5, -1.0, 0, 1.0, 1.5, 2.0, 1.0] },
    vinyl: { name: "Warm Vinyl", preamp: -2.5, gains: [1.5, 2.5, 2.0, 1.0, 0.5, 0, -0.5, -1.0, -1.5, -2.5] },
    vocal: { name: "Vocal Lift", preamp: -2.5, gains: [0, 0.5, 0, -1.0, 1.0, 2.5, 3.0, 2.0, 1.0, 0.5] },
    night: { name: "Late Night", preamp: -3.0, gains: [3.0, 2.0, 0, -1.5, -1.5, -0.5, 0.5, 1.5, 2.5, 2.0] },
  };

  const DEFAULT_SETTINGS = {
    mode: "gapless",        // direct | gapless | crossfade | automix
    autoDj: true,           // automatically pick next harmonic+BPM track from library when queue ends
    dspBypass: false,       // true = pure direct pass-through (bypasses EQ, Crossfeed, Limiter)
    replayGain: "lufs14",   // off | lufs14 | lufs16
    crossfadeSec: 8,        // 2..16s (for crossfade mode)
    automixBeats: 32,       // 16 | 32 | 64 beats (for DJ automix)
    automixStyle: "smart",  // smart | bass_swap | echo_out | filter_blend | drop_swap | wash
    setArc: "auto",         // auto | warmup | peak_time | wave | afterhours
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

  /**
   * Club-DJ Incoming Fader Curve:
   * Brings Track B's Mids & Highs up smoothly and clearly BEFORE the Bass-Swap
   * (while Track B's bass is killed), holds strong presence up to the swap bar,
   * and steps to full 1.0 right on the Bass-Drop so there is ZERO energy dip!
   */
  function makeDjMidsInCurve(riseEndFrac, preSwapGain = 0.94, swapFrac = 0.5, steps = 128) {
    const curve = new Float32Array(steps);
    const rEnd = Math.max(0.08, Math.min(swapFrac, riseEndFrac));
    const sEnd = Math.min(1.0, swapFrac + 0.03);
    for (let i = 0; i < steps; i++) {
      const x = i / (steps - 1);
      if (x <= rEnd) {
        const p = x / rEnd;
        curve[i] = Math.max(0.0001, Math.sin(p * Math.PI * 0.5) * preSwapGain);
      } else if (x < swapFrac) {
        curve[i] = preSwapGain;
      } else if (x < sEnd) {
        const p = (x - swapFrac) / Math.max(0.001, sEnd - swapFrac);
        curve[i] = preSwapGain + (1.0 - preSwapGain) * p;
      } else {
        curve[i] = 1.0;
      }
    }
    return curve;
  }

  /**
   * Club-DJ Outgoing Fader Curve:
   * Holds Track A at full 1.0 energy right up to the last beat before the Bass-Swap,
   * then smoothly fades out Track A's remaining Mids & Highs AFTER Track B's bass drops in!
   */
  function makeDjHoldFadeOutCurve(holdFrac, fadeEndFrac = 1.0, steps = 128) {
    const curve = new Float32Array(steps);
    const hFrac = Math.max(0.05, Math.min(0.92, holdFrac));
    const fEnd = Math.max(hFrac + 0.05, Math.min(1.0, fadeEndFrac));
    for (let i = 0; i < steps; i++) {
      const x = i / (steps - 1);
      if (x <= hFrac) {
        curve[i] = 1.0;
      } else if (x >= fEnd) {
        curve[i] = 0.0001;
      } else {
        const p = (x - hFrac) / (fEnd - hFrac);
        curve[i] = Math.max(0.0001, Math.cos(p * Math.PI * 0.5));
      }
    }
    return curve;
  }

  /**
   * Transparent True-Peak Soft-Clipper curve:
   * - 100% linear (bit-transparent y = x) up to -1.4 dBFS (0.85)
   * - Smooth hyperbolic tangent knee above 0.85 with an asymptotic ceiling at -0.3 dBFS (0.965)
   * Guarantees zero digital clipping or Windows WASAPI mixer distortion on fast kick transients.
   */
  function makeSoftClipCurve(samples = 8192) {
    const curve = new Float32Array(samples);
    const knee = 0.85;
    const ceiling = 0.965;
    const head = ceiling - knee;
    for (let i = 0; i < samples; i++) {
      const x = (i * 2) / (samples - 1) - 1;
      const ax = Math.abs(x);
      if (ax <= knee) {
        curve[i] = x;
      } else {
        const excess = (ax - knee) / head;
        const shaped = knee + head * Math.tanh(excess);
        curve[i] = x >= 0 ? shaped : -shaped;
      }
    }
    return curve;
  }

  const FADE_IN_CURVE = makeEqualPowerCurve(true, 64);
  const FADE_OUT_CURVE = makeEqualPowerCurve(false, 64);
  const SOFT_CLIP_CURVE = makeSoftClipCurve(8192);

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
      this.standbyPreRollSec = 0.0;
      this.standbyQueueIndex = -1;
      this.standbyMeta = null;
      this.isTransitioning = false;
      this.isPreSyncing = false;
      this.mixNowRequested = false;
      this.transitionStage = "";
      this.transitionNextLabel = "";
      this.transitionNextReason = "";
      this.lastAutomixStyle = "";
      this._activeTransitionInfo = null;
      this._wasVisuallyTransitioning = false;
      this.transitionEndTimer = null;
      this.pitchRecoveryTimer = null;
      this._pllTimer = null;
      this._pllTrim = 0.0;
      this._extraTimers = [];
      this._syncSessionId = 0;
      this.muted = false;

      // Callbacks wired by app.js
      this.onActiveDeckChanged = null;   // (newQueueIdx, standbyMeta) => void
      this.onRequestNextMeta = null;     // () => Promise<{ queueIndex, track, analysis } | null>
      this.onTransitionStatus = null;    // (statusText) => void
      this.onTransitionFrame = null;     // (visualState | null) => void
      this.onPlaybackState = null;       // () => void
      this.onRecordingState = null;      // (recState) => void

      // Live Mix Studio Recorder (taps post-limiter, pre-volume so listening volume never affects mix level!)
      this.recordDest = null;
      this._mediaRecorder = null;
      this._recChunks = [];
      this._recTracks = [];
      this._recStartPerf = 0;
      this._recBytes = 0;
      this._recMimeType = "";
      this._recTimerId = null;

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

      // Master summing bus (-1.2 dB built-in headroom prevents summing clip during transitions/FX)
      this.masterBus = this.ctx.createGain();
      this.masterBus.gain.value = dbToLinear(-1.2);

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
      this.echoOut.gain.value = 0.58;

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
      this.reverbOut.gain.value = 0.56;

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

      // Transparent Safety Limiter (catches sustained transition/EQ peaks cleanly without pumping)
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -2.0;
      this.limiter.knee.value = 4.0;
      this.limiter.ratio.value = 20.0;
      this.limiter.attack.value = 0.0005;
      this.limiter.release.value = 0.07;

      // Zero-latency 4x-oversampled True-Peak Soft-Clipper (-0.3 dBFS hard ceiling, 100% linear below -1.4 dBFS)
      this.safetyClipper = this.ctx.createWaveShaper();
      this.safetyClipper.curve = SOFT_CLIP_CURVE;
      this.safetyClipper.oversample = "4x";

      this.dspOutGain = this.ctx.createGain();
      this.cfDryGain.connect(this.limiter);
      this.cfWetGain.connect(this.limiter);
      this.limiter.connect(this.dspOutGain);

      // Master Volume & Live Spectrum Analyser (both paths protected by the transparent True-Peak stage)
      this.masterVol = this.ctx.createGain();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.82;

      this.masterBus.connect(this.directGain);
      this.directGain.connect(this.safetyClipper);
      this.dspOutGain.connect(this.safetyClipper);
      this.safetyClipper.connect(this.masterVol);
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

      // Pioneer DJM Sound Color FX High-Pass & Low-Pass Filter Sweeps (warm musical Q, no harsh resonance!)
      const hpf = this.ctx.createBiquadFilter();
      hpf.type = "highpass";
      hpf.frequency.value = 20;
      hpf.Q.value = 0.85;

      const lpf = this.ctx.createBiquadFilter();
      lpf.type = "lowpass";
      lpf.frequency.value = 22000;
      lpf.Q.value = 0.80;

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
      try {
        deck.audio.defaultPlaybackRate = 1.0;
        deck.audio.playbackRate = 1.0;
        deck.audio.preservesPitch = true;
      } catch (_) {}
    }

    applyDeckReplayGain(deck, meta) {
      if (!deck || !this.ctx) return;
      const now = this.ctx.currentTime;
      deck.rgGain.gain.cancelScheduledValues(now);

      const isDirect = this.settings.mode === "direct" || this.settings.dspBypass;
      if (isDirect || this.settings.replayGain === "off") {
        deck.rgGain.gain.setTargetAtTime(1.0, now, 0.03);
        return;
      }

      // If a track hasn't finished LUFS analysis yet, apply gentle safe headroom until exact RG arrives
      let db;
      if (!meta || typeof meta.replaygain_db !== "number") {
        db = this.settings.replayGain === "lufs16" ? -3.5 : -2.0;
      } else {
        db = meta.replaygain_db;
        if (this.settings.replayGain === "lufs16") {
          db -= 2.0; // -16 LUFS audiophile headroom target
        }
        // EBU R128 True-Peak safety ceiling (-1.0 dBTP) so ReplayGain + filters never clip
        if (typeof meta.true_peak_db === "number" && meta.true_peak_db + db > -1.0) {
          db = -1.0 - meta.true_peak_db;
        }
      }
      db = Math.max(-14.0, Math.min(6.0, db));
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

      // Keep pure unity on single-deck Direct Bypass; give -1.2 dB headroom for DSP/Crossfade/Automix summing
      const masterTrimDb = bypass && this.settings.mode === "direct" ? 0.0 : -1.2;
      this.masterBus.gain.setTargetAtTime(dbToLinear(masterTrimDb), now, 0.03);

      // Automatic EQ boost headroom guard: if user boosts EQ bands without pulling preamp down enough,
      // trim preamp internally so the 10-band EQ never drives the limiter into audible distortion.
      const maxEqBoost = Math.max(0, ...(this.settings.eqGains || []).map((g) => Number(g) || 0));
      const userPreamp = Number(this.settings.preampDb) || 0;
      const effectivePreamp = Math.min(userPreamp, -(maxEqBoost * 0.65));
      this.dspPreamp.gain.setTargetAtTime(dbToLinear(effectivePreamp), now, 0.02);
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
      this._syncSessionId++;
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
      this.isPreSyncing = false;
      this.mixNowRequested = false;
      this.transitionStage = "";
      this.transitionNextLabel = "";
      this.transitionNextReason = "";
      this.standbyReady = false;
      this.standbySeeked = false;
      this.standbyStartSec = 0.0;
      this.standbyPreRollSec = 0.0;
      this.standbyQueueIndex = -1;
      this.standbyMeta = null;
      this._activeTransitionInfo = null;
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
      if (this.onTransitionFrame) this.onTransitionFrame(null);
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

    invalidateStandbyPreload() {
      // Never disturb an active transition or silent pre-roll lock!
      if (this.isTransitioning || this.isPreSyncing) return false;
      this.standbyReady = false;
      this.standbySeeked = false;
      this.standbyStartSec = 0.0;
      this.standbyPreRollSec = 0.0;
      this.standbyQueueIndex = -1;
      this.standbyMeta = null;
      this.transitionNextLabel = "";
      this.transitionNextReason = "";
      this._preloadRequestedForIdx = -1;
      if (this.ctx) {
        const standby = this.getStandbyDeck();
        if (standby) {
          standby.audio.pause();
          standby.audio.removeAttribute("src");
          this._resetDeckStrip(standby, 0.0);
        }
      }
      if (this.onTransitionStatus) this.onTransitionStatus("");
      return true;
    }

    togglePlayPause() {
      this.ensureContext();
      const active = this.getActiveDeck();
      if (active.audio.paused) {
        active.audio.play().catch(() => {});
        if (this.isTransitioning || this.isPreSyncing) {
          this.getStandbyDeck().audio.play().catch(() => {});
        }
      } else {
        active.audio.pause();
        if (this.isTransitioning || this.isPreSyncing) {
          this.getStandbyDeck().audio.pause();
        }
      }
      if (this.onPlaybackState) this.onPlaybackState();
    }

    seekActive(targetSec) {
      if (!this.ctx) return;
      const active = this.getActiveDeck();
      if (this.isTransitioning || this.isPreSyncing) this.cancelActiveTransition();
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

    _buildCleanBeatgrid(meta) {
      const m = meta || {};
      const rawBpm = m.bpm && Number.isFinite(Number(m.bpm)) && Number(m.bpm) >= 65 && Number(m.bpm) <= 200 ? Number(m.bpm) : null;
      const dbs = Array.isArray(m.downbeats) ? m.downbeats.filter((x) => typeof x === "number" && Number.isFinite(x)) : [];

      let exactBpm = rawBpm;
      let beatsPerDb = 4;
      const validDbs = [];

      if (dbs.length >= 6) {
        // Sample core musical body (skip first 2 & last 2 bars where ambient intros/outros can jitter)
        const startIdx = dbs.length > 14 ? 2 : 0;
        const endIdx = dbs.length > 14 ? dbs.length - 3 : dbs.length - 2;
        const rawBars = [];
        for (let i = startIdx; i <= endIdx; i++) {
          const d = dbs[i + 1] - dbs[i];
          if (d >= 0.75 && d <= 4.5) rawBars.push(d);
        }
        if (rawBars.length >= 4) {
          const sorted = [...rawBars].sort((a, b) => a - b);
          const medBar = sorted[Math.floor(sorted.length / 2)];
          // Tight cluster within ±3.5% of median bar length for sub-0.005 BPM accuracy
          const tight = sorted.filter((x) => Math.abs(x - medBar) / medBar <= 0.035);
          const avgBar = tight.length >= 3 ? tight.reduce((s, v) => s + v, 0) / tight.length : medBar;

          // Cross-check derived BPM against meta.bpm so non-4/4 or half/double downbeats NEVER corrupt BPM!
          if (rawBpm) {
            let bestBeats = 4;
            let bestErr = 1e9;
            for (const candBeats of [4, 2, 8, 3, 6]) {
              const candBpm = (candBeats * 60.0) / avgBar;
              for (const mult of [1.0, 2.0, 0.5]) {
                const ref = rawBpm * mult;
                if (ref < 75 || ref > 190) continue;
                const relErr = Math.abs(candBpm - ref) / ref;
                const score = relErr + (candBeats === 4 ? 0 : 0.004);
                if (score < bestErr) {
                  bestErr = score;
                  bestBeats = candBeats;
                }
              }
            }
            const derivedBpm = (bestBeats * 60.0) / avgBar;
            if (bestErr <= 0.045 && derivedBpm >= 75 && derivedBpm <= 190) {
              exactBpm = derivedBpm;
              beatsPerDb = bestBeats;
            }
          } else {
            const derived4 = 240.0 / avgBar;
            if (derived4 >= 80 && derived4 <= 185) {
              exactBpm = derived4;
              beatsPerDb = 4;
            }
          }

          // Keep only downbeats belonging to clean bars (within ±6% of expected bar duration)
          const expBar = (beatsPerDb * 60.0) / (exactBpm || 134);
          for (let i = 0; i < dbs.length; i++) {
            const prevOk = i > 0 && Math.abs((dbs[i] - dbs[i - 1]) - expBar) / expBar <= 0.06;
            const nextOk = i < dbs.length - 1 && Math.abs((dbs[i + 1] - dbs[i]) - expBar) / expBar <= 0.06;
            if (prevOk || nextOk) validDbs.push(dbs[i]);
          }
        }
      }

      if (exactBpm) {
        while (exactBpm < 85 && exactBpm > 40) exactBpm *= 2.0;
        while (exactBpm > 185) exactBpm /= 2.0;
      }

      const beatSec = exactBpm ? 60.0 / exactBpm : null;
      const offsetSec = typeof m.beat_offset_sec === "number" && Number.isFinite(m.beat_offset_sec) ? m.beat_offset_sec : 0.0;
      return {
        bpm: exactBpm,
        beatSec,
        beatsPerDb,
        barSec: beatSec ? beatSec * beatsPerDb : null,
        downbeats: validDbs.length >= 4 ? validDbs : [],
        offsetSec,
        hasDownbeats: validDbs.length >= 4,
      };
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

    _getBeatPhaseFromGrid(curSec, grid) {
      if (!grid || !grid.beatSec) {
        return { beatPhase: 0, barPhase: 0, hasDownbeats: false };
      }
      const beatSec = grid.beatSec;
      const barSec = grid.barSec || beatSec * 4.0;
      const dbs = grid.downbeats;

      if (dbs && dbs.length >= 4) {
        // Nearest clean Bar-1 downbeat anchor + exact constant beatSec (zero bar-stretch jitter!)
        let lo = 0;
        let hi = dbs.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (dbs[mid] < curSec) lo = mid + 1;
          else hi = mid;
        }
        let anchor = dbs[lo];
        if (lo > 0 && Math.abs(curSec - dbs[lo - 1]) < Math.abs(curSec - anchor)) {
          anchor = dbs[lo - 1];
        }
        const delta = curSec - anchor;
        const beatPhase = (((delta / beatSec) % 1.0) + 1.0) % 1.0;
        const barPhase = (((delta / barSec) % 1.0) + 1.0) % 1.0;
        return { beatPhase, barPhase, hasDownbeats: true };
      }

      const delta = curSec - grid.offsetSec;
      const beatPhase = (((delta / beatSec) % 1.0) + 1.0) % 1.0;
      return { beatPhase, barPhase: beatPhase, hasDownbeats: false };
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
      const gridA = this._buildCleanBeatgrid(metaA);
      const bpmA = gridA.bpm || 134;
      const beatSec = 60.0 / bpmA;
      const desiredBeats = Number(this.settings.automixBeats) || 32;
      const desiredBars = Math.max(4, Math.round(desiredBeats / 4));
      let transSec = Math.min(dur * 0.35, Math.max(6, desiredBeats * beatSec));

      let triggerSec = dur - transSec - 1.5;
      if (this.settings.smartCues && typeof metaA.mix_out_sec === "number" && metaA.mix_out_sec > 15 && metaA.mix_out_sec < dur - 5) {
        triggerSec = metaA.mix_out_sec;
        transSec = Math.min(transSec, Math.max(6, dur - triggerSec - 0.5));
      }

      // Prefer exact clean AI Bar-1 Downbeats array (0 ms drift even at 9:45!)
      const dbs = gridA.downbeats;
      const snappedDb = dbs.length >= 4 ? this._snapToDownbeats(triggerSec, dbs, beatSec * 4.5) : null;
      if (snappedDb !== null) {
        triggerSec = Math.max(8, Math.min(dur - 5, snappedDb));
        const exactPhrase = desiredBars * (beatSec * 4.0);
        if (exactPhrase >= 5 && triggerSec + exactPhrase < dur - 0.4) {
          transSec = exactPhrase;
        }
      } else if (typeof metaA.beat_offset_sec === "number") {
        const k = Math.round((triggerSec - metaA.beat_offset_sec) / beatSec);
        triggerSec = Math.max(10, Math.min(dur - 4, metaA.beat_offset_sec + k * beatSec));
      }

      return { triggerSec, transitionSec: transSec, mode: "automix", bpmA, beatSec, gridA };
    }

    _computeSnappedStartB(metaB) {
      if (!metaB || metaB.is_mixed_album || !this.settings.smartCues) return 0.0;
      const gridB = this._buildCleanBeatgrid(metaB);
      let startB = typeof metaB.mix_in_sec === "number" && metaB.mix_in_sec > 0.15 ? metaB.mix_in_sec : 0.0;
      if (gridB.downbeats.length >= 4) {
        const snapped = this._snapToDownbeats(startB, gridB.downbeats, 2.2);
        if (snapped !== null) return Math.max(0.0, snapped);
      }
      if (gridB.beatSec && typeof metaB.beat_offset_sec === "number") {
        const bp = gridB.beatSec;
        const k = Math.max(0, Math.round((startB - metaB.beat_offset_sec) / bp));
        startB = Math.max(0.0, metaB.beat_offset_sec + k * bp);
      }
      return startB;
    }

    async _maybePreloadNext(active, plan, forceNow = false) {
      if (this.isTransitioning || this.isPreSyncing || !this.onRequestNextMeta) return;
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
        const gridB = this._buildCleanBeatgrid(this.standbyMeta);
        const barSecB = (gridB.beatSec || 0.44) * 4.0;
        // Park Deck B 2 bars (~3.5s) BEFORE startB when possible so Silent Pre-Roll lands right on Mix-In Beat 1!
        const preRollB = plan.mode === "automix" && startB >= barSecB * 2.0 ? Math.max(0.0, startB - barSecB * 2.0) : startB;

        this.standbyStartSec = startB;
        this.standbyPreRollSec = preRollB;
        this.standbySeeked = preRollB <= 0.015;

        const onMetaLoaded = () => {
          standby.audio.removeEventListener("loadedmetadata", onMetaLoaded);
          if (preRollB > 0.015 && standby.audio.duration && preRollB < standby.audio.duration - 8) {
            const onSeekDone = () => {
              standby.audio.removeEventListener("seeked", onSeekDone);
              this.standbySeeked = true;
            };
            standby.audio.addEventListener("seeked", onSeekDone, { once: true });
            try {
              standby.audio.currentTime = preRollB;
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

        if (this.settings.mode === "automix" && !this.isTransitioning && !this.isPreSyncing) {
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
      if (this.isTransitioning || this.isPreSyncing) return false;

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

    _sampleBeatError(active, standby, gridA, gridB, alignBar, sessionId, onDone) {
      // Average 3 readings 35ms apart using circular mean so Chrome's currentTime IPC jitter cancels out!
      const samples = [];
      const takeSample = () => {
        if (sessionId !== this._syncSessionId || active.audio.paused || standby.audio.paused) return;
        const pA = this._getBeatPhaseFromGrid(active.audio.currentTime, gridA);
        const pB = this._getBeatPhaseFromGrid(standby.audio.currentTime, gridB);

        let errBeats = pA.beatPhase - pB.beatPhase;
        if (errBeats > 0.5) errBeats -= 1.0;
        if (errBeats < -0.5) errBeats += 1.0;

        let errBars4 = null;
        if (alignBar && pA.hasDownbeats && pB.hasDownbeats && gridA.beatsPerDb === 4 && gridB.beatsPerDb === 4) {
          let eb = pA.barPhase - pB.barPhase;
          if (eb > 0.5) eb -= 1.0;
          if (eb < -0.5) eb += 1.0;
          errBars4 = eb * 4.0;
        }
        samples.push({ errBeats, errBars4 });

        if (samples.length < 3) {
          this._extraTimers.push(setTimeout(takeSample, 35));
          return;
        }

        // Circular mean on beat error (handles ±0.5 boundary cleanly)
        let sinSum = 0;
        let cosSum = 0;
        for (const s of samples) {
          const ang = s.errBeats * Math.PI * 2.0;
          sinSum += Math.sin(ang);
          cosSum += Math.cos(ang);
        }
        let avgBeatErr = Math.atan2(sinSum, cosSum) / (Math.PI * 2.0);

        // If Bar-1 alignment is within ±0.75 beats, lock full 4/4 Bar-1 onto Bar-1; else lock kick-to-kick!
        if (alignBar && samples.every((s) => s.errBars4 !== null)) {
          const avgBarErr = samples.reduce((a, s) => a + s.errBars4, 0) / samples.length;
          if (Math.abs(avgBarErr) <= 0.75) {
            avgBeatErr = avgBarErr;
          }
        }
        onDone(avgBeatErr);
      };
      takeSample();
    }

    _startGentleDriftGuard(active, standby, gridA, gridB, matchedRate) {
      if (this._pllTimer) {
        clearInterval(this._pllTimer);
        this._pllTimer = null;
      }
      if (!gridA.beatSec || !gridB.beatSec) return;
      const sessionId = this._syncSessionId;
      let driftTrim = 0.0;

      // Ultra-gentle drift guard: checks ONLY every 1.6s (averaged) so Chrome's WSOLA NEVER stutters!
      this._pllTimer = setInterval(() => {
        if (!this.isTransitioning || sessionId !== this._syncSessionId) return;
        if (active.audio.paused || standby.audio.paused) return;

        this._sampleBeatError(active, standby, gridA, gridB, false, sessionId, (errBeats) => {
          if (!this.isTransitioning || sessionId !== this._syncSessionId) return;
          const rateA = active.audio.playbackRate || 1.0;
          const wallBeatSec = gridA.beatSec / rateA;
          const errSec = errBeats * wallBeatSec;

          // Deadband ±20ms: leave playbackRate 100% untouched for pure audiophile smoothness!
          if (Math.abs(errSec) <= 0.020) {
            const steadyRate = Math.max(0.88, Math.min(1.14, matchedRate * (1.0 + driftTrim)));
            if (Math.abs(standby.audio.playbackRate - steadyRate) > 0.0015) {
              try {
                standby.audio.playbackRate = steadyRate;
              } catch (_) {}
            }
            return;
          }

          // Whisper-tiny correction (±0.75% max) — completely inaudible, keeps kicks locked across 64 beats!
          driftTrim = Math.max(-0.008, Math.min(0.008, driftTrim + errSec * 0.015));
          const nudge = Math.max(-0.0075, Math.min(0.0075, errSec * 0.14));
          const targetRate = Math.max(0.88, Math.min(1.14, matchedRate * (1.0 + driftTrim + nudge)));
          this._pllTrim = driftTrim;
          try {
            standby.audio.playbackRate = targetRate;
          } catch (_) {}
        });
      }, 1600);
    }

    _pickAutomixStyle(active, standby, bpmA, bpmB, matchedRate) {
      const requested = this.settings.automixStyle || "smart";
      if (requested !== "smart") {
        this.lastAutomixStyle = requested;
        return requested;
      }

      // Smart Auto DJ: prioritize true Club EQ Bass-Swap (Mids/Highs in first, bass drop on Bar 1!)
      const bpmGap = bpmB ? Math.abs(bpmA - bpmB) : 0;
      const rateDiff = Math.abs(matchedRate - 1.0);

      let pool;
      if (bpmGap > 7.5 || rateDiff > 0.065) {
        pool = ["echo_out", "wash"];
      } else if (bpmGap <= 3.5) {
        // Heavily favor Club Bass-Swap (~60%) with occasional Echo Out / Filter Blend / Wash variety
        pool = ["bass_swap", "bass_swap", "bass_swap", "filter_blend", "echo_out", "wash"];
      } else {
        pool = ["bass_swap", "bass_swap", "filter_blend", "echo_out", "wash"];
      }

      // Allow back-to-back bass_swap occasionally, never repeat FX-heavy styles back-to-back
      const filtered =
        this.lastAutomixStyle && this.lastAutomixStyle !== "bass_swap"
          ? pool.filter((s) => s !== this.lastAutomixStyle)
          : pool;
      const choices = filtered.length ? filtered : pool;
      const chosen = choices[Math.floor(Math.random() * choices.length)];
      this.lastAutomixStyle = chosen;
      return chosen;
    }

    /**
     * Compute the exact wall-clock seconds into the transition where Track B's bass drops in
     * (right on Beat 1 after the last beat of Track A's phrase / drop / groove!).
     */
    _computeSwapSec(active, gridA, T, beatSec, barsCount) {
      const rateA = active.audio.playbackRate || 1.0;
      const posA = active.audio.currentTime || 0;
      const minSwap = Math.max(2.0, T * 0.30);
      const maxSwap = Math.min(T - 1.5, T * 0.72);
      const halfBars = Math.max(1, Math.round(barsCount / 2));
      let targetSwapSec = Math.min(maxSwap, Math.max(minSwap, halfBars * beatSec * 4.0));

      // 1) Prefer an exact TrackSense AI section boundary (end of drop/groove -> start of outro) inside the window!
      const segs = Array.isArray(active.meta && active.meta.segments) ? active.meta.segments : [];
      for (const seg of segs) {
        if (!seg || typeof seg.start !== "number") continue;
        const lbl = String(seg.label || "").toLowerCase();
        if (lbl === "outro" || lbl === "break" || lbl === "breakdown") {
          const wallDelta = (seg.start - posA) / rateA;
          if (wallDelta >= minSwap && wallDelta <= maxSwap) {
            targetSwapSec = wallDelta;
            break;
          }
        }
      }

      // 2) Snap cleanly onto Track A's nearest Bar-1 downbeat so Bass-Swap hits exact Beat 1 after Beat 4!
      if (gridA && gridA.hasDownbeats && gridA.downbeats.length >= 4) {
        const targetTrackA = posA + targetSwapSec * rateA;
        const snappedA = this._snapToDownbeats(targetTrackA, gridA.downbeats, (gridA.barSec || beatSec * 4.0) * 0.65);
        if (snappedA !== null) {
          const snappedWall = (snappedA - posA) / rateA;
          if (snappedWall >= minSwap * 0.85 && snappedWall <= maxSwap * 1.05) {
            targetSwapSec = snappedWall;
          }
        }
      }
      return Math.min(Math.max(targetSwapSec, 1.5), Math.max(1.6, T - 1.2));
    }

    _executeTransition(active, standby, plan) {
      if (this.isTransitioning || this.isPreSyncing) return;
      this.mixNowRequested = false;
      this._clearExtraTimers();

      const sessionId = this._syncSessionId;
      const metaA = active.meta || {};
      const metaB = standby.meta || {};

      // Non-automix modes (Gapless / Crossfade) launch immediately with zero pre-roll!
      if (plan.mode !== "automix") {
        this.isTransitioning = true;
        const durRem = Math.max(0.05, (active.audio.duration || 60) - active.audio.currentTime - 0.05);
        const T = plan.mode === "gapless" ? 0.03 : Math.min(durRem, Math.max(2, plan.transitionSec));
        try {
          standby.audio.defaultPlaybackRate = 1.0;
          standby.audio.playbackRate = 1.0;
          standby.audio.preservesPitch = true;
        } catch (_) {}

        const startSimple = () => {
          if (!this.isTransitioning || sessionId !== this._syncSessionId) return;
          const t0 = this.ctx.currentTime;
          if (plan.mode === "gapless") {
            active.xfadeGain.gain.cancelScheduledValues(t0);
            standby.xfadeGain.gain.cancelScheduledValues(t0);
            active.xfadeGain.gain.setValueAtTime(1.0, t0);
            active.xfadeGain.gain.linearRampToValueAtTime(0.0, t0 + 0.025);
            standby.xfadeGain.gain.setValueAtTime(0.0, t0);
            standby.xfadeGain.gain.linearRampToValueAtTime(1.0, t0 + 0.025);
            this._emitTransitionStatus("Gapless 0ms Handover");
          } else {
            active.xfadeGain.gain.cancelScheduledValues(t0);
            standby.xfadeGain.gain.cancelScheduledValues(t0);
            active.xfadeGain.gain.setValueCurveAtTime(FADE_OUT_CURVE, t0, T);
            standby.xfadeGain.gain.setValueCurveAtTime(FADE_IN_CURVE, t0, T);
            const posA0 = active.audio.currentTime || 0;
            const posB0 = standby.audio.currentTime || 0;
            this._activeTransitionInfo = {
              phase: "mixing",
              style: "crossfade",
              t0,
              durationSec: T,
              swapSec: T * 0.5,
              swapFrac: 0.5,
              bassSwap: false,
              mixStartA: posA0,
              mixEndA: posA0 + T,
              mixStartB: posB0,
              mixEndB: posB0 + T,
              rateA: active.audio.playbackRate || 1.0,
              rateB: 1.0,
            };
            this._emitTransitionStatus(`Crossfade (${Math.round(T)}s) → ${this.transitionNextLabel}`);
          }
          this.transitionEndTimer = setTimeout(() => {
            this._finishTransition(active, standby, 1.0);
          }, Math.max(40, Math.round(T * 1000)));
        };

        standby.audio.play().then(startSimple).catch(() => this.cancelActiveTransition());
        return;
      }

      // --- DJ AUTOMIX: SILENT PRE-ROLL GLIDE-LOCK (ZERO HTTP SEEK STALLS, ZERO WSOLA STUTTER!) ---
      this.isPreSyncing = true;

      // Freeze any leftover pitch recovery on Deck A so its tempo stays 100% constant during the mix!
      if (this.pitchRecoveryTimer) {
        clearInterval(this.pitchRecoveryTimer);
        this.pitchRecoveryTimer = null;
      }

      const gridA = this._buildCleanBeatgrid(metaA);
      const gridB = this._buildCleanBeatgrid(metaB);
      const rateA = active.audio.playbackRate || 1.0;
      const effectiveBpmA = (gridA.bpm || plan.bpmA || 134) * rateA;
      const bpmB = gridB.bpm;

      let matchedRate = 1.0;
      let canBeatmatch = false;
      if (this.settings.beatmatch && bpmB) {
        let ratio = effectiveBpmA / bpmB;
        if (ratio > 1.8 && ratio < 2.2) ratio /= 2.0;
        else if (ratio > 0.45 && ratio < 0.56) ratio *= 2.0;
        if (ratio >= 0.90 && ratio <= 1.10) {
          matchedRate = ratio;
          canBeatmatch = true;
        }
      }

      // Keep Deck B 100% muted during silent pre-roll warmup & glide-lock
      const nowPre = this.ctx.currentTime;
      standby.xfadeGain.gain.cancelScheduledValues(nowPre);
      standby.xfadeGain.gain.setValueAtTime(0.0001, nowPre);

      const applyRate = (r) => {
        try {
          // Use preservesPitch when shifting > 0.8% (~1 BPM) to protect Camelot Key; pure linear resample under 0.8%!
          standby.audio.preservesPitch = Math.abs(r - 1.0) > 0.008;
          standby.audio.defaultPlaybackRate = r;
          standby.audio.playbackRate = r;
        } catch (_) {}
      };
      applyRate(matchedRate);

      // Ensure Deck B is parked at its pre-roll cue if initial pre-seek didn't complete yet
      if (!this.standbySeeked && this.standbyPreRollSec > 0.05) {
        try {
          standby.audio.currentTime = this.standbyPreRollSec;
        } catch (_) {}
      }

      const pctDiff = (matchedRate - 1.0) * 100;
      const prePosA = active.audio.currentTime || 0;
      const prePosB = standby.audio.currentTime || this.standbyPreRollSec || 0;
      this._activeTransitionInfo = {
        phase: "presync",
        style: this.settings.automixStyle || "smart",
        t0: this.ctx.currentTime,
        durationSec: plan.transitionSec || 14,
        swapSec: (plan.transitionSec || 14) * 0.5,
        swapFrac: 0.5,
        bassSwap: Boolean(this.settings.bassSwap),
        mixStartA: prePosA,
        mixEndA: prePosA + (plan.transitionSec || 14) * rateA,
        mixStartB: prePosB,
        mixEndB: prePosB + (plan.transitionSec || 14) * matchedRate,
        rateA,
        rateB: matchedRate,
      };
      if (canBeatmatch && bpmB) {
        this._emitTransitionStatus(
          `🎛 Beat-Syncing Deck B (${bpmB.toFixed(1)} → ${effectiveBpmA.toFixed(1)} BPM, ${pctDiff >= 0 ? "+" : ""}${pctDiff.toFixed(1)}%)...`
        );
      } else {
        this._emitTransitionStatus(`🎛 Preparing Smooth Blend → ${this.transitionNextLabel}`);
      }

      const openAudibleMix = (lockedErrMs = null) => {
        if (sessionId !== this._syncSessionId) return;
        this.isPreSyncing = false;
        this.isTransitioning = true;

        // Re-assert exact constant matchedRate right before faders open (prevents any Chrome rate reset!)
        applyRate(matchedRate);

        const durRem = Math.max(4, (active.audio.duration || 60) - active.audio.currentTime - 0.35);
        const beatSec = 60.0 / effectiveBpmA;
        // Snap transition duration cleanly to a multiple of 4 beats (bars)
        const rawT =
          !canBeatmatch && bpmB
            ? Math.min(durRem, Math.max(7, Math.min(12, plan.transitionSec)))
            : Math.min(durRem, Math.max(6, plan.transitionSec));
        const barsCount = Math.max(2, Math.round(rawT / (beatSec * 4.0)));
        const T = Math.min(durRem, Math.max(5.0, barsCount * beatSec * 4.0));

        let style = this._pickAutomixStyle(active, standby, effectiveBpmA, bpmB, matchedRate);
        if (!canBeatmatch && bpmB && (style === "bass_swap" || style === "drop_swap")) {
          style = this.lastAutomixStyle === "echo_out" ? "wash" : "echo_out";
          this.lastAutomixStyle = style;
        }

        const errTag = lockedErrMs !== null ? `, Δ${Math.round(Math.abs(lockedErrMs))}ms` : "";
        const syncText =
          !canBeatmatch && bpmB
            ? `BPM Jump ${effectiveBpmA.toFixed(1)}→${bpmB.toFixed(1)} (Smooth Blend)`
            : Math.abs(pctDiff) >= 0.1
              ? `Beatlocked ${effectiveBpmA.toFixed(1)} BPM (${pctDiff > 0 ? "+" : ""}${pctDiff.toFixed(1)}%${errTag})`
              : `Beatlocked ${effectiveBpmA.toFixed(1)} BPM${errTag ? ` (${errTag.slice(2)})` : ""}`;
        const keyStr = metaB.camelot_key ? ` [${metaB.camelot_key}]` : "";

        const t0 = this.ctx.currentTime;
        // Snap Bass-Swap exactly onto Track A's phrase/outro Bar-1 downbeat (right after Beat 4!)
        const swapSec = this._computeSwapSec(active, gridA, T, beatSec, barsCount);
        const swapFrac = Math.min(0.75, Math.max(0.25, swapSec / T));
        const swapTime = t0 + swapSec;
        // Crisp 1/3-beat club DJ Bass-Swap (~150ms) right on Bar 1 (not a muddy 1.8s crossfade!)
        const swapDur = Math.max(0.12, Math.min(0.22, beatSec * 0.35));
        const swapStart = Math.max(t0 + 0.1, swapTime - 0.03);
        const swapEnd = Math.min(t0 + T - 0.05, swapStart + swapDur);
        const echoTime = Math.max(0.18, Math.min(1.1, beatSec * 0.75)); // 3/4-beat Pioneer DJM trance echo

        const mixStartA = active.audio.currentTime || 0;
        const mixStartB = standby.audio.currentTime || 0;
        this._activeTransitionInfo = {
          phase: "mixing",
          style,
          t0,
          durationSec: T,
          swapSec,
          swapFrac,
          bassSwap: style === "bass_swap" ? Boolean(this.settings.bassSwap) : true,
          mixStartA,
          mixEndA: mixStartA + T * rateA,
          mixStartB,
          mixEndB: mixStartB + T * matchedRate,
          rateA,
          rateB: matchedRate,
        };

        // Helper: apply crisp Club DJ Bass-Swap (B bass killed until Bar 1, then instant swap A->B!)
        const scheduleCrispBassSwap = (enabled = true) => {
          standby.lowCut.frequency.cancelScheduledValues(t0);
          standby.lowShelf.gain.cancelScheduledValues(t0);
          active.lowCut.frequency.cancelScheduledValues(t0);
          active.lowShelf.gain.cancelScheduledValues(t0);
          if (!enabled) {
            standby.lowCut.frequency.setValueAtTime(20, t0);
            standby.lowShelf.gain.setValueAtTime(0, t0);
            active.lowCut.frequency.setValueAtTime(20, t0);
            active.lowShelf.gain.setValueAtTime(0, t0);
            return;
          }
          // Track B: bass completely out while Mids & Highs come in, then punch in on Bar 1!
          standby.lowCut.frequency.setValueAtTime(260, t0);
          standby.lowCut.frequency.setValueAtTime(260, swapStart);
          standby.lowCut.frequency.exponentialRampToValueAtTime(20, swapEnd);

          standby.lowShelf.gain.setValueAtTime(-22.0, t0);
          standby.lowShelf.gain.setValueAtTime(-22.0, swapStart);
          standby.lowShelf.gain.linearRampToValueAtTime(0.0, swapEnd);

          // Track A: full bass right up to the last beat, then cleanly out on Bar 1!
          active.lowCut.frequency.setValueAtTime(20, t0);
          active.lowCut.frequency.setValueAtTime(20, swapStart);
          active.lowCut.frequency.exponentialRampToValueAtTime(260, swapEnd);

          active.lowShelf.gain.setValueAtTime(0.0, t0);
          active.lowShelf.gain.setValueAtTime(0.0, swapStart);
          active.lowShelf.gain.linearRampToValueAtTime(-24.0, swapEnd);
        };

        if (canBeatmatch && bpmB) {
          this._startGentleDriftGuard(active, standby, gridA, gridB, matchedRate);
        }

        if (style === "echo_out") {
          // === STYLE 2: CLUB MIDS/HIGHS IN + BAR-1 BASS DROP + DJM 3/4-BEAT ECHO OUT ===
          this.echoDelay.delayTime.cancelScheduledValues(t0);
          this.echoDelay.delayTime.setValueAtTime(echoTime, t0);
          this.echoFeedback.gain.cancelScheduledValues(t0);
          this.echoFeedback.gain.setValueAtTime(0.48, t0);
          this.echoFeedback.gain.linearRampToValueAtTime(0.44, t0 + T * 0.80);
          this.echoFeedback.gain.linearRampToValueAtTime(0.0, t0 + T);

          // Track B Mids & Highs rise smoothly BEFORE swap; Track A stays 100% full until swap!
          const inCurve = makeDjMidsInCurve(swapFrac * 0.80, 0.94, swapFrac, 128);
          const outEndFrac = Math.min(1.0, swapFrac + Math.min(0.42, (beatSec * 4.5) / T));
          const outCurve = makeDjHoldFadeOutCurve(swapFrac, outEndFrac, 128);

          standby.xfadeGain.gain.cancelScheduledValues(t0);
          standby.xfadeGain.gain.setValueCurveAtTime(inCurve, t0, T);
          active.xfadeGain.gain.cancelScheduledValues(t0);
          active.xfadeGain.gain.setValueCurveAtTime(outCurve, t0, T);

          scheduleCrispBassSwap(true);

          // Catch Track A's last 2 beats into the 3/4-beat DJM echo tail right into the Bass-Drop!
          const echoInStart = Math.max(t0 + 0.05, swapTime - beatSec * 2.5);
          active.echoSend.gain.cancelScheduledValues(t0);
          active.echoSend.gain.setValueAtTime(0.0, t0);
          active.echoSend.gain.setValueAtTime(0.0, echoInStart);
          active.echoSend.gain.linearRampToValueAtTime(0.62, swapTime);
          active.echoSend.gain.linearRampToValueAtTime(0.0, Math.min(t0 + T, swapTime + beatSec * 2.0));

          // Keep Track A's tone full until the Bass-Drop, then gentle HPF on the tail
          active.hpf.frequency.cancelScheduledValues(t0);
          active.hpf.frequency.setValueAtTime(20, t0);
          active.hpf.frequency.setValueAtTime(20, swapStart);
          active.hpf.frequency.exponentialRampToValueAtTime(950, t0 + T * 0.92);

          this._emitTransitionStatus(`🌊 Echo Out + Bass-Drop (3/4b DJM • ${syncText}) → ${this.transitionNextLabel}${keyStr}`);
        } else if (style === "filter_blend") {
          // === STYLE 3: CLUB MIDS/HIGHS FILTER OPENING + BAR-1 BASS-SWAP + POST-SWAP HPF OUT ===
          const inCurve = makeDjMidsInCurve(swapFrac * 0.78, 0.95, swapFrac, 128);
          const outCurve = makeDjHoldFadeOutCurve(swapFrac, 1.0, 128);

          standby.xfadeGain.gain.cancelScheduledValues(t0);
          standby.xfadeGain.gain.setValueCurveAtTime(inCurve, t0, T);
          active.xfadeGain.gain.cancelScheduledValues(t0);
          active.xfadeGain.gain.setValueCurveAtTime(outCurve, t0, T);

          // Musical warm opening from 2.4 kHz -> 22 kHz (mids stay crystal clear, highs bloom smoothly!)
          standby.lpf.frequency.cancelScheduledValues(t0);
          standby.lpf.frequency.setValueAtTime(2400, t0);
          standby.lpf.frequency.exponentialRampToValueAtTime(22000, swapTime);

          scheduleCrispBassSwap(true);

          // Gentle mid carve on Track A only right around overlap so neither track feels dipped
          active.midPeak.gain.cancelScheduledValues(t0);
          active.midPeak.gain.setValueAtTime(0.0, t0);
          active.midPeak.gain.linearRampToValueAtTime(-1.5, swapTime);
          active.midPeak.gain.linearRampToValueAtTime(-3.0, t0 + T);

          // HPF on Track A ONLY starts AFTER the Bass-Drop so Track A never sounds thin beforehand!
          active.hpf.frequency.cancelScheduledValues(t0);
          active.hpf.frequency.setValueAtTime(20, t0);
          active.hpf.frequency.setValueAtTime(20, swapStart);
          active.hpf.frequency.exponentialRampToValueAtTime(1350, t0 + T);

          this._emitTransitionStatus(`🎚 Filter Blend + Bass-Drop (${syncText}) → ${this.transitionNextLabel}${keyStr}`);
        } else if (style === "drop_swap") {
          // === STYLE 4: PHRASE DROP-SWAP (MIDS/HIGHS BUILD + INSTANT BAR-1 BASS DROP + ECHO TAIL) ===
          const cutDur = Math.max(0.25, beatSec * 0.75);
          this.echoDelay.delayTime.cancelScheduledValues(t0);
          this.echoDelay.delayTime.setValueAtTime(echoTime, t0);
          this.echoFeedback.gain.cancelScheduledValues(t0);
          this.echoFeedback.gain.setValueAtTime(0.46, t0);
          this.echoFeedback.gain.linearRampToValueAtTime(0.40, Math.min(t0 + T, swapTime + beatSec * 2));
          this.echoFeedback.gain.linearRampToValueAtTime(0.0, t0 + T);

          const inCurve = makeDjMidsInCurve(swapFrac * 0.85, 0.86, swapFrac, 128);
          const outEndFrac = Math.min(1.0, swapFrac + Math.max(0.06, cutDur / T));
          const outCurve = makeDjHoldFadeOutCurve(swapFrac, outEndFrac, 128);

          standby.xfadeGain.gain.cancelScheduledValues(t0);
          standby.xfadeGain.gain.setValueCurveAtTime(inCurve, t0, T);
          active.xfadeGain.gain.cancelScheduledValues(t0);
          active.xfadeGain.gain.setValueCurveAtTime(outCurve, t0, T);

          scheduleCrispBassSwap(true);

          active.echoSend.gain.cancelScheduledValues(t0);
          active.echoSend.gain.setValueAtTime(0.0, t0);
          active.echoSend.gain.setValueAtTime(0.0, Math.max(t0 + 0.05, swapTime - beatSec * 2.0));
          active.echoSend.gain.linearRampToValueAtTime(0.70, Math.max(t0 + 0.15, swapTime));
          active.echoSend.gain.linearRampToValueAtTime(0.0, Math.min(t0 + T, swapTime + beatSec * 1.2));

          this._emitTransitionStatus(`⚡ Drop-Swap (${syncText} • Drop in ${Math.round(swapSec)}s) → ${this.transitionNextLabel}${keyStr}`);
        } else if (style === "wash") {
          // === STYLE 5: ATMOSPHERIC REVERB TAIL + MIDS/HIGHS IN + BAR-1 BASS-DROP ===
          const inCurve = makeDjMidsInCurve(swapFrac * 0.82, 0.94, swapFrac, 128);
          const outCurve = makeDjHoldFadeOutCurve(swapFrac, 0.96, 128);

          standby.xfadeGain.gain.cancelScheduledValues(t0);
          standby.xfadeGain.gain.setValueCurveAtTime(inCurve, t0, T);
          active.xfadeGain.gain.cancelScheduledValues(t0);
          active.xfadeGain.gain.setValueCurveAtTime(outCurve, t0, T);

          scheduleCrispBassSwap(true);

          // Build stereo Hall Reverb on Track A over the final 4 beats into the Bass-Drop
          const revStart = Math.max(t0 + 0.05, swapTime - beatSec * 4.0);
          active.reverbSend.gain.cancelScheduledValues(t0);
          active.reverbSend.gain.setValueAtTime(0.0, t0);
          active.reverbSend.gain.setValueAtTime(0.0, revStart);
          active.reverbSend.gain.linearRampToValueAtTime(0.55, swapTime);
          active.reverbSend.gain.linearRampToValueAtTime(0.0, t0 + T * 0.96);

          active.hpf.frequency.cancelScheduledValues(t0);
          active.hpf.frequency.setValueAtTime(20, t0);
          active.hpf.frequency.setValueAtTime(20, swapStart);
          active.hpf.frequency.exponentialRampToValueAtTime(1250, t0 + T * 0.95);

          this._emitTransitionStatus(`✨ Reverb Wash + Bass-Drop (${syncText}) → ${this.transitionNextLabel}${keyStr}`);
        } else {
          // === STYLE 1: TRUE CLUB-DJ BASS-SWAP (MIDS & HIGHS IN FIRST -> BAR-1 BASS DROP -> OUTRO FADE) ===
          const inCurve = makeDjMidsInCurve(swapFrac * 0.78, 0.95, swapFrac, 128);
          const outCurve = makeDjHoldFadeOutCurve(swapFrac, 1.0, 128);

          standby.xfadeGain.gain.cancelScheduledValues(t0);
          standby.xfadeGain.gain.setValueCurveAtTime(inCurve, t0, T);

          // Keep Track B's Mids & Highs bright & clear right away (only tiny -1dB softening on bar 1)
          standby.highShelf.gain.cancelScheduledValues(t0);
          standby.highShelf.gain.setValueAtTime(-1.0, t0);
          standby.highShelf.gain.linearRampToValueAtTime(0.0, t0 + Math.max(0.5, swapSec * 0.35));

          // Track A stays at FULL 100% power right up to the swap bar (only subtle -1.5dB mid room)
          active.midPeak.gain.cancelScheduledValues(t0);
          active.midPeak.gain.setValueAtTime(0.0, t0);
          active.midPeak.gain.linearRampToValueAtTime(-1.5, swapTime);
          active.midPeak.gain.linearRampToValueAtTime(-2.5, t0 + T);

          active.xfadeGain.gain.cancelScheduledValues(t0);
          active.xfadeGain.gain.setValueCurveAtTime(outCurve, t0, T);

          scheduleCrispBassSwap(Boolean(this.settings.bassSwap));

          // Post-swap gentle musical HPF on Track A's fading mids/highs (never before swap!)
          if (this.settings.hpfSweep) {
            active.hpf.frequency.cancelScheduledValues(t0);
            active.hpf.frequency.setValueAtTime(20, t0);
            active.hpf.frequency.setValueAtTime(20, swapStart);
            active.hpf.frequency.exponentialRampToValueAtTime(950, t0 + T);
          }

          this._emitTransitionStatus(`🎛 Club Bass-Swap (${syncText} • Bass Drop in ${Math.round(swapSec)}s) → ${this.transitionNextLabel}${keyStr}`);
          if (this.settings.bassSwap) {
            this._extraTimers.push(
              setTimeout(() => {
                if (!this.isTransitioning || sessionId !== this._syncSessionId) return;
                this._emitTransitionStatus(`🔥 BASS DROP! (${syncText}) → ${this.transitionNextLabel}${keyStr}`);
              }, Math.max(100, Math.round(swapSec * 1000)))
            );
          }
        }

        // Log incoming track into live .cue sheet right on the Bar-1 Bass-Drop!
        if (this.isRecording()) {
          const incomingMeta = { ...(this.standbyMeta || {}), label: this.transitionNextLabel || "" };
          this._extraTimers.push(
            setTimeout(() => {
              if (!this.isTransitioning || sessionId !== this._syncSessionId) return;
              this.logRecordedTrack(incomingMeta);
            }, Math.max(80, Math.round(swapSec * 1000)))
          );
        }

        // Complete handover smoothly 120ms after curves settle (zero end-click!)
        this.transitionEndTimer = setTimeout(() => {
          const finalRate = matchedRate * (1.0 + (this._pllTrim || 0.0));
          this._finishTransition(active, standby, finalRate);
        }, Math.max(60, Math.round((T + 0.12) * 1000)));
      };

      // Launch Deck B MUTED, let Chrome's FLAC decoder + WSOLA warm up cleanly, then silently glide into 0ms lock!
      standby.audio
        .play()
        .then(() => {
          if (sessionId !== this._syncSessionId) return;
          // Re-apply matchedRate right after play() resolves (fixes Chrome resetting playbackRate on start!)
          applyRate(matchedRate);

          if (!canBeatmatch || !bpmB || !gridA.beatSec || !gridB.beatSec) {
            // Non-beatmatched smooth blend: wait 220ms for Chrome audio pipeline warmup, then fade in cleanly
            this._extraTimers.push(setTimeout(() => openAudibleMix(null), 220));
            return;
          }

          // Pass 1 (after 420ms warmup): measure averaged beat phase error & glide silently to 0.0ms!
          this._extraTimers.push(
            setTimeout(() => {
              if (sessionId !== this._syncSessionId) return;
              this._sampleBeatError(active, standby, gridA, gridB, true, sessionId, (errBeats) => {
                if (sessionId !== this._syncSessionId) return;
                const wallBeatSec = gridA.beatSec / rateA;
                const errSec = errBeats * wallBeatSec;

                if (Math.abs(errSec) <= 0.015) {
                  // Already locked within ±15 ms! Open immediately on steady matchedRate!
                  openAudibleMix(errSec * 1000);
                  return;
                }

                // Silent tempo-glide closes the exact phase offset with ZERO HTTP FLAC seek!
                const glideSec = Math.max(0.50, Math.min(1.10, Math.abs(errSec) * 3.8 + 0.35));
                const catchupMult = Math.max(0.76, Math.min(1.28, 1.0 + errSec / glideSec));
                try {
                  standby.audio.playbackRate = Math.max(0.72, Math.min(1.38, matchedRate * catchupMult));
                } catch (_) {}

                this._extraTimers.push(
                  setTimeout(() => {
                    if (sessionId !== this._syncSessionId) return;
                    // Return to exact constant matchedRate & let WSOLA settle 180ms before verification!
                    applyRate(matchedRate);

                    this._extraTimers.push(
                      setTimeout(() => {
                        if (sessionId !== this._syncSessionId) return;
                        // Pass 2 verification: micro-polish if residual error > 18ms, else open faders!
                        this._sampleBeatError(active, standby, gridA, gridB, false, sessionId, (err2) => {
                          if (sessionId !== this._syncSessionId) return;
                          const err2Sec = err2 * wallBeatSec;
                          if (Math.abs(err2Sec) <= 0.018) {
                            openAudibleMix(err2Sec * 1000);
                            return;
                          }
                          const glide2Sec = 0.38;
                          const mult2 = Math.max(0.84, Math.min(1.18, 1.0 + err2Sec / glide2Sec));
                          try {
                            standby.audio.playbackRate = Math.max(0.78, Math.min(1.32, matchedRate * mult2));
                          } catch (_) {}
                          this._extraTimers.push(
                            setTimeout(() => {
                              if (sessionId !== this._syncSessionId) return;
                              applyRate(matchedRate);
                              this._extraTimers.push(setTimeout(() => openAudibleMix(err2Sec * 250), 120));
                            }, Math.round(glide2Sec * 1000))
                          );
                        });
                      }, 180)
                    );
                  }, Math.round(glideSec * 1000))
                );
              });
            }, 420)
          );
        })
        .catch(() => {
          this.cancelActiveTransition();
        });
    }

    _finishTransition(oldActive, newActive, startedRate) {
      this._clearExtraTimers();
      oldActive.audio.pause();
      if (this.echoFeedback && this.ctx) {
        // Gently decay any remaining echo tail over 350ms instead of abrupt chop!
        const now = this.ctx.currentTime;
        this.echoFeedback.gain.cancelScheduledValues(now);
        this.echoFeedback.gain.setTargetAtTime(0.0, now, 0.12);
      }
      this._resetDeckStrip(oldActive, 0.0);

      // Smoothly neutralize newActive's strip without any abrupt filter/gain click!
      if (this.ctx) {
        const now = this.ctx.currentTime;
        for (const p of [newActive.lowShelf.gain, newActive.midPeak.gain, newActive.highShelf.gain]) {
          p.cancelScheduledValues(now);
          p.setTargetAtTime(0, now, 0.04);
        }
        newActive.lowCut.frequency.cancelScheduledValues(now);
        newActive.lowCut.frequency.setTargetAtTime(20, now, 0.04);
        newActive.hpf.frequency.cancelScheduledValues(now);
        newActive.hpf.frequency.setTargetAtTime(20, now, 0.04);
        if (newActive.lpf) {
          newActive.lpf.frequency.cancelScheduledValues(now);
          newActive.lpf.frequency.setTargetAtTime(22000, now, 0.04);
        }
        if (newActive.echoSend) {
          newActive.echoSend.gain.cancelScheduledValues(now);
          newActive.echoSend.gain.setTargetAtTime(0, now, 0.04);
        }
        if (newActive.reverbSend) {
          newActive.reverbSend.gain.cancelScheduledValues(now);
          newActive.reverbSend.gain.setTargetAtTime(0, now, 0.04);
        }
        newActive.xfadeGain.gain.cancelScheduledValues(now);
        newActive.xfadeGain.gain.setTargetAtTime(1.0, now, 0.03);
      }

      // Ultra-gentle pitch-ride recovery back to 1.000 over ~12 seconds in tiny infrequent steps (zero WSOLA stutter!)
      const rateDiff = Math.abs(startedRate - 1.0);
      if (rateDiff > 0.0025) {
        try {
          newActive.audio.preservesPitch = rateDiff > 0.008;
          newActive.audio.defaultPlaybackRate = startedRate;
          newActive.audio.playbackRate = startedRate;
        } catch (_) {}
        let step = 0;
        const totalSteps = Math.max(6, Math.min(16, Math.round(rateDiff / 0.004)));
        const stepMs = 850;
        this.pitchRecoveryTimer = setInterval(() => {
          step++;
          const frac = Math.min(1, step / totalSteps);
          const nextR = startedRate + (1.0 - startedRate) * frac;
          try {
            if (step >= totalSteps) {
              newActive.audio.defaultPlaybackRate = 1.0;
              newActive.audio.playbackRate = 1.0;
              newActive.audio.preservesPitch = true;
            } else {
              newActive.audio.defaultPlaybackRate = nextR;
              newActive.audio.playbackRate = nextR;
            }
          } catch (_) {}
          if (step >= totalSteps) {
            clearInterval(this.pitchRecoveryTimer);
            this.pitchRecoveryTimer = null;
          }
        }, stepMs);
      } else {
        try {
          newActive.audio.defaultPlaybackRate = 1.0;
          newActive.audio.playbackRate = 1.0;
          newActive.audio.preservesPitch = true;
        } catch (_) {}
      }

      this.activeIdx = newActive.idx;
      const promotedIdx = this.standbyQueueIndex;
      const promotedMeta = this.standbyMeta;

      this.isTransitioning = false;
      this.isPreSyncing = false;
      this.mixNowRequested = false;
      this.standbyReady = false;
      this.standbySeeked = false;
      this.standbyStartSec = 0.0;
      this.standbyPreRollSec = 0.0;
      this.standbyQueueIndex = -1;
      this.standbyMeta = null;
      this._activeTransitionInfo = null;
      this._preloadRequestedForIdx = -1;
      this._emitTransitionStatus("");
      if (this.onTransitionFrame) this.onTransitionFrame(null);

      if (this.onActiveDeckChanged) {
        this.onActiveDeckChanged(promotedIdx, promotedMeta);
      }
    }

    isRecording() {
      return Boolean(this._mediaRecorder && this._mediaRecorder.state === "recording");
    }

    getRecordingState() {
      const recording = this.isRecording();
      const elapsedSec = recording ? Math.max(0, (performance.now() - this._recStartPerf) / 1000) : 0;
      return {
        recording,
        elapsedSec,
        trackCount: this._recTracks.length,
        tracks: this._recTracks.map((t) => ({ ...t })),
        bytes: this._recBytes,
        mimeType: this._recMimeType,
      };
    }

    logRecordedTrack(trackInfo, overrideSec = null) {
      if (!this.isRecording() || !trackInfo) return;
      const fp = trackInfo.file_path || "";
      const last = this._recTracks[this._recTracks.length - 1];
      if (last && fp && last.file_path === fp) return;

      let artist = (trackInfo.artist || "").trim();
      let title = (trackInfo.title || "").trim();
      const label = (trackInfo.label || "").trim();
      if ((!artist || !title) && label.includes(" — ")) {
        const parts = label.split(" — ");
        if (!artist) artist = parts[0].trim();
        if (!title) title = parts.slice(1).join(" — ").trim();
      } else if ((!artist || !title) && label.includes(" - ")) {
        const parts = label.split(" - ");
        if (!artist) artist = parts[0].trim();
        if (!title) title = parts.slice(1).join(" - ").trim();
      }
      if (!title) title = label || "Untitled Track";
      if (!artist) artist = "Unknown Artist";

      const elapsed =
        overrideSec !== null && Number.isFinite(Number(overrideSec))
          ? Math.max(0, Number(overrideSec))
          : this._recTracks.length === 0
            ? 0.0
            : Math.max(0, (performance.now() - this._recStartPerf) / 1000);

      this._recTracks.push({
        file_path: fp,
        artist,
        title,
        label: label || `${artist} — ${title}`,
        bpm: trackInfo.bpm || null,
        camelot_key: trackInfo.camelot_key || "",
        start_sec: Math.round(elapsed * 100) / 100,
      });
      if (this.onRecordingState) this.onRecordingState(this.getRecordingState());
    }

    startRecording(initialTrack = null) {
      if (this.isRecording()) return false;
      if (typeof MediaRecorder === "undefined") {
        throw new Error("Live Mix Recording requires a modern browser with MediaRecorder support.");
      }
      this.ensureContext();
      if (!this.recordDest) {
        this.recordDest = this.ctx.createMediaStreamDestination();
        this.safetyClipper.connect(this.recordDest);
      }

      const preferredTypes = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/mp4",
      ];
      let chosenMime = "";
      for (const mt of preferredTypes) {
        if (MediaRecorder.isTypeSupported(mt)) {
          chosenMime = mt;
          break;
        }
      }

      const recOpts = chosenMime
        ? { mimeType: chosenMime, audioBitsPerSecond: 320000 }
        : { audioBitsPerSecond: 320000 };

      this._recChunks = [];
      this._recTracks = [];
      this._recBytes = 0;
      this._recMimeType = chosenMime || "audio/webm";
      this._recStartPerf = performance.now();

      const mr = new MediaRecorder(this.recordDest.stream, recOpts);
      mr.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          this._recChunks.push(ev.data);
          this._recBytes += ev.data.size;
        }
      };
      mr.start(2000);
      this._mediaRecorder = mr;

      if (initialTrack) {
        this.logRecordedTrack(initialTrack, 0.0);
      }

      if (this._recTimerId) clearInterval(this._recTimerId);
      this._recTimerId = setInterval(() => {
        if (this.onRecordingState) this.onRecordingState(this.getRecordingState());
      }, 1000);
      if (this.onRecordingState) this.onRecordingState(this.getRecordingState());
      return true;
    }

    stopRecording() {
      return new Promise((resolve) => {
        const mr = this._mediaRecorder;
        if (this._recTimerId) {
          clearInterval(this._recTimerId);
          this._recTimerId = null;
        }
        if (!mr || mr.state === "inactive") {
          this._mediaRecorder = null;
          if (this.onRecordingState) this.onRecordingState(this.getRecordingState());
          resolve(null);
          return;
        }

        const durationSec = Math.max(0, (performance.now() - this._recStartPerf) / 1000);
        const tracks = this._recTracks.map((t) => ({ ...t }));
        const mimeType = mr.mimeType || this._recMimeType || "audio/webm";

        mr.onstop = () => {
          const blob = new Blob(this._recChunks, { type: mimeType });
          const ext = mimeType.includes("mp4") ? "m4a" : "webm";
          this._mediaRecorder = null;
          this._recChunks = [];
          this._recTracks = [];
          this._recBytes = 0;
          if (this.onRecordingState) this.onRecordingState(this.getRecordingState());
          resolve({ blob, mimeType, ext, durationSec, tracks });
        };
        try {
          mr.stop();
        } catch (_) {
          this._mediaRecorder = null;
          if (this.onRecordingState) this.onRecordingState(this.getRecordingState());
          resolve(null);
        }
      });
    }

    getTransitionVisualState() {
      const info = this._activeTransitionInfo;
      if (!info || !this.ctx || (!this.isTransitioning && !this.isPreSyncing)) {
        return null;
      }
      const active = this.getActiveDeck();
      const standby = this.getStandbyDeck();
      if (!active || !standby) return null;

      const now = this.ctx.currentTime;
      const elapsedSec = info.phase === "mixing" ? Math.max(0, now - info.t0) : 0;
      const dur = Math.max(0.1, info.durationSec || 1);
      const progress = info.phase === "mixing" ? Math.max(0, Math.min(1, elapsedSec / dur)) : 0;
      const bassSwapped = info.phase === "mixing" && info.bassSwap && elapsedSec >= info.swapSec;

      // Read-only live Web Audio AudioParam telemetry (zero mutations!)
      const gainA = Math.max(0, Math.min(1, active.xfadeGain ? active.xfadeGain.gain.value : 1));
      const gainB = Math.max(0, Math.min(1, standby.xfadeGain ? standby.xfadeGain.gain.value : 0));
      const lcA = active.lowCut ? active.lowCut.frequency.value : 20;
      const lcB = standby.lowCut ? standby.lowCut.frequency.value : 20;
      const bassA = Math.max(0, Math.min(1, 1 - (lcA - 20) / 240));
      const bassB = info.phase === "presync" ? 0 : Math.max(0, Math.min(1, 1 - (lcB - 20) / 240));
      const hpfA = active.hpf ? active.hpf.frequency.value : 20;
      const lpfB = standby.lpf ? standby.lpf.frequency.value : 22000;
      const echoA = active.echoSend ? Math.max(0, Math.min(1, active.echoSend.gain.value / 0.7)) : 0;
      const reverbA = active.reverbSend ? Math.max(0, Math.min(1, active.reverbSend.gain.value / 0.6)) : 0;

      return {
        active: true,
        phase: info.phase,
        style: info.style,
        elapsedSec,
        durationSec: dur,
        progress,
        swapSec: info.swapSec,
        swapFrac: info.swapFrac,
        bassSwap: info.bassSwap,
        bassSwapped,
        mixStartA: info.mixStartA,
        mixEndA: info.mixEndA,
        mixStartB: info.mixStartB,
        mixEndB: info.mixEndB,
        rateA: info.rateA,
        rateB: info.rateB,
        deckB: {
          posSec: standby.audio ? standby.audio.currentTime || 0 : 0,
          durSec: standby.audio && Number.isFinite(standby.audio.duration) ? standby.audio.duration : 0,
          meta: this.standbyMeta || standby.meta || {},
          label: this.transitionNextLabel || "",
          queueIndex: this.standbyQueueIndex,
        },
        automation: {
          gainA,
          gainB,
          bassA,
          bassB,
          hpfA,
          lpfB,
          echoA,
          reverbA,
        },
      };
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

    _isOnDownbeat(active, plan) {
      const gridA = (plan && plan.gridA) || this._buildCleanBeatgrid(active.meta || {});
      const p = this._getBeatPhaseFromGrid(active.audio.currentTime, gridA);
      if (p.hasDownbeats && gridA.beatsPerDb === 4) {
        return p.barPhase < 0.04 || 1.0 - p.barPhase < 0.04;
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

      if (!this.isTransitioning && !this.isPreSyncing) {
        this._maybePreloadNext(active, plan);

        if (this.standbyReady) {
          const standby = this.getStandbyDeck();
          const deckReady = standby.audio.readyState >= 2 && (this.standbySeeked || plan.mode !== "automix");
          if (!deckReady) return;

          if (this.mixNowRequested) {
            // Launch silent pre-roll immediately on Mix Now (~1.4s silent lock -> buttery beatlocked mix!)
            this._executeTransition(active, standby, plan);
          } else if (plan.mode === "automix") {
            // Start silent pre-roll ~2.2 seconds BEFORE triggerSec so Deck B is warmed up & beatlocked right on triggerSec!
            const preLeadSec = Math.max(1.8, (plan.beatSec || 0.44) * 5.0);
            if (active.audio.currentTime >= Math.max(2.0, plan.triggerSec - preLeadSec)) {
              this._executeTransition(active, standby, plan);
            }
          } else if (active.audio.currentTime >= plan.triggerSec) {
            this._executeTransition(active, standby, plan);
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
        if (this.onTransitionFrame) {
          const vis = this.getTransitionVisualState();
          if (vis) {
            this._wasVisuallyTransitioning = true;
            this.onTransitionFrame(vis);
          } else if (this._wasVisuallyTransitioning) {
            this._wasVisuallyTransitioning = false;
            this.onTransitionFrame(null);
          }
        }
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
