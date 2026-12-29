/* Deckarr Interactive Player Skins, Fullscreen Club Visualizers & Live Audio Input (shared Web UI + Desktop Player) */

(function () {
  const STYLE_ID = "deckarr-visualizer-styles";

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .dk-vis-overlay {
        position: fixed;
        inset: 0;
        z-index: 2200;
        background: radial-gradient(circle at 50% 38%, rgba(16, 28, 54, 0.98) 0%, #050811 72%);
        color: var(--text-main, #e8f1ff);
        display: flex;
        flex-direction: column;
        user-select: none;
        font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
      }
      .dk-vis-overlay.hidden { display: none !important; }
      .dk-vis-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 14px 20px;
        background: rgba(5, 8, 17, 0.72);
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        flex-wrap: wrap;
        z-index: 2;
      }
      .dk-vis-tabs {
        display: flex;
        align-items: center;
        gap: 7px;
        flex-wrap: wrap;
      }
      .dk-vis-btn {
        padding: 6px 12px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: rgba(18, 28, 48, 0.75);
        color: var(--text-main, #e8f1ff);
        font-size: 0.78rem;
        font-weight: 700;
        cursor: pointer;
        transition: border-color 0.15s, background 0.15s, color 0.15s;
      }
      .dk-vis-btn:hover { border-color: var(--accent, #00d4ff); color: var(--accent, #00d4ff); }
      .dk-vis-btn.active {
        background: color-mix(in srgb, var(--accent, #00d4ff) 22%, rgba(18, 28, 48, 0.9));
        border-color: var(--accent, #00d4ff);
        color: var(--accent, #00d4ff);
      }
      .dk-vis-btn.live-on {
        background: rgba(239, 68, 68, 0.25);
        border-color: #ef4444;
        color: #fca5a5;
        animation: dkVisPulse 1.3s ease-in-out infinite;
      }
      @keyframes dkVisPulse {
        0%, 100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.5); }
        50% { box-shadow: 0 0 0 6px rgba(239, 68, 68, 0); }
      }
      .dk-vis-stage {
        position: relative;
        flex: 1;
        min-height: 0;
        overflow: hidden;
      }
      .dk-vis-canvas {
        width: 100%;
        height: 100%;
        display: block;
        cursor: pointer;
      }
      .dk-vis-hint {
        position: absolute;
        left: 50%;
        top: 14px;
        transform: translateX(-50%);
        background: rgba(6, 10, 20, 0.75);
        border: 1px solid rgba(255, 255, 255, 0.12);
        padding: 4px 12px;
        border-radius: 999px;
        font-size: 0.74rem;
        color: var(--text-muted, #8aa3c7);
        pointer-events: none;
      }
      .dk-vis-bottom {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        padding: 12px 22px 16px;
        background: rgba(5, 8, 17, 0.85);
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        flex-wrap: wrap;
        z-index: 2;
      }
      .dk-vis-track {
        display: flex;
        align-items: center;
        gap: 12px;
        min-width: 0;
        flex: 1;
      }
      .dk-vis-art {
        width: 48px;
        height: 48px;
        border-radius: 8px;
        object-fit: cover;
        background: rgba(255,255,255,0.06);
        border: 1px solid rgba(255,255,255,0.14);
        flex-shrink: 0;
      }
      .dk-vis-title {
        font-weight: 800;
        font-size: 0.96rem;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .dk-vis-sub {
        font-size: 0.78rem;
        color: var(--text-muted, #8aa3c7);
        margin-top: 2px;
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .dk-vis-transport {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .dk-vis-tbtn {
        width: 38px;
        height: 38px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: rgba(25, 38, 64, 0.85);
        color: #ffffff;
        font-size: 1rem;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .dk-vis-tbtn.play {
        width: 46px;
        background: linear-gradient(135deg, var(--accent, #00d4ff), var(--accent-2, #3b82f6));
        color: #06101d;
        border: none;
        font-weight: 800;
      }
    `;
    document.head.appendChild(style);
  }

  const visState = {
    open: false,
    skin: "vinyl", // vinyl | vu_cassette | club_spectrum
    adapter: null,
    rafId: null,
    vinylAngle: 0,
    armAngle: 0, // 0 = parked, 1 = on groove
    vuNeedleL: 0,
    vuNeedleR: 0,
    peakHoldL: 0,
    peakHoldR: 0,
    kickPulse: 0,
    particles: [],
    coverImg: null,
    coverSrc: "",
    lastTs: 0,
    // Live Audio Input (Mic / Line-In / Mixer)
    liveInputActive: false,
    liveStream: null,
    liveCtx: null,
    liveAnalyser: null,
    liveFreqBuf: null,
    liveTimeBuf: null,
  };

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    return `${Math.floor(s / 60)}:${s % 60 < 10 ? "0" : ""}${s % 60}`;
  }

  function ensureOverlay() {
    injectStyles();
    let el = document.getElementById("dk-vis-overlay");
    if (el) return el;

    el = document.createElement("div");
    el.id = "dk-vis-overlay";
    el.className = "dk-vis-overlay hidden";
    el.innerHTML = `
      <div class="dk-vis-top">
        <div class="dk-vis-tabs">
          <button class="dk-vis-btn active" data-dk-skin="vinyl">&#128191; Vinyl / CDJ Platter</button>
          <button class="dk-vis-btn" data-dk-skin="vu_cassette">&#128252; Analog Studio VU &amp; Cassette</button>
          <button class="dk-vis-btn" data-dk-skin="club_spectrum">&#127756; Club Spectrum &amp; Kick Pulse</button>
        </div>
        <div class="dk-vis-tabs">
          <button class="dk-vis-btn" id="dk-vis-live-btn" title="Gebruik microfoon of line-in / mixer om visualizers live aan te sturen">&#127897; Live Audio In</button>
          <button class="dk-vis-btn" id="dk-vis-close-btn" title="Sluit (Esc of V)">&#10005; Sluit</button>
        </div>
      </div>

      <div class="dk-vis-stage" id="dk-vis-stage">
        <canvas class="dk-vis-canvas" id="dk-vis-canvas"></canvas>
        <div class="dk-vis-hint" id="dk-vis-hint">Klik toonarm om te pauzeren &bull; Klik op de groeven om te spoelen</div>
      </div>

      <div class="dk-vis-bottom">
        <div class="dk-vis-track">
          <img id="dk-vis-art" class="dk-vis-art" alt="" style="display:none;" />
          <div style="min-width:0;flex:1;">
            <div class="dk-vis-title" id="dk-vis-title">Geen track actief</div>
            <div class="dk-vis-sub" id="dk-vis-sub">—</div>
          </div>
        </div>
        <div class="dk-vis-transport">
          <button class="dk-vis-tbtn" id="dk-vis-prev" title="Vorige">&#9198;</button>
          <button class="dk-vis-tbtn play" id="dk-vis-play" title="Play / Pause">&#9654;</button>
          <button class="dk-vis-tbtn" id="dk-vis-next" title="Volgende">&#9197;</button>
          <button class="dk-vis-btn" id="dk-vis-mix" title="Start DJ Mix">&#127899; Mix Now</button>
        </div>
      </div>
    `;
    document.body.appendChild(el);

    el.querySelectorAll("[data-dk-skin]").forEach((btn) => {
      btn.onclick = () => setSkin(btn.dataset.dkSkin);
    });
    document.getElementById("dk-vis-close-btn").onclick = () => setOpen(false);
    document.getElementById("dk-vis-live-btn").onclick = () => toggleLiveAudioInput();
    document.getElementById("dk-vis-prev").onclick = () => visState.adapter?.prev?.();
    document.getElementById("dk-vis-play").onclick = () => visState.adapter?.togglePlay?.();
    document.getElementById("dk-vis-next").onclick = () => visState.adapter?.next?.();
    document.getElementById("dk-vis-mix").onclick = () => visState.adapter?.mixNow?.();

    // Interactive Vinyl / CDJ Platter pointer interaction (tonearm toggle + groove drop seek!)
    const canvas = document.getElementById("dk-vis-canvas");
    canvas.addEventListener("pointerdown", (e) => {
      if (visState.skin !== "vinyl") return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const cx = rect.width * 0.46;
      const cy = rect.height * 0.5;
      const R = Math.min(rect.width * 0.36, rect.height * 0.41);
      const dist = Math.hypot(x - cx, y - cy);

      // Right side tonearm pivot area or center spindle -> Play / Pause!
      if (x > cx + R * 0.85 || dist < R * 0.34) {
        visState.adapter?.togglePlay?.();
        return;
      }

      // Drop needle onto vinyl grooves -> map outer edge (0%) to inner runout (100%)
      if (dist >= R * 0.34 && dist <= R * 0.98) {
        const np = visState.adapter?.getNowPlaying?.();
        if (np && np.durationSec > 0) {
          const ratio = Math.max(0, Math.min(1, (R * 0.96 - dist) / (R * 0.60)));
          visState.adapter?.seek?.(ratio * np.durationSec);
        }
      }
    });

    // Seed floating particles for Club Spectrum skin
    visState.particles = Array.from({ length: 46 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: 1.5 + Math.random() * 2.8,
      vx: (Math.random() - 0.5) * 0.04,
      vy: -0.02 - Math.random() * 0.05,
    }));

    return el;
  }

  async function toggleLiveAudioInput() {
    if (visState.liveInputActive) {
      stopLiveAudioInput();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      visState.adapter?.toast?.("Live Audio Input wordt niet ondersteund door deze browser/WebView.", "error");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.78;
      src.connect(analyser);

      visState.liveStream = stream;
      visState.liveCtx = ctx;
      visState.liveAnalyser = analyser;
      visState.liveFreqBuf = new Uint8Array(analyser.frequencyBinCount);
      visState.liveTimeBuf = new Uint8Array(analyser.fftSize);
      visState.liveInputActive = true;
      updateLiveBtnUI();
      visState.adapter?.toast?.("🎙 Live Audio Input actief — visualizers reageren nu op mic/line-in!", "success");
    } catch (err) {
      visState.adapter?.toast?.(`Microfoon / Line-In geweigerd: ${err.message || err}`, "error");
    }
  }

  function stopLiveAudioInput() {
    visState.liveInputActive = false;
    try {
      if (visState.liveStream) {
        visState.liveStream.getTracks().forEach((t) => t.stop());
      }
      if (visState.liveCtx) visState.liveCtx.close();
    } catch (_) {}
    visState.liveStream = null;
    visState.liveCtx = null;
    visState.liveAnalyser = null;
    updateLiveBtnUI();
  }

  function updateLiveBtnUI() {
    const btn = document.getElementById("dk-vis-live-btn");
    if (!btn) return;
    btn.classList.toggle("live-on", visState.liveInputActive);
    btn.innerHTML = visState.liveInputActive ? "&#128308; LIVE AUDIO IN" : "&#127897; Live Audio In";
  }

  function setSkin(skin) {
    visState.skin = skin || "vinyl";
    document.querySelectorAll("[data-dk-skin]").forEach((b) => {
      b.classList.toggle("active", b.dataset.dkSkin === visState.skin);
    });
    const hint = document.getElementById("dk-vis-hint");
    if (hint) {
      if (visState.skin === "vinyl") {
        hint.textContent = "Klik op toonarm of label om te pauzeren • Klik op de vinylgroeven om direct te spoelen";
        hint.style.display = "";
      } else if (visState.skin === "vu_cassette") {
        hint.textContent = "Analog Studio VU Meters (-20 tot +3 dB) & Retro Cassette Deck";
        hint.style.display = "";
      } else {
        hint.style.display = "none";
      }
    }
  }

  function readLiveAudioLevels(np) {
    // 1. Live Mic / Line-In mode overrides internal audio
    if (visState.liveInputActive && visState.liveAnalyser) {
      visState.liveAnalyser.getByteFrequencyData(visState.liveFreqBuf);
      visState.liveAnalyser.getByteTimeDomainData(visState.liveTimeBuf);
      let sumSq = 0;
      for (let i = 0; i < visState.liveTimeBuf.length; i++) {
        const v = (visState.liveTimeBuf[i] - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.min(1, Math.sqrt(sumSq / visState.liveTimeBuf.length) * 2.4);
      let bass = 0;
      for (let i = 0; i < 8; i++) bass += visState.liveFreqBuf[i] / 255;
      bass /= 8;
      return {
        levelL: rms,
        levelR: Math.min(1, rms * 0.96 + bass * 0.08),
        bass,
        bins: visState.liveFreqBuf,
      };
    }

    // 2. Host adapter telemetry (Web Audio AnalyserNode or Rust WASAPI L/R peaks)
    const raw = visState.adapter?.getAudioData?.() || {};
    let levelL = typeof raw.levelL === "number" ? raw.levelL : 0;
    let levelR = typeof raw.levelR === "number" ? raw.levelR : levelL;
    let bins = raw.bins || null;
    let bass = typeof raw.bass === "number" ? raw.bass : 0;

    if (!bins) {
      // Synthesize smooth, musically convincing 64-bin spectrum from live L/R levels + BPM beat phase
      const arr = new Uint8Array(64);
      const energy = (levelL + levelR) * 0.5;
      const playing = Boolean(np && np.playing);
      const bpm = np?.bpm || 134;
      const phase = ((np?.positionSec || 0) * (bpm / 60)) % 1;
      const beatKick = playing ? Math.pow(Math.max(0, 1 - phase * 2.4), 2.2) : 0;
      const t = performance.now() * 0.004;
      for (let i = 0; i < 64; i++) {
        const f = i / 64;
        const lowBoost = Math.exp(-f * 4.5) * beatKick * 0.65;
        const wave = 0.5 + 0.5 * Math.sin(t * (1.2 + f * 3.8) + i * 0.55);
        const val = playing ? Math.min(1, (energy * (0.55 + 0.55 * wave) + lowBoost) * (1.08 - f * 0.45)) : 0.02;
        arr[i] = Math.round(val * 255);
      }
      bins = arr;
      bass = Math.min(1, energy * 0.65 + beatKick * 0.55);
    }

    return { levelL, levelR, bass, bins };
  }

  function syncCoverImage(url) {
    if (!url) {
      visState.coverSrc = "";
      visState.coverImg = null;
      return;
    }
    if (url === visState.coverSrc) return;
    visState.coverSrc = url;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => { visState.coverImg = img; };
    img.onerror = () => { visState.coverImg = null; };
    img.src = url;
  }

  function drawVinylSkin(ctx, w, h, dt, np, audio, colors) {
    const cx = w * 0.46;
    const cy = h * 0.5;
    const R = Math.min(w * 0.35, h * 0.41);

    if (np.playing) {
      visState.vinylAngle = (visState.vinylAngle + dt * 3.49) % (Math.PI * 2); // 33.3 RPM!
    }
    const targetArm = np.playing ? 1 : 0;
    visState.armAngle += (targetArm - visState.armAngle) * Math.min(1, dt * 8);

    // Outer ambient bass glow
    const glowR = R * (1.16 + audio.bass * 0.14);
    const glow = ctx.createRadialGradient(cx, cy, R * 0.7, cx, cy, glowR);
    glow.addColorStop(0, "rgba(0, 212, 255, 0.0)");
    glow.addColorStop(0.7, colors.accent + "38");
    glow.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, glowR, 0, Math.PI * 2);
    ctx.fill();

    // Turntable plinth shadow
    ctx.fillStyle = "#080d18";
    ctx.beginPath();
    ctx.arc(cx, cy, R * 1.06, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.14)";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Spinning vinyl platter
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(visState.vinylAngle);

    const vGrad = ctx.createRadialGradient(0, 0, R * 0.2, 0, 0, R);
    vGrad.addColorStop(0, "#242c3c");
    vGrad.addColorStop(0.5, "#111622");
    vGrad.addColorStop(1, "#0a0e17");
    ctx.fillStyle = vGrad;
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.fill();

    // Strobe dots around platter rim
    ctx.fillStyle = "rgba(255,255,255,0.38)";
    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(Math.cos(a) * (R * 0.96), Math.sin(a) * (R * 0.96), 1.8, 0, Math.PI * 2);
      ctx.fill();
    }

    // Concentric vinyl grooves
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.lineWidth = 1;
    for (let r = R * 0.4; r < R * 0.91; r += 5.5) {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Specular light wedges
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, R * 0.92, -0.9, -0.35);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, R * 0.92, Math.PI - 0.9, Math.PI - 0.35);
    ctx.closePath();
    ctx.fill();

    // Center record label (artwork or theme disc)
    const labelR = R * 0.34;
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, labelR, 0, Math.PI * 2);
    ctx.clip();
    if (visState.coverImg) {
      ctx.drawImage(visState.coverImg, -labelR, -labelR, labelR * 2, labelR * 2);
    } else {
      const lg = ctx.createLinearGradient(-labelR, -labelR, labelR, labelR);
      lg.addColorStop(0, colors.accent);
      lg.addColorStop(1, colors.accent2);
      ctx.fillStyle = lg;
      ctx.fillRect(-labelR, -labelR, labelR * 2, labelR * 2);
    }
    ctx.restore();

    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(0, 0, labelR, 0, Math.PI * 2);
    ctx.stroke();

    // Center spindle
    ctx.fillStyle = "#080d18";
    ctx.beginPath();
    ctx.arc(0, 0, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();

    // Progress ring around vinyl
    const prog = np.durationSec > 0 ? Math.max(0, Math.min(1, np.positionSec / np.durationSec)) : 0;
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 1.03, -Math.PI / 2, -Math.PI / 2 + prog * Math.PI * 2);
    ctx.stroke();

    // Interactive Tonearm on right side
    const pivotX = cx + R * 1.24;
    const pivotY = cy - R * 0.72;
    const armLen = R * 1.38;
    // Sweep smoothly across grooves from outer (prog=0) to inner (prog=1) when playing
    const playRot = 0.36 + prog * 0.28;
    const restRot = 0.04;
    const rot = restRot + (playRot - restRot) * visState.armAngle;

    // Pivot base
    ctx.fillStyle = "#1e293b";
    ctx.beginPath();
    ctx.arc(pivotX, pivotY, 24, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.save();
    ctx.translate(pivotX, pivotY);
    ctx.rotate(rot);
    // Metallic tonearm tube
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 6;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-armLen * 0.14, armLen * 0.85);
    ctx.lineTo(-armLen * 0.30, armLen);
    ctx.stroke();
    // Cartridge & glowing stylus tip
    ctx.fillStyle = "#0f172a";
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 2;
    ctx.fillRect(-armLen * 0.30 - 9, armLen - 8, 18, 26);
    ctx.strokeRect(-armLen * 0.30 - 9, armLen - 8, 18, 26);
    ctx.fillStyle = np.playing ? "#34d399" : "#fbbf24";
    ctx.beginPath();
    ctx.arc(-armLen * 0.30, armLen + 14, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawAnalogVuCassetteSkin(ctx, w, h, dt, np, audio, colors) {
    // Authentic VU needle ballistics (fast attack, smooth damped falloff)
    const updNeedle = (cur, target) => {
      const k = target > cur ? 18 : 6.5;
      return cur + (target - cur) * Math.min(1, dt * k);
    };
    visState.vuNeedleL = updNeedle(visState.vuNeedleL, Math.min(1.08, audio.levelL * 1.15));
    visState.vuNeedleR = updNeedle(visState.vuNeedleR, Math.min(1.08, audio.levelR * 1.15));

    const deckW = Math.min(820, w - 48);
    const deckH = Math.min(470, h - 54);
    const dx = (w - deckW) * 0.5;
    const dy = (h - deckH) * 0.5 + 8;

    // Brushed dark studio faceplate
    ctx.fillStyle = "#111724";
    ctx.strokeStyle = "rgba(255,255,255,0.14)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(dx, dy, deckW, deckH, 18);
    ctx.fill();
    ctx.stroke();

    // Dual Warm Backlit Analog VU Meters on top half
    const vuW = (deckW - 56) * 0.5;
    const vuH = deckH * 0.44;
    const drawVu = (mx, my, label, val) => {
      const bg = ctx.createLinearGradient(mx, my, mx, my + vuH);
      bg.addColorStop(0, "#2b2112");
      bg.addColorStop(0.5, "#3d2e17");
      bg.addColorStop(1, "#1f170c");
      ctx.fillStyle = bg;
      ctx.strokeStyle = "#5c4727";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(mx, my, vuW, vuH, 10);
      ctx.fill();
      ctx.stroke();

      const pivX = mx + vuW * 0.5;
      const pivY = my + vuH * 0.94;
      const arcR = Math.min(vuW * 0.42, vuH * 0.72);

      // Scale ticks (-20 to +3 dB)
      const labels = ["-20", "-10", "-7", "-5", "-3", "0", "+3"];
      ctx.font = "700 10px monospace";
      ctx.textAlign = "center";
      labels.forEach((lbl, i) => {
        const frac = i / (labels.length - 1);
        const ang = -Math.PI * 0.80 + frac * Math.PI * 0.60;
        const isRed = i >= 5;
        ctx.strokeStyle = isRed ? "#ef4444" : "#f5deb3";
        ctx.lineWidth = isRed ? 2.5 : 1.5;
        ctx.beginPath();
        ctx.moveTo(pivX + Math.cos(ang) * (arcR - 8), pivY + Math.sin(ang) * (arcR - 8));
        ctx.lineTo(pivX + Math.cos(ang) * (arcR + 4), pivY + Math.sin(ang) * (arcR + 4));
        ctx.stroke();
        ctx.fillStyle = isRed ? "#fca5a5" : "#fde68a";
        ctx.fillText(lbl, pivX + Math.cos(ang) * (arcR + 16), pivY + Math.sin(ang) * (arcR + 16));
      });

      // Red zone arc
      ctx.strokeStyle = "rgba(239, 68, 68, 0.85)";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(pivX, pivY, arcR - 2, -Math.PI * 0.80 + 0.72 * Math.PI * 0.60, -Math.PI * 0.20);
      ctx.stroke();

      // Channel label + Peak LED
      ctx.fillStyle = "#fde68a";
      ctx.font = "800 12px monospace";
      ctx.fillText(`VU ${label}`, mx + 34, my + 22);
      ctx.fillStyle = val > 0.88 ? "#ef4444" : "rgba(239,68,68,0.18)";
      ctx.beginPath();
      ctx.arc(mx + vuW - 22, my + 18, 5, 0, Math.PI * 2);
      ctx.fill();

      // Needle
      const nAng = -Math.PI * 0.80 + Math.max(0, Math.min(1.04, val)) * Math.PI * 0.60;
      ctx.strokeStyle = "#fff7ed";
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(pivX, pivY);
      ctx.lineTo(pivX + Math.cos(nAng) * (arcR + 2), pivY + Math.sin(nAng) * (arcR + 2));
      ctx.stroke();
      ctx.fillStyle = "#0b0f17";
      ctx.beginPath();
      ctx.arc(pivX, pivY, 9, 0, Math.PI * 2);
      ctx.fill();
    };

    drawVu(dx + 20, dy + 20, "L", visState.vuNeedleL);
    drawVu(dx + 36 + vuW, dy + 20, "R", visState.vuNeedleR);

    // Retro Cassette Deck on bottom half
    const casW = Math.min(deckW - 60, 480);
    const casH = deckH * 0.42;
    const cx = (w - casW) * 0.5;
    const cy = dy + vuH + 40;
    ctx.fillStyle = "#182235";
    ctx.strokeStyle = colors.accent + "88";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(cx, cy, casW, casH, 12);
    ctx.fill();
    ctx.stroke();

    // Tape label strip
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    ctx.fillRect(cx + 16, cy + 12, casW - 32, 34);
    ctx.fillStyle = "#e8f1ff";
    ctx.font = "700 13px 'Segoe UI', system-ui, sans-serif";
    ctx.textAlign = "center";
    const lbl = (np.title || "DECKARR CHROME 90").slice(0, 48);
    ctx.fillText(lbl, cx + casW * 0.5, cy + 33);

    // Dual spinning cassette spools
    if (np.playing) {
      visState.vinylAngle = (visState.vinylAngle + dt * 4.2) % (Math.PI * 2);
    }
    const drawSpool = (sx, sy, r) => {
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(visState.vinylAngle);
      ctx.strokeStyle = "#94a3b8";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 6, Math.sin(a) * 6);
        ctx.lineTo(Math.cos(a) * (r - 2), Math.sin(a) * (r - 2));
        ctx.stroke();
      }
      ctx.restore();
    };
    const spY = cy + casH * 0.64;
    drawSpool(cx + casW * 0.28, spY, 24);
    drawSpool(cx + casW * 0.72, spY, 24);

    // Tape window between spools
    ctx.fillStyle = "#090e1a";
    ctx.fillRect(cx + casW * 0.37, spY - 14, casW * 0.26, 28);
    const prog = np.durationSec > 0 ? Math.max(0, Math.min(1, np.positionSec / np.durationSec)) : 0;
    ctx.fillStyle = colors.accent;
    ctx.fillRect(cx + casW * 0.37 + 3, spY - 4, (casW * 0.26 - 6) * prog, 8);
  }

  function drawClubSpectrumSkin(ctx, w, h, dt, np, audio, colors) {
    // Bass kick pulse smoothing
    if (audio.bass > visState.kickPulse) {
      visState.kickPulse = audio.bass;
    } else {
      visState.kickPulse = Math.max(0, visState.kickPulse - dt * 2.1);
    }

    const cx = w * 0.5;
    const cy = h * 0.48;

    // Floating particles accelerated by bass kick
    ctx.fillStyle = colors.accent;
    for (const p of visState.particles) {
      p.x = (p.x + p.vx * dt + 1) % 1;
      p.y = (p.y + p.vy * dt * (1 + visState.kickPulse * 4.5) + 1) % 1;
      ctx.globalAlpha = 0.2 + visState.kickPulse * 0.45;
      ctx.beginPath();
      ctx.arc(p.x * w, p.y * h, p.r * (1 + visState.kickPulse * 0.6), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Central bass-reactive club ring + artwork
    const baseR = Math.min(w, h) * 0.16;
    const pulseR = baseR * (1 + visState.kickPulse * 0.26);

    const ringGlow = ctx.createRadialGradient(cx, cy, baseR * 0.6, cx, cy, pulseR * 1.9);
    ringGlow.addColorStop(0, colors.accent + "55");
    ringGlow.addColorStop(0.55, colors.purple + "25");
    ringGlow.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = ringGlow;
    ctx.beginPath();
    ctx.arc(cx, cy, pulseR * 1.9, 0, Math.PI * 2);
    ctx.fill();

    // Circular radial spectrum around center artwork
    const bins = audio.bins || new Uint8Array(64);
    const count = Math.min(64, bins.length);
    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2 - Math.PI / 2;
      const v = bins[i] / 255;
      const len = 10 + v * Math.min(w, h) * 0.16;
      const x1 = cx + Math.cos(ang) * (pulseR + 6);
      const y1 = cy + Math.sin(ang) * (pulseR + 6);
      const x2 = cx + Math.cos(ang) * (pulseR + 6 + len);
      const y2 = cy + Math.sin(ang) * (pulseR + 6 + len);
      ctx.strokeStyle = i % 2 === 0 ? colors.accent : colors.purple;
      ctx.lineWidth = 4;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }

    // Center artwork circle
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, pulseR, 0, Math.PI * 2);
    ctx.clip();
    if (visState.coverImg) {
      ctx.drawImage(visState.coverImg, cx - pulseR, cy - pulseR, pulseR * 2, pulseR * 2);
    } else {
      const cg = ctx.createLinearGradient(cx - pulseR, cy - pulseR, cx + pulseR, cy + pulseR);
      cg.addColorStop(0, colors.accent);
      cg.addColorStop(1, colors.purple);
      ctx.fillStyle = cg;
      ctx.fillRect(cx - pulseR, cy - pulseR, pulseR * 2, pulseR * 2);
    }
    ctx.restore();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(cx, cy, pulseR, 0, Math.PI * 2);
    ctx.stroke();

    // Bottom mirrored horizontal club spectrum bars
    const barW = w / count;
    const maxBarH = h * 0.18;
    const barGrad = ctx.createLinearGradient(0, h - maxBarH, 0, h);
    barGrad.addColorStop(0, colors.accent);
    barGrad.addColorStop(0.6, colors.accent2);
    barGrad.addColorStop(1, colors.purple);
    ctx.fillStyle = barGrad;
    for (let i = 0; i < count; i++) {
      const v = bins[i] / 255;
      const bh = Math.max(3, v * maxBarH);
      ctx.globalAlpha = 0.78;
      ctx.fillRect(i * barW + 2, h - bh, Math.max(2, barW - 4), bh);
    }
    ctx.globalAlpha = 1;
  }

  function frameLoop(now) {
    if (!visState.open) {
      visState.rafId = null;
      return;
    }
    const dt = Math.min(0.05, Math.max(0.004, (now - (visState.lastTs || now)) / 1000));
    visState.lastTs = now;

    const np = visState.adapter?.getNowPlaying?.() || {
      title: "Geen track actief",
      artist: "",
      playing: false,
      positionSec: 0,
      durationSec: 0,
    };

    // Sync bottom metadata bar
    const titleEl = document.getElementById("dk-vis-title");
    const subEl = document.getElementById("dk-vis-sub");
    const artEl = document.getElementById("dk-vis-art");
    const playEl = document.getElementById("dk-vis-play");
    if (titleEl) titleEl.textContent = visState.liveInputActive ? "🎙 Live Audio Input (Mic / Line-In)" : (np.title || "Geen track actief");
    if (subEl) {
      const parts = [];
      if (np.artist) parts.push(np.artist);
      if (np.bpm) parts.push(`${Math.round(np.bpm)} BPM`);
      if (np.camelotKey) parts.push(np.camelotKey);
      if (np.energyScore) parts.push(`⚡ E${np.energyScore}`);
      if (np.durationSec > 0) parts.push(`${fmtTime(np.positionSec)} / ${fmtTime(np.durationSec)}`);
      subEl.textContent = parts.join(" • ") || "Deckarr Visualizer";
    }
    if (artEl) {
      if (np.coverUrl) {
        if (artEl.src !== np.coverUrl) artEl.src = np.coverUrl;
        artEl.style.display = "";
      } else {
        artEl.style.display = "none";
      }
    }
    if (playEl) playEl.innerHTML = np.playing ? "&#10074;&#10074;" : "&#9654;";
    syncCoverImage(np.coverUrl || "");

    // Prepare HiDPI canvas
    const canvas = document.getElementById("dk-vis-canvas");
    const stage = document.getElementById("dk-vis-stage");
    if (canvas && stage) {
      const rect = stage.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(10, Math.floor(rect.width));
      const h = Math.max(10, Math.floor(rect.height));
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      const ctx = canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const cs = getComputedStyle(document.documentElement);
      const colors = {
        accent: cs.getPropertyValue("--accent").trim() || "#00d4ff",
        accent2: cs.getPropertyValue("--accent-2").trim() || "#3b82f6",
        purple: cs.getPropertyValue("--purple").trim() || "#a78bfa",
      };
      const audio = readLiveAudioLevels(np);

      if (visState.skin === "vinyl") drawVinylSkin(ctx, w, h, dt, np, audio, colors);
      else if (visState.skin === "vu_cassette") drawAnalogVuCassetteSkin(ctx, w, h, dt, np, audio, colors);
      else drawClubSpectrumSkin(ctx, w, h, dt, np, audio, colors);
    }

    visState.rafId = requestAnimationFrame(frameLoop);
  }

  function setOpen(next) {
    const el = ensureOverlay();
    visState.open = Boolean(next);
    el.classList.toggle("hidden", !visState.open);
    if (visState.open) {
      setSkin(visState.skin);
      visState.lastTs = performance.now();
      if (!visState.rafId) visState.rafId = requestAnimationFrame(frameLoop);
    } else {
      stopLiveAudioInput();
    }
  }

  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "Escape" && visState.open) {
      setOpen(false);
    } else if (e.key && e.key.toLowerCase() === "v" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (visState.adapter) {
        e.preventDefault();
        setOpen(!visState.open);
      }
    }
  });

  window.DeckarrVisualizer = {
    init(adapter) {
      visState.adapter = adapter;
    },
    open(skin) {
      if (skin) visState.skin = skin;
      setOpen(true);
    },
    close() {
      setOpen(false);
    },
    toggle() {
      setOpen(!visState.open);
    },
    isOpen() {
      return visState.open;
    },
  };
})();
