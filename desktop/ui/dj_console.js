/* Deckarr Phase 3 — Expandable Dual-Deck DJ Console Controller (window.DeckarrDJ) */

(function () {
  const tauri = window.__TAURI__;
  const invoke = tauri && tauri.core ? tauri.core.invoke : null;

  const djState = {
    open: false,
    fullscreen: false,
    zoomSec: 16,
    lastSnap: null,
    lastSnapTimeMs: 0,
    midiStatus: null,
    deckMeta: [null, null],
    deckAnalysis: [null, null],
    rafId: null,
    mounted: false,
    draggingControl: null,
    hostHooks: null,
  };

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? "0" : ""}${r}`;
  }

  function dbToPct(db) {
    const clamped = Math.max(-54, Math.min(0, Number(db) || -54));
    return ((clamped + 54) / 54) * 100;
  }

  function createRotaryKnob(opts) {
    // opts: { id, label, min, max, value, defaultValue, bipolar, color, formatVal, onChange }
    const wrap = document.createElement("div");
    wrap.className = "djc-knob-wrap";
    wrap.title = `${opts.label} (sleep omhoog/omlaag, scrollwiel of dubbelklik voor reset)`;
    wrap.innerHTML = `
      <svg class="djc-knob-svg" viewBox="0 0 40 40">
        <path class="k-bg" d="M 8.5 31.5 A 15 15 0 1 1 31.5 31.5" fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="3.2" stroke-linecap="round"/>
        <path class="k-arc" fill="none" stroke="${opts.color || "#00d4ff"}" stroke-width="3.2" stroke-linecap="round"/>
        <circle cx="20" cy="20" r="10.5" fill="#131c2e" stroke="rgba(255,255,255,0.2)" stroke-width="1.2"/>
        <line class="k-needle" x1="20" y1="20" x2="20" y2="11.5" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/>
      </svg>
      <div class="djc-knob-lbl">${opts.label}</div>
      <div class="djc-knob-val"></div>
    `;

    const arcEl = wrap.querySelector(".k-arc");
    const needleEl = wrap.querySelector(".k-needle");
    const valEl = wrap.querySelector(".djc-knob-val");
    let curVal = opts.value;

    const polar = (deg) => {
      const rad = ((deg - 90) * Math.PI) / 180;
      return { x: 20 + 15 * Math.cos(rad), y: 20 + 15 * Math.sin(rad) };
    };

    const describeArc = (a1, a2) => {
      if (Math.abs(a2 - a1) < 0.8) return "";
      const startDeg = Math.min(a1, a2);
      const endDeg = Math.max(a1, a2);
      const s = polar(startDeg);
      const e = polar(endDeg);
      const large = endDeg - startDeg > 180 ? 1 : 0;
      return `M ${s.x.toFixed(2)} ${s.y.toFixed(2)} A 15 15 0 ${large} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)}`;
    };

    const renderKnob = (val) => {
      curVal = Math.max(opts.min, Math.min(opts.max, Number(val) || 0));
      const norm = (curVal - opts.min) / (opts.max - opts.min);
      const deg = -135 + norm * 270;
      const needleRad = ((deg - 90) * Math.PI) / 180;
      needleEl.setAttribute("x2", (20 + 8.5 * Math.cos(needleRad)).toFixed(2));
      needleEl.setAttribute("y2", (20 + 8.5 * Math.sin(needleRad)).toFixed(2));

      if (opts.bipolar) {
        const zeroNorm = (0 - opts.min) / (opts.max - opts.min);
        const zeroDeg = -135 + zeroNorm * 270;
        arcEl.setAttribute("d", describeArc(zeroDeg, deg));
        if (opts.filterColor) {
          arcEl.setAttribute("stroke", curVal < -0.02 ? "#38bdf8" : curVal > 0.02 ? "#fbbf24" : "#64748b");
        }
      } else {
        arcEl.setAttribute("d", describeArc(-135, deg));
      }
      valEl.textContent = opts.formatVal ? opts.formatVal(curVal) : curVal.toFixed(1);
    };

    renderKnob(curVal);

    let dragStartY = 0;
    let dragStartVal = 0;
    wrap.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      wrap.setPointerCapture(e.pointerId);
      dragStartY = e.clientY;
      dragStartVal = curVal;
      djState.draggingControl = opts.id;
    });
    wrap.addEventListener("pointermove", (e) => {
      if (djState.draggingControl !== opts.id) return;
      const dy = dragStartY - e.clientY;
      const range = opts.max - opts.min;
      const next = Math.max(opts.min, Math.min(opts.max, dragStartVal + (dy / 130) * range));
      renderKnob(next);
      opts.onChange(next);
    });
    const endDrag = () => {
      if (djState.draggingControl === opts.id) djState.draggingControl = null;
    };
    wrap.addEventListener("pointerup", endDrag);
    wrap.addEventListener("pointercancel", endDrag);
    wrap.addEventListener("dblclick", () => {
      renderKnob(opts.defaultValue);
      opts.onChange(opts.defaultValue);
    });
    wrap.addEventListener("wheel", (e) => {
      e.preventDefault();
      const step = (opts.max - opts.min) * (e.shiftKey ? 0.01 : 0.04);
      const next = Math.max(opts.min, Math.min(opts.max, curVal + (e.deltaY < 0 ? step : -step)));
      renderKnob(next);
      opts.onChange(next);
    }, { passive: false });

    wrap._setValue = (val) => {
      if (djState.draggingControl === opts.id) return;
      renderKnob(val);
    };
    return wrap;
  }

  const knobRefs = {};

  function buildDeckHTML(idx) {
    const letter = idx === 0 ? "A" : "B";
    const cls = idx === 0 ? "deck-a" : "deck-b";
    return `
      <div class="djc-deck ${cls}" id="djc-deck-${idx}">
        <div class="djc-deck-top">
          <span class="djc-deck-id">DECK ${letter}</span>
          <div class="djc-deck-info">
            <div class="djc-deck-title" id="djc-title-${idx}">Leeg — klik [${letter}] op een track</div>
            <div class="djc-deck-meta">
              <span id="djc-time-${idx}">0:00 / 0:00</span>
              <span id="djc-rem-${idx}">-0:00</span>
              <span class="badge purple hidden" id="djc-key-${idx}"></span>
            </div>
          </div>
          <div class="djc-bpm-readout">
            <div id="djc-bpm-${idx}">— BPM</div>
            <div class="djc-bpm-sub" id="djc-pitch-pct-${idx}">0.0%</div>
          </div>
        </div>

        <div class="djc-overview" id="djc-overview-${idx}" title="Klik om te springen in track">
          <canvas id="djc-overview-canvas-${idx}"></canvas>
        </div>

        <div class="djc-transport">
          <button class="djc-btn" id="djc-play-${idx}" title="Play / Pause Deck ${letter}">&#9654; PLAY</button>
          <button class="djc-btn cue-btn-pad" id="djc-cue-${idx}" title="Pioneer Cue (ingedrukt houden = preview, tijdens spelen = terug naar Cue)">CUE</button>
          <button class="djc-btn" id="djc-sync-${idx}" title="Beat-Sync met ander deck">SYNC</button>
          <button class="djc-btn" id="djc-pfl-${idx}" title="Headphone Cue (Pre-Fader Listen)">&#127911; CUE</button>
        </div>

        <div class="djc-pitch-row">
          <button class="djc-mini-btn" id="djc-bend-minus-${idx}" title="Pitch Bend - (even vertragen)">&#8722;</button>
          <input type="range" class="djc-pitch-slider" id="djc-pitch-${idx}" min="0.84" max="1.16" step="0.001" value="1.0" title="Tempo / Pitch (±16%, dubbelklik = 0%)" />
          <button class="djc-mini-btn" id="djc-bend-plus-${idx}" title="Pitch Bend + (even versnellen)">+</button>
          <button class="djc-mini-btn" id="djc-pitch-reset-${idx}" title="Reset Pitch naar 0.0%">0%</button>
          <button class="djc-mini-btn" id="djc-jump-in-${idx}" title="Spring naar Mix-IN cue">[ IN</button>
          <button class="djc-mini-btn" id="djc-jump-out-${idx}" title="Spring naar Mix-OUT cue">OUT ]</button>
        </div>
      </div>
    `;
  }

  function mountDock() {
    const dock = document.getElementById("dj-dock");
    if (!dock || djState.mounted) return;
    djState.mounted = true;

    dock.innerHTML = `
      <div class="djc-header">
        <div class="djc-header-left">
          <span class="djc-title">&#127899; DUAL-DECK DJ CONSOLE</span>
          <span class="djc-chip" id="djc-routing-chip" title="Klik om Headphone Cue audio-routing te wijzigen">&#127911; Stereo Only</span>
          <span class="djc-chip" id="djc-midi-chip" title="Klik om USB-MIDI / DDJ-FLX4 instellingen te openen">&#127929; MIDI: Geen</span>
        </div>
        <div class="djc-header-right">
          <span class="muted small">Zoom:</span>
          <button class="djc-chip" data-djc-zoom="8">8s</button>
          <button class="djc-chip active" data-djc-zoom="16">16s</button>
          <button class="djc-chip" data-djc-zoom="32">32s</button>
          <button class="djc-chip active" id="djc-automix-btn" title="Laat de Club Auto-DJ automatisch overmixen van actief deck naar het andere deck">&#9889; Auto-Mix</button>
          <button class="djc-chip" id="djc-fullscreen-btn" title="Wissel tussen Split-View en Fullscreen DJ Console">&#9974; Fullscreen</button>
          <button class="djc-chip" id="djc-close-btn" title="Sluit DJ Console (D)">&#10005; Sluit</button>
        </div>
      </div>

      <div class="djc-zoom-stack">
        <div class="djc-zoom-row" id="djc-zoom-wrap-0"><canvas id="djc-zoom-canvas-0"></canvas></div>
        <div class="djc-phase-strip">
          <span>PHASE</span>
          <div class="djc-phase-track">
            <div class="djc-phase-center"></div>
            <div class="djc-phase-dot" id="djc-phase-dot"></div>
          </div>
          <span id="djc-phase-lbl">LOCKED</span>
        </div>
        <div class="djc-zoom-row" id="djc-zoom-wrap-1"><canvas id="djc-zoom-canvas-1"></canvas></div>
      </div>

      <div class="djc-grid">
        ${buildDeckHTML(0)}

        <div class="djc-mixer">
          <div class="djc-mixer-top">
            <div class="djc-strip" id="djc-strip-0">
              <div class="djc-strip-label" style="color:#22d3ee;">CH A</div>
            </div>

            <div class="djc-center-col">
              <div class="djc-strip-label">MIXER</div>
              <div class="djc-fader-vu-bay">
                <input type="range" class="djc-v-fader" id="djc-fader-0" min="0" max="1" step="0.005" value="1" title="Deck A Channel Fader" />
                <div class="djc-vu-pair" title="Channel A & B Pre-Fader VU">
                  <div class="djc-vu-col"><div class="djc-vu-bar" id="djc-vu-0"></div></div>
                  <div class="djc-vu-col"><div class="djc-vu-bar" id="djc-vu-1"></div></div>
                </div>
                <input type="range" class="djc-v-fader fader-b" id="djc-fader-1" min="0" max="1" step="0.005" value="1" title="Deck B Channel Fader" />
              </div>
              <div class="djc-cue-box">
                <div class="djc-strip-label">&#127911; CUE MON</div>
                <div class="djc-cue-knobs" id="djc-cue-knobs"></div>
              </div>
            </div>

            <div class="djc-strip" id="djc-strip-1">
              <div class="djc-strip-label" style="color:#c4b5fd;">CH B</div>
            </div>
          </div>

          <div class="djc-xf-bay">
            <span style="font-weight:800;font-size:0.72rem;color:#22d3ee;">A</span>
            <input type="range" class="djc-xf-slider" id="djc-crossfader" min="-1" max="1" step="0.005" value="0" title="Crossfader (dubbelklik = midden)" />
            <span style="font-weight:800;font-size:0.72rem;color:#c4b5fd;">B</span>
            <select class="djc-xf-curve" id="djc-xf-curve" title="Crossfader Curve">
              <option value="constant_power">Const Pwr</option>
              <option value="linear">Linear</option>
              <option value="sharp_cut">Sharp Cut</option>
            </select>
          </div>
        </div>

        ${buildDeckHTML(1)}
      </div>
    `;

    // Build rotary EQ, Trim & Bipolar Color Filter knobs for both strips
    for (let d = 0; d < 2; d++) {
      const stripEl = document.getElementById(`djc-strip-${d}`);
      const accent = d === 0 ? "#00d4ff" : "#a78bfa";

      const addKnobRow = (knobOpts, killBand = null) => {
        const row = document.createElement("div");
        row.className = "djc-knob-row";
        const k = createRotaryKnob(knobOpts);
        knobRefs[knobOpts.id] = k;
        row.appendChild(k);
        if (killBand) {
          const kb = document.createElement("button");
          kb.className = "djc-kill-btn";
          kb.id = `djc-kill-${d}-${killBand}`;
          kb.textContent = "K";
          kb.title = `Kill ${killBand.toUpperCase()} Deck ${d === 0 ? "A" : "B"}`;
          kb.onclick = () => {
            const next = !kb.classList.contains("killed");
            kb.classList.toggle("killed", next);
            if (invoke) invoke("dj_deck_set_eq_kill", { deckIdx: d, band: killBand, killed: next }).catch(() => {});
          };
          row.appendChild(kb);
        }
        stripEl.appendChild(row);
      };

      addKnobRow({
        id: `trim_${d}`,
        label: "TRIM",
        min: -12,
        max: 12,
        value: 0,
        defaultValue: 0,
        bipolar: true,
        color: accent,
        formatVal: (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}`,
        onChange: (v) => invoke && invoke("dj_deck_set_trim", { deckIdx: d, db: v }).catch(() => {}),
      });
      addKnobRow(
        {
          id: `eq_high_${d}`,
          label: "HI",
          min: -26,
          max: 6,
          value: 0,
          defaultValue: 0,
          bipolar: true,
          color: accent,
          formatVal: (v) => (v <= -25 ? "KILL" : `${v >= 0 ? "+" : ""}${v.toFixed(0)}`),
          onChange: (v) => invoke && invoke("dj_deck_set_eq", { deckIdx: d, band: "high", db: v }).catch(() => {}),
        },
        "high"
      );
      addKnobRow(
        {
          id: `eq_mid_${d}`,
          label: "MID",
          min: -26,
          max: 6,
          value: 0,
          defaultValue: 0,
          bipolar: true,
          color: accent,
          formatVal: (v) => (v <= -25 ? "KILL" : `${v >= 0 ? "+" : ""}${v.toFixed(0)}`),
          onChange: (v) => invoke && invoke("dj_deck_set_eq", { deckIdx: d, band: "mid", db: v }).catch(() => {}),
        },
        "mid"
      );
      addKnobRow(
        {
          id: `eq_low_${d}`,
          label: "LOW",
          min: -26,
          max: 6,
          value: 0,
          defaultValue: 0,
          bipolar: true,
          color: accent,
          formatVal: (v) => (v <= -25 ? "KILL" : `${v >= 0 ? "+" : ""}${v.toFixed(0)}`),
          onChange: (v) => invoke && invoke("dj_deck_set_eq", { deckIdx: d, band: "low", db: v }).catch(() => {}),
        },
        "low"
      );
      addKnobRow({
        id: `filter_${d}`,
        label: "FILTER",
        min: -1,
        max: 1,
        value: 0,
        defaultValue: 0,
        bipolar: true,
        filterColor: true,
        color: "#38bdf8",
        formatVal: (v) => (Math.abs(v) < 0.03 ? "OFF" : v < 0 ? `LPF ${Math.round(-v * 100)}` : `HPF ${Math.round(v * 100)}`),
        onChange: (v) => invoke && invoke("dj_deck_set_filter", { deckIdx: d, val: v }).catch(() => {}),
      });
    }

    // Headphone Cue Mix & Cue Volume knobs in Center column
    const cueHost = document.getElementById("djc-cue-knobs");
    const cueMixK = createRotaryKnob({
      id: "cue_mix",
      label: "MIX",
      min: 0,
      max: 1,
      value: 0,
      defaultValue: 0,
      bipolar: false,
      color: "#fbbf24",
      formatVal: (v) => (v <= 0.05 ? "PFL" : v >= 0.95 ? "MST" : `${Math.round(v * 100)}%`),
      onChange: (v) => {
        const vol = djState.lastSnap?.mixer?.cue_volume ?? 0.85;
        if (invoke) invoke("dj_set_cue_mix", { cueMix: v, cueVolume: vol }).catch(() => {});
        if (djState.hostHooks?.onCueMixChanged) djState.hostHooks.onCueMixChanged(v, vol);
      },
    });
    const cueVolK = createRotaryKnob({
      id: "cue_vol",
      label: "VOL",
      min: 0,
      max: 1,
      value: 0.85,
      defaultValue: 0.85,
      bipolar: false,
      color: "#34d399",
      formatVal: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => {
        const mix = djState.lastSnap?.mixer?.cue_mix ?? 0;
        if (invoke) invoke("dj_set_cue_mix", { cueMix: mix, cueVolume: v }).catch(() => {});
        if (djState.hostHooks?.onCueMixChanged) djState.hostHooks.onCueMixChanged(mix, v);
      },
    });
    knobRefs["cue_mix"] = cueMixK;
    knobRefs["cue_vol"] = cueVolK;
    cueHost.appendChild(cueMixK);
    cueHost.appendChild(cueVolK);

    // Wire Header buttons
    dock.querySelectorAll("[data-djc-zoom]").forEach((btn) => {
      btn.onclick = () => {
        djState.zoomSec = parseInt(btn.dataset.djcZoom, 10) || 16;
        dock.querySelectorAll("[data-djc-zoom]").forEach((b) => b.classList.toggle("active", b === btn));
      };
    });
    document.getElementById("djc-routing-chip").onclick = () => djState.hostHooks?.openAudioSettings?.();
    document.getElementById("djc-midi-chip").onclick = () => djState.hostHooks?.openAudioSettings?.();
    document.getElementById("djc-fullscreen-btn").onclick = () => {
      djState.fullscreen = !djState.fullscreen;
      document.body.classList.toggle("dj-mode-fullscreen", djState.fullscreen);
      document.getElementById("djc-fullscreen-btn").classList.toggle("active", djState.fullscreen);
    };
    document.getElementById("djc-close-btn").onclick = () => setOpen(false);
    document.getElementById("djc-automix-btn").onclick = async () => {
      if (!invoke) return;
      const snap = djState.lastSnap;
      const d0 = snap?.decks?.[0];
      const d1 = snap?.decks?.[1];
      let fromDeck = 0;
      if (d1?.playing && !d0?.playing) fromDeck = 1;
      else if (snap && snap.mixer && snap.mixer.crossfader > 0.35) fromDeck = 1;
      try {
        await invoke("dj_trigger_auto_transition", { fromDeck });
        djState.hostHooks?.toast?.(`⚡ Auto-Mix gestart: Deck ${fromDeck === 0 ? "A → B" : "B → A"}`, "success");
      } catch (err) {
        djState.hostHooks?.toast?.(String(err), "error");
      }
    };

    // Wire per-deck transport, pitch, overview & zoomed waveform scrub
    for (let d = 0; d < 2; d++) {
      document.getElementById(`djc-play-${d}`).onclick = () => {
        if (invoke) invoke("dj_deck_toggle_play", { deckIdx: d }).catch(() => {});
      };
      const cueBtn = document.getElementById(`djc-cue-${d}`);
      cueBtn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        if (invoke) invoke("dj_deck_cue", { deckIdx: d, pressed: true }).catch(() => {});
      });
      const relCue = () => {
        if (invoke) invoke("dj_deck_cue", { deckIdx: d, pressed: false }).catch(() => {});
      };
      cueBtn.addEventListener("pointerup", relCue);
      cueBtn.addEventListener("pointerleave", relCue);

      document.getElementById(`djc-sync-${d}`).onclick = () => {
        if (invoke) invoke("dj_deck_beat_sync", { deckIdx: d }).catch(() => {});
      };
      document.getElementById(`djc-pfl-${d}`).onclick = () => {
        if (invoke) invoke("dj_deck_toggle_pfl", { deckIdx: d }).catch(() => {});
      };

      const pitchSl = document.getElementById(`djc-pitch-${d}`);
      pitchSl.addEventListener("pointerdown", () => { djState.draggingControl = `pitch_${d}`; });
      pitchSl.addEventListener("pointerup", () => { if (djState.draggingControl === `pitch_${d}`) djState.draggingControl = null; });
      pitchSl.oninput = () => {
        const r = parseFloat(pitchSl.value);
        if (invoke) invoke("dj_deck_set_rate", { deckIdx: d, rate: r }).catch(() => {});
      };
      pitchSl.ondblclick = () => {
        pitchSl.value = "1.0";
        if (invoke) invoke("dj_deck_set_rate", { deckIdx: d, rate: 1.0 }).catch(() => {});
      };
      document.getElementById(`djc-pitch-reset-${d}`).onclick = () => {
        pitchSl.value = "1.0";
        if (invoke) invoke("dj_deck_set_rate", { deckIdx: d, rate: 1.0 }).catch(() => {});
      };
      document.getElementById(`djc-bend-minus-${d}`).onclick = () => {
        if (invoke) invoke("dj_deck_nudge", { deckIdx: d, deltaRate: -0.04 }).catch(() => {});
      };
      document.getElementById(`djc-bend-plus-${d}`).onclick = () => {
        if (invoke) invoke("dj_deck_nudge", { deckIdx: d, deltaRate: 0.04 }).catch(() => {});
      };
      document.getElementById(`djc-jump-in-${d}`).onclick = () => {
        const ana = djState.deckAnalysis[d];
        const sec = typeof ana?.mix_in_sec === "number" ? ana.mix_in_sec : 0;
        if (invoke) invoke("dj_deck_seek", { deckIdx: d, sec }).catch(() => {});
      };
      document.getElementById(`djc-jump-out-${d}`).onclick = () => {
        const ana = djState.deckAnalysis[d];
        if (typeof ana?.mix_out_sec === "number" && invoke) {
          invoke("dj_deck_seek", { deckIdx: d, sec: ana.mix_out_sec }).catch(() => {});
        }
      };

      // Overview click seek
      const ov = document.getElementById(`djc-overview-${d}`);
      ov.addEventListener("pointerdown", (e) => {
        const dur = djState.lastSnap?.decks?.[d]?.duration_sec || 0;
        if (dur <= 0 || !invoke) return;
        const rect = ov.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        invoke("dj_deck_seek", { deckIdx: d, sec: ratio * dur }).catch(() => {});
      });

      // Zoomed waveform drag scrub
      const zw = document.getElementById(`djc-zoom-wrap-${d}`);
      let zStartX = 0;
      let zStartPos = 0;
      let zDragging = false;
      zw.addEventListener("pointerdown", (e) => {
        const ds = djState.lastSnap?.decks?.[d];
        if (!ds || !ds.loaded) return;
        zw.setPointerCapture(e.pointerId);
        zDragging = true;
        zStartX = e.clientX;
        zStartPos = getInterpolatedPos(d);
      });
      zw.addEventListener("pointermove", (e) => {
        if (!zDragging || !invoke) return;
        const rect = zw.getBoundingClientRect();
        const dx = e.clientX - zStartX;
        const deltaSec = -(dx / Math.max(1, rect.width)) * djState.zoomSec;
        const dur = djState.lastSnap?.decks?.[d]?.duration_sec || 0;
        const nextSec = Math.max(0, Math.min(dur, zStartPos + deltaSec));
        invoke("dj_deck_seek", { deckIdx: d, sec: nextSec }).catch(() => {});
      });
      zw.addEventListener("pointerup", () => { zDragging = false; });
      zw.addEventListener("pointercancel", () => { zDragging = false; });

      // Channel Fader
      const fader = document.getElementById(`djc-fader-${d}`);
      fader.addEventListener("pointerdown", () => { djState.draggingControl = `fader_${d}`; });
      fader.addEventListener("pointerup", () => { if (djState.draggingControl === `fader_${d}`) djState.draggingControl = null; });
      fader.oninput = () => {
        if (invoke) invoke("dj_deck_set_fader", { deckIdx: d, val: parseFloat(fader.value) }).catch(() => {});
      };
    }

    // Crossfader + Curve
    const xf = document.getElementById("djc-crossfader");
    xf.addEventListener("pointerdown", () => { djState.draggingControl = "crossfader"; });
    xf.addEventListener("pointerup", () => { if (djState.draggingControl === "crossfader") djState.draggingControl = null; });
    xf.oninput = () => {
      if (invoke) invoke("dj_set_crossfader", { val: parseFloat(xf.value) }).catch(() => {});
    };
    xf.ondblclick = () => {
      xf.value = "0";
      if (invoke) invoke("dj_set_crossfader", { val: 0.0 }).catch(() => {});
    };
    document.getElementById("djc-xf-curve").onchange = (e) => {
      djState.hostHooks?.onCrossfaderCurveChanged?.(e.target.value);
    };
  }

  function getInterpolatedPos(idx) {
    const ds = djState.lastSnap?.decks?.[idx];
    if (!ds || !ds.loaded) return 0;
    if (!ds.playing) return ds.position_sec || 0;
    const dt = Math.min(0.25, Math.max(0, (performance.now() - djState.lastSnapTimeMs) / 1000));
    return Math.min(ds.duration_sec || 0, (ds.position_sec || 0) + dt * (ds.rate || 1.0));
  }

  function drawZoomedDeck(idx) {
    const canvas = document.getElementById(`djc-zoom-canvas-${idx}`);
    const wrap = document.getElementById(`djc-zoom-wrap-${idx}`);
    if (!canvas || !wrap) return;
    const rect = wrap.getBoundingClientRect();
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

    const ds = djState.lastSnap?.decks?.[idx];
    const ana = djState.deckAnalysis[idx];
    const accent = idx === 0 ? "#00d4ff" : "#a78bfa";
    const dimAccent = idx === 0 ? "rgba(0, 212, 255, 0.35)" : "rgba(167, 139, 250, 0.35)";

    ctx.fillStyle = "#080d18";
    ctx.fillRect(0, 0, w, h);

    // Subtle horizontal center line
    const midY = h * 0.5;
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    ctx.fillRect(0, midY - 0.5, w, 1);

    if (!ds || !ds.loaded || !(ds.duration_sec > 0)) {
      ctx.font = "600 11px 'Segoe UI', system-ui, sans-serif";
      ctx.fillStyle = "rgba(138, 163, 199, 0.55)";
      ctx.fillText(`DECK ${idx === 0 ? "A" : "B"} — Laad een track met [${idx === 0 ? "A" : "B"}] in Loose Tracks, Albums of Wachtrij`, 14, midY + 4);
      // Center playhead
      ctx.fillStyle = "rgba(255,255,255,0.35)";
      ctx.fillRect(w * 0.5 - 0.75, 0, 1.5, h);
      return;
    }

    const dur = ds.duration_sec;
    const pos = getInterpolatedPos(idx);
    const rate = ds.rate || 1.0;
    // Scale window by rate so beat spacing visually matches when tempo-matched!
    const winTrackSec = djState.zoomSec * rate;
    const tStart = pos - winTrackSec * 0.5;
    const tEnd = pos + winTrackSec * 0.5;
    const xOf = (sec) => ((sec - tStart) / winTrackSec) * w;

    // Draw zoomed waveform bars
    const peaks = Array.isArray(ana?.peaks) && ana.peaks.length ? ana.peaks : null;
    if (peaks) {
      const n = peaks.length;
      const i0 = Math.max(0, Math.floor((tStart / dur) * n));
      const i1 = Math.min(n - 1, Math.ceil((tEnd / dur) * n));
      const maxH = h * 0.44;
      for (let i = i0; i <= i1; i++) {
        const sec = ((i + 0.5) / n) * dur;
        const x = xOf(sec);
        const nextSec = ((i + 1.5) / n) * dur;
        const bw = Math.max(1.5, xOf(nextSec) - x - 0.6);
        const amp = Math.max(0.06, Math.min(1.0, Number(peaks[i]) || 0.1));
        const halfH = Math.max(1.5, amp * maxH);
        ctx.fillStyle = sec <= pos ? dimAccent : accent;
        ctx.fillRect(x, midY - halfH, bw, halfH * 2);
        // Bright core highlight
        ctx.fillStyle = "rgba(255,255,255,0.32)";
        ctx.fillRect(x, midY - halfH * 0.35, bw, halfH * 0.7);
      }
    }

    // Draw Beatgrid ticks & White Bar-1 downbeats
    const dbs = Array.isArray(ana?.downbeats) && ana.downbeats.length >= 4 ? ana.downbeats : null;
    const bpm = ds.base_bpm || ana?.bpm || null;
    if (dbs) {
      const barSecEst = bpm ? 240.0 / bpm : 1.8;
      const beatSecEst = barSecEst / 4.0;
      for (let i = 0; i < dbs.length; i++) {
        const t = dbs[i];
        if (t < tStart - barSecEst || t > tEnd + barSecEst) continue;
        const bx = xOf(t);
        if (bx >= 0 && bx <= w) {
          ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
          ctx.fillRect(bx - 0.75, 0, 1.5, h);
        }
        // 3 inner beat ticks
        ctx.fillStyle = "rgba(255, 255, 255, 0.24)";
        for (let b = 1; b <= 3; b++) {
          const tx = xOf(t + b * beatSecEst);
          if (tx >= 0 && tx <= w) ctx.fillRect(tx - 0.5, 0, 1, h);
        }
      }
    } else if (bpm && bpm >= 60 && bpm <= 200) {
      const beatSec = 60.0 / bpm;
      const off = Number(ana?.beat_offset_sec) || 0;
      const k0 = Math.floor((tStart - off) / beatSec);
      const k1 = Math.ceil((tEnd - off) / beatSec);
      for (let k = k0; k <= k1; k++) {
        const t = off + k * beatSec;
        if (t < 0 || t > dur) continue;
        const bx = xOf(t);
        const isBar = ((k % 4) + 4) % 4 === 0;
        ctx.fillStyle = isBar ? "rgba(255,255,255,0.75)" : "rgba(255,255,255,0.22)";
        ctx.fillRect(bx - 0.5, 0, isBar ? 1.4 : 1, h);
      }
    }

    // Cue point markers (Cue / Mix-IN / Mix-OUT)
    if (ds.cue_sec > 0.05 && ds.cue_sec >= tStart && ds.cue_sec <= tEnd) {
      const cx = xOf(ds.cue_sec);
      ctx.fillStyle = "#fbbf24";
      ctx.fillRect(cx - 1, 0, 2, h);
    }
    if (typeof ana?.mix_in_sec === "number" && ana.mix_in_sec >= tStart && ana.mix_in_sec <= tEnd) {
      const ix = xOf(ana.mix_in_sec);
      ctx.fillStyle = "#34d399";
      ctx.fillRect(ix - 1, 0, 2, h);
    }
    if (typeof ana?.mix_out_sec === "number" && ana.mix_out_sec >= tStart && ana.mix_out_sec <= tEnd) {
      const ox = xOf(ana.mix_out_sec);
      ctx.fillStyle = "#f472b6";
      ctx.fillRect(ox - 1, 0, 2, h);
    }

    // Deck tag
    ctx.fillStyle = idx === 0 ? "rgba(0, 212, 255, 0.85)" : "rgba(167, 139, 250, 0.9)";
    ctx.fillRect(5, 5, 18, 15);
    ctx.font = "bold 10px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = "#06101d";
    ctx.fillText(idx === 0 ? "A" : "B", 10.5, 16);

    // Centered live playhead
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(w * 0.5 - 1, 0, 2, h);
  }

  function drawOverviewDeck(idx) {
    const canvas = document.getElementById(`djc-overview-canvas-${idx}`);
    const wrap = document.getElementById(`djc-overview-${idx}`);
    if (!canvas || !wrap) return;
    const rect = wrap.getBoundingClientRect();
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

    const ds = djState.lastSnap?.decks?.[idx];
    const ana = djState.deckAnalysis[idx];
    const dur = ds?.duration_sec || 0;
    const pos = getInterpolatedPos(idx);
    const prog = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;
    const accent = idx === 0 ? "#00d4ff" : "#a78bfa";

    ctx.fillStyle = "#090e1a";
    ctx.fillRect(0, 0, w, h);

    const peaks = Array.isArray(ana?.peaks) && ana.peaks.length ? ana.peaks : null;
    if (peaks && dur > 0) {
      const n = peaks.length;
      const step = w / n;
      const midY = h * 0.5;
      for (let i = 0; i < n; i++) {
        const amp = Math.max(0.06, Math.min(1.0, Number(peaks[i]) || 0.1));
        const halfH = Math.max(1.2, amp * (h * 0.44));
        const ratio = (i + 0.5) / n;
        ctx.fillStyle = ratio <= prog ? accent : "rgba(232, 241, 255, 0.34)";
        ctx.fillRect(i * step, midY - halfH, Math.max(1, step - 0.2), halfH * 2);
      }
    }

    if (dur > 0) {
      if (ds.cue_sec > 0.05) {
        ctx.fillStyle = "#fbbf24";
        ctx.fillRect((ds.cue_sec / dur) * w - 0.75, 0, 1.5, h);
      }
      if (typeof ana?.mix_in_sec === "number" && ana.mix_in_sec > 0.1) {
        ctx.fillStyle = "#34d399";
        ctx.fillRect((ana.mix_in_sec / dur) * w - 0.75, 0, 1.5, h);
      }
      if (typeof ana?.mix_out_sec === "number" && ana.mix_out_sec > 5) {
        ctx.fillStyle = "#f472b6";
        ctx.fillRect((ana.mix_out_sec / dur) * w - 0.75, 0, 1.5, h);
      }
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(prog * w - 0.85, 0, 1.7, h);
    }
  }

  function renderFrameLoop() {
    if (!djState.open) {
      djState.rafId = null;
      return;
    }
    drawZoomedDeck(0);
    drawZoomedDeck(1);
    drawOverviewDeck(0);
    drawOverviewDeck(1);
    djState.rafId = requestAnimationFrame(renderFrameLoop);
  }

  function applySnapshot(snap) {
    if (!snap) return;
    djState.lastSnap = snap;
    djState.lastSnapTimeMs = performance.now();
    if (!djState.open || !djState.mounted) return;

    // Routing badge
    const rChip = document.getElementById("djc-routing-chip");
    if (rChip && snap.mixer) {
      const rm = snap.mixer.routing_mode;
      const active = Boolean(snap.mixer.cue_output_active);
      if (rm === "quad4ch" && active) {
        rChip.textContent = "🎧 Cue: 4ch Quad (Ch 3-4)";
        rChip.className = "djc-chip ok";
      } else if (rm === "dual_device" && active) {
        rChip.textContent = `🎧 Cue: ${snap.mixer.cue_output_label || "2e DAC"}`;
        rChip.className = "djc-chip ok";
      } else if (rm === "split_mono" && active) {
        rChip.textContent = "🎧 Cue: Split Mono (L/R)";
        rChip.className = "djc-chip ok";
      } else {
        rChip.textContent = "🎧 Cue: Uit (Klik om in te stellen)";
        rChip.className = "djc-chip";
      }
    }

    // MIDI badge
    const mChip = document.getElementById("djc-midi-chip");
    if (mChip) {
      const ms = djState.midiStatus;
      if (ms && ms.connected) {
        mChip.textContent = `🎹 ${ms.device_name || "MIDI"}`;
        mChip.className = "djc-chip ok";
      } else {
        mChip.textContent = "🎹 MIDI: Geen";
        mChip.className = "djc-chip";
      }
    }

    // Per-deck controls & meters
    for (let d = 0; d < 2; d++) {
      const ds = snap.decks && snap.decks[d];
      if (!ds) continue;

      const titleEl = document.getElementById(`djc-title-${d}`);
      if (titleEl) {
        if (ds.loading) titleEl.textContent = "Laden & decoderen...";
        else if (ds.loaded && ds.label) titleEl.textContent = ds.label;
        else titleEl.textContent = `Leeg — klik [${d === 0 ? "A" : "B"}] op een track`;
      }
      const timeEl = document.getElementById(`djc-time-${d}`);
      const remEl = document.getElementById(`djc-rem-${d}`);
      if (timeEl) timeEl.textContent = `${fmtTime(ds.position_sec)} / ${fmtTime(ds.duration_sec)}`;
      if (remEl) remEl.textContent = `-${fmtTime(Math.max(0, (ds.duration_sec || 0) - (ds.position_sec || 0)))}`;

      const keyEl = document.getElementById(`djc-key-${d}`);
      if (keyEl) {
        if (ds.camelot_key) {
          keyEl.textContent = ds.camelot_key;
          keyEl.classList.remove("hidden");
        } else {
          keyEl.classList.add("hidden");
        }
      }

      const bpmEl = document.getElementById(`djc-bpm-${d}`);
      const pctEl = document.getElementById(`djc-pitch-pct-${d}`);
      if (bpmEl) bpmEl.textContent = ds.effective_bpm ? `${ds.effective_bpm.toFixed(1)} BPM` : "— BPM";
      const pct = ((ds.rate || 1.0) - 1.0) * 100.0;
      if (pctEl) pctEl.textContent = `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;

      const playBtn = document.getElementById(`djc-play-${d}`);
      if (playBtn) {
        playBtn.classList.toggle("play-active", Boolean(ds.playing));
        playBtn.innerHTML = ds.playing ? "&#10074;&#10074; PAUSE" : "&#9654; PLAY";
      }
      const syncBtn = document.getElementById(`djc-sync-${d}`);
      if (syncBtn) syncBtn.classList.toggle("sync-active", Boolean(ds.sync_locked));
      const pflBtn = document.getElementById(`djc-pfl-${d}`);
      if (pflBtn) pflBtn.classList.toggle("pfl-active", Boolean(ds.pfl));

      if (djState.draggingControl !== `pitch_${d}`) {
        const pitchSl = document.getElementById(`djc-pitch-${d}`);
        if (pitchSl) pitchSl.value = String(ds.rate || 1.0);
      }
      if (djState.draggingControl !== `fader_${d}`) {
        const fader = document.getElementById(`djc-fader-${d}`);
        if (fader) fader.value = String(ds.fader ?? 1.0);
      }

      knobRefs[`trim_${d}`]?._setValue(ds.trim_db ?? 0);
      knobRefs[`eq_high_${d}`]?._setValue(ds.eq_high_db ?? 0);
      knobRefs[`eq_mid_${d}`]?._setValue(ds.eq_mid_db ?? 0);
      knobRefs[`eq_low_${d}`]?._setValue(ds.eq_low_db ?? 0);
      knobRefs[`filter_${d}`]?._setValue(ds.filter_val ?? 0);

      document.getElementById(`djc-kill-${d}-high`)?.classList.toggle("killed", Boolean(ds.kill_high));
      document.getElementById(`djc-kill-${d}-mid`)?.classList.toggle("killed", Boolean(ds.kill_mid));
      document.getElementById(`djc-kill-${d}-low`)?.classList.toggle("killed", Boolean(ds.kill_low));

      const vuEl = document.getElementById(`djc-vu-${d}`);
      if (vuEl) {
        const peakDb = Math.max(ds.peak_l_db ?? -60, ds.peak_r_db ?? -60);
        vuEl.style.height = `${dbToPct(peakDb).toFixed(1)}%`;
      }
    }

    // Mixer global controls
    if (snap.mixer) {
      if (djState.draggingControl !== "crossfader") {
        const xf = document.getElementById("djc-crossfader");
        if (xf) xf.value = String(snap.mixer.crossfader ?? 0);
      }
      const curveSel = document.getElementById("djc-xf-curve");
      if (curveSel && snap.mixer.crossfader_curve) {
        curveSel.value = snap.mixer.crossfader_curve;
      }
      knobRefs["cue_mix"]?._setValue(snap.mixer.cue_mix ?? 0);
      knobRefs["cue_vol"]?._setValue(snap.mixer.cue_volume ?? 0.85);
    }

    // Phase meter between Deck A & Deck B
    const d0 = snap.decks?.[0];
    const d1 = snap.decks?.[1];
    const phaseDot = document.getElementById("djc-phase-dot");
    const phaseLbl = document.getElementById("djc-phase-lbl");
    if (phaseDot && phaseLbl) {
      if (d0?.loaded && d1?.loaded && d0.effective_bpm && d1.effective_bpm) {
        let diff = (d0.beat_phase || 0) - (d1.beat_phase || 0);
        if (diff > 0.5) diff -= 1.0;
        if (diff < -0.5) diff += 1.0;
        const pct = 50 + diff * 90;
        phaseDot.style.left = `${Math.max(4, Math.min(96, pct)).toFixed(1)}%`;
        const locked = Math.abs(diff) < 0.08;
        phaseDot.style.background = locked ? "#34d399" : "#fbbf24";
        phaseLbl.textContent = locked ? "PHASE LOCK" : `${diff > 0 ? "+" : ""}${(diff * 100).toFixed(0)}%`;
      } else {
        phaseDot.style.left = "50%";
        phaseDot.style.background = "#64748b";
        phaseLbl.textContent = "—";
      }
    }
  }

  function setOpen(nextOpen) {
    mountDock();
    djState.open = Boolean(nextOpen);
    const dock = document.getElementById("dj-dock");
    if (dock) dock.classList.toggle("hidden", !djState.open);
    document.body.classList.toggle("dj-mode-open", djState.open);
    if (!djState.open) {
      djState.fullscreen = false;
      document.body.classList.remove("dj-mode-fullscreen");
    }
    const btn = document.getElementById("btn-dj-mode");
    if (btn) btn.classList.toggle("active", djState.open);

    if (invoke) {
      invoke("dj_set_mode", { enabled: djState.open }).catch(() => {});
    }
    if (djState.open) {
      if (djState.lastSnap) applySnapshot(djState.lastSnap);
      if (!djState.rafId) djState.rafId = requestAnimationFrame(renderFrameLoop);
    }
  }

  window.DeckarrDJ = {
    init(hooks) {
      djState.hostHooks = hooks || {};
      mountDock();
    },
    isOpen() {
      return djState.open;
    },
    setOpen,
    toggle() {
      setOpen(!djState.open);
    },
    setDeckAnalysis(idx, meta, analysis) {
      if (idx !== 0 && idx !== 1) return;
      if (meta) djState.deckMeta[idx] = meta;
      if (analysis) djState.deckAnalysis[idx] = analysis;
    },
    setMidiStatus(status) {
      djState.midiStatus = status;
      if (djState.lastSnap) applySnapshot(djState.lastSnap);
    },
    onSnapshot(snap) {
      applySnapshot(snap);
    },
  };
})();
