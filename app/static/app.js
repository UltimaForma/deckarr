/* Compilarr v1.1 Single-Page Web UI */

const state = {
  view: "folder-mixed",
  lastFolderView: "folder-mixed",
  selectedSeriesId: null,
  detailEditionFilter: "all",
  looseFilter: "all",
  settingsTab: "indexers",
  seriesList: [],
  profiles: [],
  indexers: [],
  clients: [],
  settings: {},
  systemStatus: {},
};

const KIND_LABELS = {
  series: "Mix Series",
  compilation: "Compilation",
  artist: "Artist",
};

const ALL_QUALITIES = [
  "FLAC 24bit", "FLAC", "ALAC", "WAV",
  "MP3 320", "OGG 320", "MP3 V0", "AAC 256", "MP3 V2", "MP3",
];

/* --- Helpers --- */

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function jsStr(val) {
  return esc(JSON.stringify(String(val ?? "")));
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let size = bytes;
  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024;
    idx++;
  }
  return `${size.toFixed(idx >= 2 ? 1 : 0)} ${units[idx]}`;
}

function formatDurationMs(ms) {
  if (!ms) return "";
  return formatDurationSec(ms / 1000);
}

function formatDurationSec(sec) {
  if (!sec || sec <= 0) return "—";
  const totalSec = Math.round(sec);
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

async function api(path, options = {}) {
  const opts = {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  };
  const resp = await fetch(path, opts);
  if (!resp.ok) {
    let msg = `HTTP ${resp.status}`;
    try {
      const errData = await resp.json();
      msg = errData.detail || errData.message || msg;
    } catch (_) {}
    throw new Error(msg);
  }
  return resp.json();
}

function toast(message, type = "info") {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function openModal(title, subtitle, bodyHtml, footerHtml = "") {
  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-subtitle").textContent = subtitle || "";
  document.getElementById("modal-body").innerHTML = bodyHtml;
  document.getElementById("modal-footer").innerHTML = footerHtml;
  document.getElementById("modal-backdrop").classList.remove("hidden");
}

function closeModal() {
  document.getElementById("modal-backdrop").classList.add("hidden");
}

function setHeader(title, subtitle, actionsHtml = "") {
  document.getElementById("page-title").textContent = title;
  document.getElementById("page-subtitle").textContent = subtitle;
  document.getElementById("topbar-actions").innerHTML = actionsHtml;
}

/* --- Plexamp / SoundCloud-style Waveform Player + Album Queue + BPM --- */

const playerState = {
  queue: [],        // [{ file_path, label, format, bpm, camelot_key, is_transcode, start_sec }]
  index: -1,
  peaks: [],
  cueChapters: [],  // [{ number, artist, title, start_sec }]
  hoverRatio: null,
  isSeeking: false,
  bpm: null,
  camelotKey: "",
  musicalKey: "",
  energyScore: null,
  isTranscode: null,
  cutoffKhz: null,
  loudnessLufs: null,
  replaygainDb: null,
  truePeakDb: null,
  beatOffsetSec: null,
  mixInSec: null,
  mixOutSec: null,
  segments: [],
  downbeats: [],
  cueSource: "",
  aiAnalyzed: false,
  bpmLoading: false,
  requestSeq: 0,
  dspDrawerOpen: false,
  dspDrawerTab: "automix",
  queueDrawerOpen: false,
  djSuggestions: [],
  djSuggestionsSeedKey: "",
  djSuggestionsLoading: false,
  djSuggestAnchor: "current", // "current" | "tail"
  queueShowHistory: false,
  _dragQueueIdx: -1,
};
window.playerState = playerState;

function _getAudioEl() {
  if (window.CompilarrEngine) return window.CompilarrEngine.getActiveAudio();
  return document.getElementById("audio-player");
}

function playQueue(tracks, startIndex = 0) {
  const valid = (tracks || []).filter((t) => t && t.file_path);
  if (!valid.length) return;
  playerState.queue = valid;
  playerState.index = Math.max(0, Math.min(startIndex, valid.length - 1));
  playerState.djSuggestionsSeedKey = "";
  _loadCurrentQueueTrack();
  updatePlayerQueueButton();
  if (playerState.queueDrawerOpen) {
    renderQueueDrawer();
    refreshDjSuggestions(false);
  }
}

function playAudioPreview(filePath, label, format = "", bpm = null) {
  playQueue([{ file_path: filePath, label: label || filePath, format, bpm }], 0);
}

function playCueMixAt(filePath, mixLabel, startSec, cueChapters) {
  const audio = _getAudioEl();
  const current = playerState.queue[playerState.index];
  // If this exact continuous mix file is ALREADY loaded, jump instantaneously without re-buffering!
  if (current && current.file_path === filePath && audio && audio.src) {
    playerState.cueChapters = cueChapters || playerState.cueChapters;
    if (window.CompilarrEngine) {
      window.CompilarrEngine.ensureContext();
      window.CompilarrEngine.seekActive(Math.max(0, Number(startSec) || 0));
    } else {
      audio.currentTime = Math.max(0, Number(startSec) || 0);
    }
    audio.play().catch(() => {});
    _syncCueChapterTitle();
    drawWaveform();
    return;
  }
  playQueue(
    [{ file_path: filePath, label: mixLabel, format: "CUE Mix", bpm: null, start_sec: Number(startSec) || 0, cueChapters }],
    0
  );
}

function _getActiveCueChapterIndex(curSec) {
  const chs = playerState.cueChapters || [];
  if (!chs.length) return -1;
  let active = 0;
  for (let i = 0; i < chs.length; i++) {
    if (curSec >= (chs[i].start_sec || 0) - 0.15) active = i;
    else break;
  }
  return active;
}

function _syncCueChapterTitle() {
  const track = playerState.queue[playerState.index];
  const audio = _getAudioEl();
  if (!track || !audio) return;
  const chs = playerState.cueChapters || [];
  if (chs.length) {
    const idx = _getActiveCueChapterIndex(audio.currentTime || 0);
    const ch = chs[idx];
    if (ch) {
      document.getElementById("audio-bar-title").textContent =
        `[${ch.number}/${chs.length}] ${ch.artist} — ${ch.title}`;
      document.getElementById("player-queue-pos").textContent = `CUE ${idx + 1} / ${chs.length}`;
      document.getElementById("player-prev").disabled = idx <= 0 && (audio.currentTime || 0) <= 3;
      document.getElementById("player-next").disabled = idx >= chs.length - 1;
      _syncMediaSessionMetadata();
      return;
    }
  }
  document.getElementById("audio-bar-title").textContent = track.label || track.file_path;
  document.getElementById("player-queue-pos").textContent =
    playerState.queue.length > 1 ? `${playerState.index + 1} / ${playerState.queue.length}` : "";
  document.getElementById("player-prev").disabled = playerState.index <= 0;
  document.getElementById("player-next").disabled = playerState.index >= playerState.queue.length - 1;
  _syncMediaSessionMetadata();
}

let _lastMediaSessionKey = "";
let _lastMediaPosSyncTs = 0;

function _resolveAbsoluteUrl(url) {
  if (!url) return "";
  try {
    return new URL(url, window.location.origin).href;
  } catch (_) {
    return url;
  }
}

function _parseTrackArtistTitle(track) {
  let artist = (track.artist || "").trim();
  let title = (track.title || "").trim();
  if (!artist || !title) {
    const raw = (track.label || "").trim();
    const sep = raw.includes(" — ") ? " — " : (raw.includes(" - ") ? " - " : "");
    if (sep) {
      const idx = raw.indexOf(sep);
      if (!artist) artist = raw.slice(0, idx).trim();
      if (!title) title = raw.slice(idx + sep.length).trim();
    } else if (!title) {
      title = raw || (track.file_path || "").split(/[\\/]/).pop() || "Deckarr";
    }
  }
  return { artist: artist || "Deckarr", title: title || "Deckarr" };
}

function _syncMediaSessionMetadata(force = false) {
  if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
  const track = playerState.queue[playerState.index];
  if (!track) return;

  const audio = _getAudioEl();
  const chs = playerState.cueChapters || [];
  let artist = "";
  let title = "";
  let album = (track.album || "").trim();

  if (chs.length && audio) {
    const cIdx = _getActiveCueChapterIndex(audio.currentTime || 0);
    const ch = chs[cIdx];
    if (ch) {
      artist = (ch.artist || "").trim() || "Deckarr";
      title = (ch.title || "").trim() || track.label || "CUE Mix";
      album = track.label || album || "Deckarr CUE Mix";
    }
  }

  if (!title) {
    const parsed = _parseTrackArtistTitle(track);
    artist = parsed.artist;
    title = parsed.title;
  }

  if (!album) {
    const metaParts = [];
    if (playerState.bpm) metaParts.push(`${Math.round(playerState.bpm)} BPM`);
    if (playerState.camelotKey) metaParts.push(playerState.camelotKey);
    album = metaParts.length ? `Deckarr • ${metaParts.join(" • ")}` : "Deckarr";
  }

  const artwork = [];
  const primaryArt = track.cover_url
    ? _resolveAbsoluteUrl(track.cover_url)
    : (track.file_path ? _resolveAbsoluteUrl(`/api/audio/artwork?path=${encodeURIComponent(track.file_path)}`) : "");
  if (primaryArt) {
    artwork.push({ src: primaryArt, sizes: "512x512" });
  }
  artwork.push(
    { src: _resolveAbsoluteUrl("/static/icon-512.png"), sizes: "512x512", type: "image/png" },
    { src: _resolveAbsoluteUrl("/static/icon-192.png"), sizes: "192x192", type: "image/png" }
  );

  const key = `${artist}|${title}|${album}|${primaryArt}`;
  if (!force && key === _lastMediaSessionKey) return;
  _lastMediaSessionKey = key;

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist,
      album,
      artwork,
    });
  } catch (_) {}
}

function _syncMediaSessionPlaybackState() {
  if (!("mediaSession" in navigator)) return;
  const audio = _getAudioEl();
  try {
    if (!audio || !audio.src || document.getElementById("audio-bar")?.classList.contains("hidden")) {
      navigator.mediaSession.playbackState = "none";
    } else {
      navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
    }
  } catch (_) {}
}

function _syncMediaSessionPositionState(force = false) {
  if (!("mediaSession" in navigator) || typeof navigator.mediaSession.setPositionState !== "function") return;
  const now = Date.now();
  if (!force && now - _lastMediaPosSyncTs < 950) return;
  _lastMediaPosSyncTs = now;

  const audio = _getAudioEl();
  if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  try {
    const rate = Number.isFinite(audio.playbackRate) && audio.playbackRate > 0 ? audio.playbackRate : 1.0;
    const pos = Math.max(0, Math.min(audio.duration, Number(audio.currentTime) || 0));
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: rate,
      position: pos,
    });
  } catch (_) {}
}

async function _loadCurrentQueueTrack() {
  const track = playerState.queue[playerState.index];
  if (!track) return;

  const bar = document.getElementById("audio-bar");
  const audio = _getAudioEl();
  bar.classList.remove("hidden");

  playerState.cueChapters = track.cueChapters || [];
  const fmtEl = document.getElementById("player-format-badge");
  if (track.format) {
    fmtEl.textContent = track.format;
    fmtEl.style.display = "inline-block";
  } else {
    fmtEl.style.display = "none";
  }

  // Placeholder wave while fetching real high-res peaks + BPM + Key + ReplayGain + Beatgrid + Transcode
  playerState.peaks = _makePlaceholderWave(640);
  playerState.bpm = track.bpm || null;
  playerState.camelotKey = track.camelot_key || "";
  playerState.musicalKey = track.musical_key || "";
  playerState.energyScore = track.energy_score ?? null;
  playerState.isTranscode = track.is_transcode ?? null;
  playerState.cutoffKhz = null;
  playerState.loudnessLufs = track.loudness_lufs ?? null;
  playerState.replaygainDb = track.replaygain_db ?? null;
  playerState.truePeakDb = track.true_peak_db ?? null;
  playerState.beatOffsetSec = track.beat_offset_sec ?? null;
  playerState.mixInSec = track.mix_in_sec ?? null;
  playerState.mixOutSec = track.mix_out_sec ?? null;
  playerState.isMixedAlbum = Boolean(track.is_mixed_album);
  playerState.bpmLoading = true;
  document.querySelectorAll(".player-cue-in, .player-cue-out").forEach((el) => {
    el.style.display = playerState.isMixedAlbum ? "none" : "";
  });
  _updatePlayerAnalysisBadges();
  _syncCueChapterTitle();
  updatePlayerQueueButton();
  if (playerState.queueDrawerOpen) {
    playerState.djSuggestionsSeedKey = "";
    renderQueueDrawer();
  }
  drawWaveform();

  const desiredStart = Number(track.start_sec) || 0;
  const url = `/api/audio/preview?path=${encodeURIComponent(track.file_path)}`;
  if (window.CompilarrEngine) {
    window.CompilarrEngine.loadTrackImmediate(url, playerState.index, desiredStart, {
      bpm: track.bpm || null,
      loudness_lufs: track.loudness_lufs ?? null,
      replaygain_db: track.replaygain_db ?? null,
      true_peak_db: track.true_peak_db ?? null,
      beat_offset_sec: track.beat_offset_sec ?? null,
      mix_in_sec: track.mix_in_sec ?? null,
      mix_out_sec: track.mix_out_sec ?? null,
      is_mixed_album: Boolean(track.is_mixed_album),
    });
    if (window.CompilarrEngine.isRecording()) {
      window.CompilarrEngine.logRecordedTrack(track);
    }
  } else {
    audio.src = url;
    if (desiredStart > 0) {
      const seekOnce = () => {
        audio.currentTime = desiredStart;
        audio.removeEventListener("loadedmetadata", seekOnce);
        _syncCueChapterTitle();
      };
      audio.addEventListener("loadedmetadata", seekOnce);
    }
    audio.play().catch(() => {});
  }
  _updatePlayButton();

  const mySeq = ++playerState.requestSeq;

  // Fetch CUE chapters if not passed upfront (supports playing any continuous mix from anywhere!)
  if (!playerState.cueChapters.length) {
    api(`/api/audio/cue?path=${encodeURIComponent(track.file_path)}`)
      .then((cueData) => {
        if (mySeq !== playerState.requestSeq) return;
        if (cueData && cueData.has_cue && Array.isArray(cueData.tracks)) {
          playerState.cueChapters = cueData.tracks;
          _syncCueChapterTitle();
          drawWaveform();
        }
      })
      .catch(() => {});
  }

  // Fetch real 640-pt waveform peaks + BPM + Beatgrid + Mix-In/Out + ReplayGain + Camelot Key + Fake-FLAC check
  try {
    const data = await api(`/api/audio/analyze?path=${encodeURIComponent(track.file_path)}`);
    if (mySeq !== playerState.requestSeq) return;
    if (Array.isArray(data.peaks) && data.peaks.length) {
      playerState.peaks = data.peaks;
    }
    playerState.bpm = data.bpm;
    playerState.camelotKey = data.camelot_key || "";
    playerState.musicalKey = data.musical_key || "";
    playerState.energyScore = data.energy_score ?? null;
    playerState.isTranscode = data.is_transcode ?? null;
    playerState.cutoffKhz = data.cutoff_khz ?? null;
    playerState.loudnessLufs = data.loudness_lufs ?? null;
    playerState.replaygainDb = data.replaygain_db ?? null;
    playerState.truePeakDb = data.true_peak_db ?? null;
    playerState.beatOffsetSec = data.beat_offset_sec ?? null;
    playerState.mixInSec = data.mix_in_sec ?? null;
    playerState.mixOutSec = data.mix_out_sec ?? null;
    playerState.segments = Array.isArray(data.segments) ? data.segments : [];
    playerState.downbeats = Array.isArray(data.downbeats) ? data.downbeats : [];
    playerState.cueSource = data.cue_source || "heuristic";
    playerState.aiAnalyzed = Boolean(data.ai_analyzed);
    track.bpm = data.bpm;
    track.camelot_key = data.camelot_key || "";
    track.energy_score = data.energy_score ?? null;
    track.is_transcode = data.is_transcode ?? null;
    track.replaygain_db = data.replaygain_db ?? null;
    track.loudness_lufs = data.loudness_lufs ?? null;
    track.beat_offset_sec = data.beat_offset_sec ?? null;
    track.mix_in_sec = data.mix_in_sec ?? null;
    track.mix_out_sec = data.mix_out_sec ?? null;
    track.segments = playerState.segments;
    track.downbeats = playerState.downbeats;
    track.cue_source = playerState.cueSource;
    track.ai_analyzed = playerState.aiAnalyzed;
    playerState.bpmLoading = false;
    if (window.CompilarrEngine) {
      window.CompilarrEngine.setActiveTrackMeta(data);
    }
    _updatePlayerAnalysisBadges();
    _syncMediaSessionMetadata();
    updatePlayerQueueButton();
    if (playerState.dspDrawerOpen) renderDspDrawer();
    if (playerState.queueDrawerOpen) {
      renderQueueDrawer();
      refreshDjSuggestions(false);
    }
    drawWaveform();

    // Update visible BPM / Key / Transcode cells in open Album Drawer
    document.querySelectorAll(`[data-bpm-path]`).forEach((cell) => {
      if (cell.dataset.bpmPath === track.file_path) {
        const parts = [];
        if (data.bpm) parts.push(`<span class="badge badge-downloading">${esc(data.bpm)}</span>`);
        if (data.camelot_key) parts.push(`<span class="badge badge-unmixed" title="${esc(data.musical_key || "")}">${esc(data.camelot_key)}</span>`);
        if (data.energy_score) parts.push(renderEnergyBadge(data.energy_score));
        if (parts.length) cell.innerHTML = parts.join(" ");
      }
    });
  } catch (err) {
    if (mySeq !== playerState.requestSeq) return;
    playerState.bpmLoading = false;
    _updatePlayerAnalysisBadges();
  }
}

function _energyClass(score) {
  const n = Number(score);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n <= 3) return "e-low";
  if (n <= 5) return "e-warm";
  if (n <= 7) return "e-mid";
  if (n <= 9) return "e-high";
  return "e-max";
}

function _energyTitle(score) {
  const n = Number(score);
  if (n <= 3) return `Energy ${n}/10 — Chill / Ambient / Afterhours`;
  if (n <= 5) return `Energy ${n}/10 — Warm-Up / Deep Groove`;
  if (n <= 7) return `Energy ${n}/10 — Driving Progressive / Club`;
  if (n <= 9) return `Energy ${n}/10 — Peak-Time / Uplifting`;
  return `Energy ${n}/10 — Full-Throttle Peak Banger`;
}

function renderEnergyBadge(score, compact = false) {
  const n = Number(score);
  if (!Number.isFinite(n) || n < 1 || n > 10) return "";
  const style = compact ? ` style="font-size:0.65rem;padding:1px 5px;"` : "";
  return `<span class="badge badge-energy ${_energyClass(n)}"${style} title="${esc(_energyTitle(n))}">&#9889; E${n}</span>`;
}

function _getActiveSetArc() {
  return (window.CompilarrEngine && window.CompilarrEngine.settings && window.CompilarrEngine.settings.setArc) || "auto";
}

function setDjSetArc(arc) {
  if (window.CompilarrEngine) {
    window.CompilarrEngine.updateSettings({ setArc: arc || "auto" });
  }
  const sel = document.getElementById("queue-arc-select");
  if (sel) sel.value = arc || "auto";
  playerState.djSuggestionsSeedKey = "";
  if (playerState.dspDrawerOpen) renderDspDrawer();
  if (playerState.queueDrawerOpen) {
    renderQueueDrawer();
    refreshDjSuggestions(false);
  }
}

function _updatePlayerAnalysisBadges() {
  const bpmEl = document.getElementById("player-bpm-badge");
  const keyEl = document.getElementById("player-key-badge");
  const energyEl = document.getElementById("player-energy-badge");
  const trEl = document.getElementById("player-transcode-badge");

  if (bpmEl) {
    if (playerState.bpm) {
      bpmEl.textContent = `${playerState.bpm} BPM`;
      bpmEl.className = "badge badge-downloading";
    } else if (playerState.bpmLoading) {
      bpmEl.textContent = "Analyzing...";
      bpmEl.className = "badge badge-unmonitored";
    } else {
      bpmEl.textContent = "— BPM";
      bpmEl.className = "badge badge-unmonitored";
    }
  }

  if (keyEl) {
    if (playerState.camelotKey) {
      keyEl.textContent = playerState.camelotKey;
      keyEl.title = playerState.musicalKey || playerState.camelotKey;
      keyEl.style.display = "inline-flex";
    } else {
      keyEl.style.display = "none";
    }
  }

  if (energyEl) {
    const e = Number(playerState.energyScore);
    if (Number.isFinite(e) && e >= 1 && e <= 10) {
      energyEl.textContent = `⚡ E${e}`;
      energyEl.className = `badge badge-energy ${_energyClass(e)}`;
      energyEl.title = _energyTitle(e);
      energyEl.style.display = "inline-flex";
    } else {
      energyEl.style.display = "none";
    }
  }

  if (trEl) {
    if (playerState.isTranscode === true) {
      trEl.textContent = `⚠ Transcode (${playerState.cutoffKhz || 16}kHz)`;
      trEl.className = "badge badge-failed";
      trEl.style.display = "inline-flex";
    } else if (playerState.isTranscode === false) {
      trEl.textContent = "✓ True Lossless";
      trEl.className = "badge badge-imported";
      trEl.style.display = "inline-flex";
    } else {
      trEl.style.display = "none";
    }
  }
}

function _updatePlayButton() {
  const audio = _getAudioEl();
  const btn = document.getElementById("player-play");
  if (!btn || !audio) return;
  btn.innerHTML = audio.paused ? "&#9654;" : "&#10074;&#10074;";
  _syncMediaSessionPlaybackState();
  _syncMediaSessionPositionState(true);
}

function _makePlaceholderWave(count) {
  const arr = [];
  for (let i = 0; i < count; i++) {
    arr.push(0.18 + 0.14 * Math.abs(Math.sin(i * 0.25)));
  }
  return arr;
}

const _DJ_STYLE_LABELS = {
  bass_swap: "🎛 BASS-SWAP",
  echo_out: "🌊 ECHO OUT",
  filter_blend: "🎚 FILTER BLEND",
  drop_swap: "⚡ DROP-SWAP",
  wash: "✨ REVERB WASH",
  crossfade: "🔀 CROSSFADE",
  smart: "🧠 AUTO-MIX",
};

function _drawTrackSenseCanvas(canvas, wrap, opts) {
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

  const cs = getComputedStyle(document.documentElement);
  const waveBg = cs.getPropertyValue("--wave-bg").trim() || "rgba(11, 15, 23, 0.55)";
  const waveUnplayed = cs.getPropertyValue("--wave-unplayed").trim() || "rgba(230, 237, 247, 0.52)";
  const waveHover = cs.getPropertyValue("--wave-hover").trim() || "rgba(34, 211, 238, 0.58)";
  const accent1 = cs.getPropertyValue("--accent").trim() || "#22d3ee";
  const accent2 = cs.getPropertyValue("--accent-2").trim() || "#818cf8";
  const warnCol = cs.getPropertyValue("--warn").trim() || "#fbbf24";

  const segPalette = {
    intro:     { label: "Intro",   wave: "#0ea5e9", bright: "#38bdf8", bg: "rgba(14, 165, 233, 0.13)", hdr: "rgba(14, 165, 233, 0.24)", activeHdr: "rgba(14, 165, 233, 0.78)", text: "#7dd3fc" },
    outro:     { label: "Outro",   wave: "#0284c7", bright: "#38bdf8", bg: "rgba(2, 132, 199, 0.14)",  hdr: "rgba(2, 132, 199, 0.25)",  activeHdr: "rgba(2, 132, 199, 0.78)",  text: "#7dd3fc" },
    verse:     { label: "Groove",  wave: "#0d9488", bright: "#2dd4bf", bg: "rgba(13, 148, 136, 0.13)", hdr: "rgba(13, 148, 136, 0.24)", activeHdr: "rgba(13, 148, 136, 0.78)", text: "#5eead4" },
    groove:    { label: "Groove",  wave: "#0d9488", bright: "#2dd4bf", bg: "rgba(13, 148, 136, 0.13)", hdr: "rgba(13, 148, 136, 0.24)", activeHdr: "rgba(13, 148, 136, 0.78)", text: "#5eead4" },
    chorus:    { label: "Drop",    wave: "#7c3aed", bright: "#a78bfa", bg: "rgba(124, 58, 237, 0.15)", hdr: "rgba(124, 58, 237, 0.28)", activeHdr: "rgba(124, 58, 237, 0.82)", text: "#c4b5fd" },
    inst:      { label: "Drop",    wave: "#7c3aed", bright: "#a78bfa", bg: "rgba(124, 58, 237, 0.14)", hdr: "rgba(124, 58, 237, 0.26)", activeHdr: "rgba(124, 58, 237, 0.80)", text: "#c4b5fd" },
    drop:      { label: "Drop",    wave: "#7c3aed", bright: "#a78bfa", bg: "rgba(124, 58, 237, 0.15)", hdr: "rgba(124, 58, 237, 0.28)", activeHdr: "rgba(124, 58, 237, 0.82)", text: "#c4b5fd" },
    bridge:    { label: "Buildup", wave: "#d97706", bright: "#fbbf24", bg: "rgba(217, 119, 6, 0.15)",  hdr: "rgba(217, 119, 6, 0.28)",  activeHdr: "rgba(217, 119, 6, 0.82)",  text: "#fcd34d" },
    solo:      { label: "Buildup", wave: "#ea580c", bright: "#fb923c", bg: "rgba(234, 88, 12, 0.15)",  hdr: "rgba(234, 88, 12, 0.28)",  activeHdr: "rgba(234, 88, 12, 0.82)",  text: "#fdba74" },
    buildup:   { label: "Buildup", wave: "#d97706", bright: "#fbbf24", bg: "rgba(217, 119, 6, 0.15)",  hdr: "rgba(217, 119, 6, 0.28)",  activeHdr: "rgba(217, 119, 6, 0.82)",  text: "#fcd34d" },
    break:     { label: "Break",   wave: "#64748b", bright: "#cbd5e1", bg: "rgba(100, 116, 139, 0.13)", hdr: "rgba(100, 116, 139, 0.24)", activeHdr: "rgba(100, 116, 139, 0.75)", text: "#cbd5e1" },
    breakdown: { label: "Break",   wave: "#64748b", bright: "#cbd5e1", bg: "rgba(100, 116, 139, 0.13)", hdr: "rgba(100, 116, 139, 0.24)", activeHdr: "rgba(100, 116, 139, 0.75)", text: "#cbd5e1" },
  };

  const dur = opts.dur > 0 ? opts.dur : 0;
  const curSec = Math.max(0, Number(opts.curSec) || 0);
  const progress = dur > 0 ? Math.min(1, Math.max(0, curSec / dur)) : 0;
  const cueChapters = Array.isArray(opts.cueChapters) ? opts.cueChapters : [];
  const rawDbs = Array.isArray(opts.downbeats)
    ? opts.downbeats.filter((t) => typeof t === "number" && t >= 0 && t <= dur)
    : [];
  let bassDbs = rawDbs;
  if (bassDbs.length < 4 && dur > 0 && Number(opts.bpm) >= 65 && Number(opts.bpm) <= 200) {
    const barSec = 240.0 / Number(opts.bpm);
    const off = Number(opts.beatOffsetSec) || 0;
    bassDbs = [];
    for (let t = off; t < dur; t += barSec) {
      if (t >= 0) bassDbs.push(t);
    }
  }
  const rawSegs = Array.isArray(opts.segments) ? opts.segments : [];
  let segs = dur > 0 ? rawSegs.filter((s) => s && s.end > s.start && segPalette[(s.label || "").toLowerCase()]) : [];
  if (segs.length && bassDbs.length >= 2) {
    const barEst = (bassDbs[bassDbs.length - 1] - bassDbs[0]) / Math.max(1, bassDbs.length - 1);
    const maxSnap = Math.min(1.35, Math.max(0.45, barEst * 0.55));
    const snapped = segs.map((s) => ({ start: Number(s.start), end: Number(s.end), label: String(s.label).toLowerCase() }));
    for (let idx = 0; idx < snapped.length; idx++) {
      const seg = snapped[idx];
      if (idx > 0 || seg.start > 0.35) {
        let best = seg.start;
        let bestDist = Infinity;
        for (let i = 0; i < bassDbs.length; i++) {
          const d = Math.abs(bassDbs[i] - seg.start);
          if (d < bestDist) {
            bestDist = d;
            best = bassDbs[i];
          }
        }
        if (bestDist <= maxSnap) {
          seg.start = best;
          if (idx > 0) snapped[idx - 1].end = best;
        }
      }
    }
    segs = snapped.filter((s) => s.end > s.start + 0.05);
  }
  const hasTrackSense = segs.length > 0 && !cueChapters.length;

  const phraseFlags = new Array(bassDbs.length).fill(false);
  if (bassDbs.length > 0) {
    if (!hasTrackSense) {
      for (let i = 0; i < bassDbs.length; i++) phraseFlags[i] = (i % 4) === 0;
    } else {
      const segOfDb = new Array(bassDbs.length).fill(0);
      let sIdx = 0;
      for (let i = 0; i < bassDbs.length; i++) {
        const t = bassDbs[i];
        while (sIdx < segs.length - 1 && t >= segs[sIdx + 1].start - 0.08) sIdx++;
        segOfDb[i] = sIdx;
      }
      const firstDbOfSeg = new Map();
      for (let i = 0; i < bassDbs.length; i++) {
        if (!firstDbOfSeg.has(segOfDb[i])) firstDbOfSeg.set(segOfDb[i], i);
      }
      const secondSegStart = firstDbOfSeg.has(1) ? firstDbOfSeg.get(1) : null;
      for (let i = 0; i < bassDbs.length; i++) {
        const s = segOfDb[i];
        if (s === 0 && secondSegStart !== null) {
          phraseFlags[i] = ((secondSegStart - i) % 4) === 0;
        } else {
          const startIdx = firstDbOfSeg.get(s) ?? 0;
          phraseFlags[i] = ((i - startIdx) % 4) === 0;
        }
      }
    }
  }
  const pxAt = (sec) => Math.round((sec / dur) * w);

  ctx.fillStyle = hasTrackSense ? "#0b0f17" : waveBg;
  ctx.fillRect(0, 0, w, h);

  const headerH = hasTrackSense ? (h <= 62 ? 15 : 16) : 0;
  const waveTop = headerH;
  const waveH = h - headerH;
  const midY = waveTop + waveH / 2;
  const maxHalfH = waveH / 2 - 3;

  let activeSeg = null;
  if (hasTrackSense) {
    for (const seg of segs) {
      const p = segPalette[seg.label];
      const sx = pxAt(seg.start);
      const ex = pxAt(seg.end);
      const sw = Math.max(1, ex - sx);
      const isAct = curSec >= seg.start && curSec < seg.end;
      if (isAct) activeSeg = seg;

      ctx.fillStyle = p.bg;
      ctx.fillRect(sx, waveTop, sw, waveH);

      ctx.fillStyle = isAct ? p.activeHdr : p.hdr;
      ctx.fillRect(sx, 0, sw, headerH);

      if (sx > 0) {
        ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
        ctx.fillRect(sx - 0.5, 0, 1, h);
      }
    }
    ctx.fillStyle = "rgba(255, 255, 255, 0.12)";
    ctx.fillRect(0, headerH - 0.5, w, 1);
  }

  // Highlight active DJ Transition Zone on waveform
  const tz = opts.transitionZone;
  if (tz && dur > 0 && tz.endSec > tz.startSec) {
    const zx1 = Math.max(0, Math.min(w, pxAt(tz.startSec)));
    const zx2 = Math.max(zx1 + 2, Math.min(w, pxAt(tz.endSec)));
    ctx.fillStyle = tz.bassSwapped ? "rgba(52, 211, 153, 0.14)" : "rgba(251, 191, 36, 0.13)";
    ctx.fillRect(zx1, waveTop, zx2 - zx1, waveH);
    ctx.strokeStyle = tz.bassSwapped ? "rgba(52, 211, 153, 0.45)" : "rgba(251, 191, 36, 0.45)";
    ctx.lineWidth = 1;
    ctx.strokeRect(zx1 + 0.5, waveTop + 0.5, Math.max(1, zx2 - zx1 - 1), waveH - 1);
  }

  const peaks = Array.isArray(opts.peaks) && opts.peaks.length ? opts.peaks : _makePlaceholderWave(640);
  const barCount = peaks.length;
  const step = w / barCount;
  const barW = Math.max(0.85, step - 0.25);

  const playedGrad = ctx.createLinearGradient(0, 0, w, 0);
  playedGrad.addColorStop(0, accent1);
  playedGrad.addColorStop(1, accent2);

  let segCursor = 0;
  for (let i = 0; i < barCount; i++) {
    const ratio = (i + 0.5) / barCount;
    const amp = peaks[i];
    const x = i * step;
    const halfH = Math.max(1.2, amp * maxHalfH);
    const isPlayed = ratio <= progress;
    const hoverRatio = opts.hoverRatio ?? null;
    const isHoverPreview =
      hoverRatio !== null &&
      ((ratio <= hoverRatio && ratio > progress) || (ratio >= hoverRatio && ratio < progress));

    if (hasTrackSense) {
      const barSec = ratio * dur;
      while (segCursor < segs.length - 1 && segs[segCursor].end < barSec) segCursor++;
      const curS = segs[segCursor];
      const pal = curS && barSec >= curS.start && barSec <= curS.end ? segPalette[curS.label] : null;
      if (pal) {
        ctx.fillStyle = isPlayed || isHoverPreview ? pal.bright : pal.wave;
        ctx.globalAlpha = isPlayed ? 0.98 : isHoverPreview ? 0.85 : 0.72;
        ctx.fillRect(x, midY - halfH, barW, halfH * 2);
        ctx.fillStyle = "#ffffff";
        ctx.globalAlpha = isPlayed ? 0.26 : 0.12;
        ctx.fillRect(x, midY - halfH * 0.34, barW, halfH * 0.68);
        ctx.globalAlpha = 1.0;
        continue;
      }
    }

    if (isPlayed) ctx.fillStyle = playedGrad;
    else if (isHoverPreview) ctx.fillStyle = waveHover;
    else ctx.fillStyle = waveUnplayed;
    ctx.fillRect(x, midY - halfH, barW, halfH * 2);
  }

  // Phrase-aligned Bar-1 downbeat gridlines
  if (!cueChapters.length && bassDbs.length >= 2 && dur > 0) {
    const pxPerBar = (w / dur) * ((bassDbs[bassDbs.length - 1] - bassDbs[0]) / Math.max(1, bassDbs.length - 1));
    const drawEveryBar = pxPerBar >= 5.5;
    for (let i = 0; i < bassDbs.length; i++) {
      const isPhrase = phraseFlags[i];
      if (!isPhrase && !drawEveryBar) continue;
      const bx = pxAt(bassDbs[i]);
      if (bx <= 1 || bx >= w - 1) continue;
      ctx.fillStyle = isPhrase ? "rgba(255, 255, 255, 0.50)" : "rgba(255, 255, 255, 0.18)";
      ctx.fillRect(bx - 0.5, waveTop, isPhrase ? 1.15 : 0.85, waveH);
    }
  }

  // TrackSense section labels + Active Section Frame
  if (hasTrackSense) {
    ctx.font = "600 9.5px system-ui, -apple-system, sans-serif";
    for (const seg of segs) {
      const p = segPalette[seg.label];
      const sx = pxAt(seg.start);
      const ex = pxAt(seg.end);
      const sw = ex - sx;
      const isAct = seg === activeSeg;

      if (isAct && sw > 4) {
        ctx.strokeStyle = p.bright;
        ctx.lineWidth = 1.25;
        ctx.strokeRect(sx + 0.5, 0.5, Math.max(1, sw - 1), h - 1);
      }

      if (sw >= 26) {
        let lbl = `» ${p.label}`;
        if (isAct && bassDbs.length >= 4) {
          const barsLeft = bassDbs.filter((d) => d > curSec && d <= seg.end + 0.15).length;
          if (barsLeft > 0 && sw >= 64) lbl += ` • ${barsLeft}b`;
        }
        ctx.save();
        ctx.beginPath();
        ctx.rect(sx + 2, 0, Math.max(0, sw - 4), headerH);
        ctx.clip();
        ctx.fillStyle = isAct ? "#ffffff" : p.text;
        ctx.fillText(lbl, sx + 4, headerH - 4.5);
        ctx.restore();
      }
    }
  }

  // CUE chapters OR DJ IN/OUT cues
  if (cueChapters.length && dur > 0) {
    ctx.fillStyle = warnCol;
    for (const ch of cueChapters) {
      if (!ch.start_sec || ch.start_sec <= 0) continue;
      const cx = pxAt(ch.start_sec);
      if (cx > 0 && cx < w) ctx.fillRect(cx - 0.5, 0, 1, h);
    }
  } else if (opts.showCues && !opts.isMixedAlbum && dur > 0) {
    ctx.font = "bold 8.5px system-ui, sans-serif";
    const flagY = hasTrackSense ? headerH + 2 : 3.5;
    if (typeof opts.mixInSec === "number" && opts.mixInSec >= 0) {
      const ix = Math.max(1, pxAt(opts.mixInSec));
      ctx.fillStyle = "rgba(52, 211, 153, 0.95)";
      ctx.fillRect(ix - 0.75, waveTop, 1.5, waveH);
      ctx.fillRect(ix, flagY, 15, 11);
      ctx.fillStyle = "#04120c";
      ctx.fillText("IN", ix + 2.5, flagY + 8.5);
    }
    if (typeof opts.mixOutSec === "number" && opts.mixOutSec > 10 && opts.mixOutSec < dur) {
      const ox = pxAt(opts.mixOutSec);
      ctx.fillStyle = "rgba(244, 114, 182, 0.95)";
      ctx.fillRect(ox - 0.75, waveTop, 1.5, waveH);
      const bx = Math.max(0, ox - 23);
      ctx.fillRect(bx, flagY, 23, 11);
      ctx.fillStyle = "#190612";
      ctx.fillText("OUT", bx + 2, flagY + 8.5);
    }
  }

  // Bar-1 Bass-Drop vertical marker inside active Transition Zone
  if (tz && tz.bassSwap && typeof tz.swapTrackSec === "number" && dur > 0 && tz.swapTrackSec > 0 && tz.swapTrackSec < dur) {
    const sx = pxAt(tz.swapTrackSec);
    const col = tz.bassSwapped ? "#34d399" : "#fbbf24";
    ctx.fillStyle = col;
    ctx.fillRect(sx - 1, waveTop, 2, waveH);
    const pillW = 36;
    const pillX = Math.max(2, Math.min(w - pillW - 2, sx - pillW / 2));
    const pillY = h - 13;
    ctx.fillStyle = tz.bassSwapped ? "rgba(52, 211, 153, 0.95)" : "rgba(251, 191, 36, 0.95)";
    ctx.fillRect(pillX, pillY, pillW, 11);
    ctx.font = "bold 7.5px system-ui, sans-serif";
    ctx.fillStyle = "#08101c";
    ctx.fillText("SWAP", pillX + 6, pillY + 8.5);
  }

  // Subtle Deck A / Deck B pill badge in bottom-left corner when stacked dual-deck is active
  if (opts.deckBadge) {
    const badgeY = h - 14;
    ctx.fillStyle = opts.deckBadge === "A" ? "rgba(14, 165, 233, 0.88)" : "rgba(139, 92, 246, 0.9)";
    ctx.fillRect(4, badgeY, 42, 12);
    ctx.font = "bold 8px system-ui, sans-serif";
    ctx.fillStyle = "#ffffff";
    ctx.fillText(`DECK ${opts.deckBadge}`, 8, badgeY + 9);
  }

  // Crisp current playhead line
  if (progress > 0) {
    const px = progress * w;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(px - 0.75, 0, 1.5, h);
  }

  // Hover cursor line
  if (opts.hoverRatio !== null && opts.hoverRatio !== undefined) {
    const hx = opts.hoverRatio * w;
    ctx.fillStyle = "rgba(34, 211, 238, 0.85)";
    ctx.fillRect(hx - 0.5, 0, 1, h);
  }
}

function drawWaveform(visOverride = undefined) {
  const canvas = document.getElementById("waveform-canvas");
  const wrap = document.getElementById("waveform-wrap");
  const audio = _getAudioEl();
  if (!canvas || !wrap) return;

  const vis =
    visOverride !== undefined
      ? visOverride
      : window.CompilarrEngine && typeof window.CompilarrEngine.getTransitionVisualState === "function"
        ? window.CompilarrEngine.getTransitionVisualState()
        : null;

  const dur = audio && audio.duration > 0 ? audio.duration : 0;
  const curSec = audio ? audio.currentTime || 0 : 0;
  const showCues =
    Boolean(window.CompilarrEngine && window.CompilarrEngine.settings.mode === "automix" && window.CompilarrEngine.settings.smartCues);

  const transitionZone =
    vis && vis.active && vis.phase === "mixing"
      ? {
          startSec: vis.mixStartA,
          endSec: vis.mixEndA,
          swapTrackSec: vis.mixStartA + vis.swapSec * (vis.rateA || 1.0),
          bassSwap: vis.bassSwap,
          bassSwapped: vis.bassSwapped,
        }
      : null;

  _drawTrackSenseCanvas(canvas, wrap, {
    dur,
    curSec,
    peaks: playerState.peaks,
    segments: playerState.segments,
    downbeats: playerState.downbeats,
    bpm: playerState.bpm,
    beatOffsetSec: playerState.beatOffsetSec,
    cueChapters: playerState.cueChapters,
    mixInSec: playerState.mixInSec,
    mixOutSec: playerState.mixOutSec,
    isMixedAlbum: playerState.isMixedAlbum,
    showCues,
    hoverRatio: playerState.hoverRatio,
    transitionZone,
    deckBadge: vis && vis.active ? "A" : "",
  });
}

function drawDeckBWaveform(vis) {
  const canvas = document.getElementById("waveform-b-canvas");
  const wrap = document.getElementById("waveform-b-wrap");
  if (!canvas || !wrap || !vis || !vis.deckB) return;

  const meta = vis.deckB.meta || {};
  const dur = vis.deckB.durSec > 0 ? vis.deckB.durSec : Number(meta.duration_sec) || 0;
  const curSec = vis.deckB.posSec || 0;
  const curEl = document.getElementById("player-b-time-cur");
  const totEl = document.getElementById("player-b-time-tot");
  if (curEl) curEl.textContent = formatDurationSec(curSec);
  if (totEl) totEl.textContent = formatDurationSec(dur);

  const transitionZone =
    vis.phase === "mixing"
      ? {
          startSec: vis.mixStartB,
          endSec: vis.mixEndB,
          swapTrackSec: vis.mixStartB + vis.swapSec * (vis.rateB || 1.0),
          bassSwap: vis.bassSwap,
          bassSwapped: vis.bassSwapped,
        }
      : null;

  _drawTrackSenseCanvas(canvas, wrap, {
    dur,
    curSec,
    peaks: Array.isArray(meta.peaks) ? meta.peaks : [],
    segments: Array.isArray(meta.segments) ? meta.segments : [],
    downbeats: Array.isArray(meta.downbeats) ? meta.downbeats : [],
    bpm: meta.bpm || null,
    beatOffsetSec: meta.beat_offset_sec || 0,
    cueChapters: [],
    mixInSec: meta.mix_in_sec ?? null,
    mixOutSec: meta.mix_out_sec ?? null,
    isMixedAlbum: Boolean(meta.is_mixed_album),
    showCues: true,
    hoverRatio: null,
    transitionZone,
    deckBadge: "B",
  });
}

function updateDualDeckTransitionUI(vis) {
  const box = document.getElementById("dj-stacked-deck-b");
  if (!box) return;

  if (!vis || !vis.active) {
    if (!box.classList.contains("hidden")) {
      box.classList.add("hidden");
      document.body.classList.remove("dj-mixing-active");
      drawWaveform(null);
    }
    return;
  }

  if (box.classList.contains("hidden")) {
    box.classList.remove("hidden");
    document.body.classList.add("dj-mixing-active");
  }

  // Update Automation Strip
  const stylePill = document.getElementById("dj-auto-style-pill");
  const nextTitle = document.getElementById("dj-auto-next-title");
  const nextMeta = document.getElementById("dj-auto-next-meta");
  const progEl = document.getElementById("dj-auto-progress");
  const tickEl = document.getElementById("dj-auto-swap-tick");
  const countEl = document.getElementById("dj-auto-countdown");

  if (stylePill) {
    stylePill.textContent = vis.bassSwapped ? "🔥 BASS DROPPED" : (_DJ_STYLE_LABELS[vis.style] || "🎛 DJ MIX");
    stylePill.classList.toggle("swapped", Boolean(vis.bassSwapped));
  }
  const metaB = vis.deckB?.meta || {};
  if (nextTitle) nextTitle.textContent = `→ ${vis.deckB?.label || "Deck B"}`;
  if (nextMeta) {
    const parts = [];
    if (metaB.bpm) parts.push(`${Math.round(metaB.bpm)} BPM`);
    if (metaB.camelot_key) parts.push(metaB.camelot_key);
    nextMeta.textContent = parts.join(" • ");
  }
  if (progEl) {
    progEl.style.width = `${(vis.progress * 100).toFixed(1)}%`;
    progEl.classList.toggle("swapped", Boolean(vis.bassSwapped));
  }
  if (tickEl) {
    tickEl.style.display = vis.bassSwap ? "" : "none";
    tickEl.style.left = `${(Math.max(0.05, Math.min(0.95, vis.swapFrac || 0.5)) * 100).toFixed(1)}%`;
    tickEl.classList.toggle("swapped", Boolean(vis.bassSwapped));
  }
  if (countEl) {
    if (vis.phase === "presync") {
      countEl.textContent = "Locking Grid...";
      countEl.classList.remove("swapped");
    } else if (vis.bassSwap && !vis.bassSwapped) {
      const remSwap = Math.max(0, vis.swapSec - vis.elapsedSec);
      countEl.textContent = `Swap in ${remSwap.toFixed(1)}s`;
      countEl.classList.remove("swapped");
    } else {
      const remEnd = Math.max(0, vis.durationSec - vis.elapsedSec);
      countEl.textContent = `End in ${remEnd.toFixed(1)}s`;
      countEl.classList.toggle("swapped", Boolean(vis.bassSwapped));
    }
  }

  // Live EQ / Fader / FX Automation Meters
  const a = vis.automation || {};
  const setPct = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.style.width = `${Math.round(Math.max(0, Math.min(1, v || 0)) * 100)}%`;
  };
  setPct("dj-m-vol-a", a.gainA);
  setPct("dj-m-bass-a", a.bassA);
  setPct("dj-m-vol-b", a.gainB);
  setPct("dj-m-bass-b", a.bassB);

  const fxA = document.getElementById("dj-fx-a");
  if (fxA) {
    if (a.echoA > 0.08) {
      fxA.textContent = `ECHO ${Math.round(a.echoA * 100)}%`;
      fxA.classList.remove("hidden");
    } else if (a.reverbA > 0.08) {
      fxA.textContent = `REV ${Math.round(a.reverbA * 100)}%`;
      fxA.classList.remove("hidden");
    } else if (a.hpfA > 85) {
      fxA.textContent = `HPF ${a.hpfA >= 1000 ? `${(a.hpfA / 1000).toFixed(1)}k` : `${Math.round(a.hpfA)}`}`;
      fxA.classList.remove("hidden");
    } else {
      fxA.classList.add("hidden");
    }
  }
  const fxB = document.getElementById("dj-fx-b");
  if (fxB) {
    if (a.lpfB < 16000) {
      fxB.textContent = `LPF ${(a.lpfB / 1000).toFixed(1)}k`;
      fxB.classList.remove("hidden");
    } else {
      fxB.classList.add("hidden");
    }
  }

  // Paint both Deck A and Deck B waveforms smoothly at 60 FPS!
  drawWaveform(vis);
  drawDeckBWaveform(vis);
}

function initWaveformPlayerEvents() {
  const deckEls = [document.getElementById("audio-player"), document.getElementById("audio-player-b")].filter(Boolean);
  const wrap = document.getElementById("waveform-wrap");
  const tooltip = document.getElementById("waveform-tooltip");
  if (!deckEls.length || !wrap) return;

  const engine = window.CompilarrEngine;
  if (engine) {
    engine.attachVisualizerCanvas(document.getElementById("dsp-spectrum-canvas"));
    engine.onPlaybackState = _updatePlayButton;
    engine.onTransitionStatus = (msg) => {
      const el = document.getElementById("player-mix-status");
      if (!el) return;
      if (msg) {
        el.textContent = msg;
        el.classList.remove("hidden");
      } else {
        el.textContent = "";
        el.classList.add("hidden");
      }
    };
    engine.onTransitionFrame = (vis) => {
      updateDualDeckTransitionUI(vis);
    };
    engine.onRecordingState = (rec) => {
      _updateRecordingButtonUI(rec);
    };
    engine.onRequestNextMeta = async () => {
      let nextIdx = playerState.index + 1;
      if (nextIdx >= playerState.queue.length) {
        if (engine.settings.autoDj || engine.settings.mode === "automix") {
          const picked = await _fetchAutoDjNextTrack();
          if (picked) {
            playerState.queue.push(picked);
            nextIdx = playerState.queue.length - 1;
            _syncCueChapterTitle();
            updatePlayerQueueButton();
            if (playerState.queueDrawerOpen) renderQueueDrawer();
          } else {
            return null;
          }
        } else {
          return null;
        }
      }
      const nextTrack = playerState.queue[nextIdx];
      if (!nextTrack || !nextTrack.file_path) return null;
      let analysis = null;
      try {
        analysis = await api(`/api/audio/analyze?path=${encodeURIComponent(nextTrack.file_path)}`);
      } catch (_) {}
      if (nextTrack.is_mixed_album) {
        analysis = { ...(analysis || {}), is_mixed_album: true };
      }
      return { queueIndex: nextIdx, track: nextTrack, analysis };
    };
    engine.onActiveDeckChanged = (promotedIdx, promotedMeta) => {
      if (typeof promotedIdx !== "number" || promotedIdx < 0 || promotedIdx >= playerState.queue.length) return;
      playerState.index = promotedIdx;
      const tr = playerState.queue[promotedIdx];
      playerState.cueChapters = tr.cueChapters || [];
      playerState.isMixedAlbum = Boolean(tr.is_mixed_album || (promotedMeta && promotedMeta.is_mixed_album));
      document.querySelectorAll(".player-cue-in, .player-cue-out").forEach((el) => {
        el.style.display = playerState.isMixedAlbum ? "none" : "";
      });
      const fmtEl = document.getElementById("player-format-badge");
      if (fmtEl) {
        if (tr.format) {
          fmtEl.textContent = tr.format;
          fmtEl.style.display = "inline-block";
        } else {
          fmtEl.style.display = "none";
        }
      }
      if (promotedMeta) {
        if (Array.isArray(promotedMeta.peaks) && promotedMeta.peaks.length) playerState.peaks = promotedMeta.peaks;
        playerState.bpm = promotedMeta.bpm ?? tr.bpm ?? null;
        playerState.camelotKey = promotedMeta.camelot_key || tr.camelot_key || "";
        playerState.musicalKey = promotedMeta.musical_key || tr.musical_key || "";
        playerState.energyScore = promotedMeta.energy_score ?? tr.energy_score ?? null;
        playerState.isTranscode = promotedMeta.is_transcode ?? tr.is_transcode ?? null;
        playerState.cutoffKhz = promotedMeta.cutoff_khz ?? null;
        playerState.loudnessLufs = promotedMeta.loudness_lufs ?? null;
        playerState.replaygainDb = promotedMeta.replaygain_db ?? null;
        playerState.truePeakDb = promotedMeta.true_peak_db ?? null;
        playerState.beatOffsetSec = promotedMeta.beat_offset_sec ?? null;
        playerState.mixInSec = promotedMeta.mix_in_sec ?? null;
        playerState.mixOutSec = promotedMeta.mix_out_sec ?? null;
        playerState.segments = Array.isArray(promotedMeta.segments) ? promotedMeta.segments : [];
        playerState.downbeats = Array.isArray(promotedMeta.downbeats) ? promotedMeta.downbeats : [];
        playerState.cueSource = promotedMeta.cue_source || "heuristic";
        playerState.aiAnalyzed = Boolean(promotedMeta.ai_analyzed);
      }
      playerState.bpmLoading = false;
      _updatePlayerAnalysisBadges();
      _syncCueChapterTitle();
      _syncMediaSessionMetadata(true);
      _updatePlayButton();
      updatePlayerQueueButton();
      if (engine.isRecording() && tr) {
        engine.logRecordedTrack(tr);
      }
      if (playerState.dspDrawerOpen) renderDspDrawer();
      if (playerState.queueDrawerOpen) {
        playerState.djSuggestionsSeedKey = "";
        renderQueueDrawer();
        refreshDjSuggestions(false);
      }
      drawWaveform();
    };
  }

  const handlePrevTrack = () => {
    const audio = _getAudioEl();
    if (!audio) return;
    const chs = playerState.cueChapters || [];
    if (chs.length) {
      const curIdx = _getActiveCueChapterIndex(audio.currentTime || 0);
      const curStart = chs[curIdx]?.start_sec || 0;
      if ((audio.currentTime || 0) - curStart > 3.5) {
        if (engine) engine.seekActive(curStart);
        else audio.currentTime = curStart;
      } else if (curIdx > 0) {
        const prevStart = chs[curIdx - 1].start_sec || 0;
        if (engine) engine.seekActive(prevStart);
        else audio.currentTime = prevStart;
      } else {
        if (engine) engine.seekActive(0);
        else audio.currentTime = 0;
      }
      _syncCueChapterTitle();
      _syncMediaSessionPositionState(true);
      drawWaveform();
      return;
    }
    if (audio.currentTime > 3.5) {
      if (engine) engine.seekActive(0);
      else audio.currentTime = 0;
      _syncMediaSessionPositionState(true);
    } else if (playerState.index > 0) {
      playerState.index--;
      _loadCurrentQueueTrack();
    }
  };

  const handleNextTrack = async () => {
    const audio = _getAudioEl();
    if (!audio) return;
    const chs = playerState.cueChapters || [];
    if (chs.length) {
      const curIdx = _getActiveCueChapterIndex(audio.currentTime || 0);
      if (curIdx + 1 < chs.length) {
        const nextStart = chs[curIdx + 1].start_sec || 0;
        if (engine) engine.seekActive(nextStart);
        else audio.currentTime = nextStart;
        _syncCueChapterTitle();
        _syncMediaSessionPositionState(true);
        drawWaveform();
      }
      return;
    }
    if (playerState.index < playerState.queue.length - 1) {
      playerState.index++;
      _loadCurrentQueueTrack();
    } else if (engine && (engine.settings.autoDj || engine.settings.mode === "automix")) {
      const picked = await _fetchAutoDjNextTrack();
      if (picked) {
        playerState.queue.push(picked);
        playerState.index = playerState.queue.length - 1;
        _loadCurrentQueueTrack();
      }
    }
  };

  document.getElementById("player-play").addEventListener("click", () => {
    const audio = _getAudioEl();
    if (!audio || !audio.src) return;
    if (engine) engine.togglePlayPause();
    else if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  });

  document.getElementById("player-prev").addEventListener("click", handlePrevTrack);
  document.getElementById("player-next").addEventListener("click", handleNextTrack);

  // Media Session API: hardware media keys, Bluetooth headsets & Windows/mobile lockscreen controls
  if ("mediaSession" in navigator) {
    const safeSetHandler = (action, fn) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch (_) {}
    };
    safeSetHandler("play", () => {
      const audio = _getAudioEl();
      if (!audio || !audio.src) return;
      if (audio.paused) {
        if (engine) engine.togglePlayPause();
        else audio.play().catch(() => {});
      }
    });
    safeSetHandler("pause", () => {
      const audio = _getAudioEl();
      if (!audio || !audio.src) return;
      if (!audio.paused) {
        if (engine) engine.togglePlayPause();
        else audio.pause();
      }
    });
    safeSetHandler("stop", () => {
      const audio = _getAudioEl();
      if (!audio) return;
      if (engine) engine.cancelActiveTransition();
      audio.pause();
      try {
        audio.currentTime = 0;
      } catch (_) {}
      _updatePlayButton();
    });
    safeSetHandler("previoustrack", handlePrevTrack);
    safeSetHandler("nexttrack", handleNextTrack);
    safeSetHandler("seekbackward", (details) => {
      const audio = _getAudioEl();
      if (!audio || !(audio.duration > 0)) return;
      const offset = (details && details.seekOffset) || 10;
      const target = Math.max(0, (audio.currentTime || 0) - offset);
      if (engine) engine.seekActive(target);
      else audio.currentTime = target;
      _syncMediaSessionPositionState(true);
      drawWaveform();
    });
    safeSetHandler("seekforward", (details) => {
      const audio = _getAudioEl();
      if (!audio || !(audio.duration > 0)) return;
      const offset = (details && details.seekOffset) || 10;
      const target = Math.min(audio.duration, (audio.currentTime || 0) + offset);
      if (engine) engine.seekActive(target);
      else audio.currentTime = target;
      _syncMediaSessionPositionState(true);
      drawWaveform();
    });
    safeSetHandler("seekto", (details) => {
      const audio = _getAudioEl();
      if (!audio || !details || typeof details.seekTime !== "number" || !(audio.duration > 0)) return;
      const target = Math.max(0, Math.min(audio.duration, details.seekTime));
      if (engine) engine.seekActive(target);
      else audio.currentTime = target;
      _syncMediaSessionPositionState(true);
      drawWaveform();
    });
  }

  const volSlider = document.getElementById("player-volume");
  const muteBtn = document.getElementById("player-mute");
  if (engine) {
    volSlider.value = String(engine.settings.volume ?? 0.9);
  }
  volSlider.addEventListener("input", () => {
    const v = parseFloat(volSlider.value);
    if (engine) {
      engine.setVolume(v);
      engine.setMuted(v === 0);
      muteBtn.innerHTML = v === 0 ? "&#128263;" : "&#128266;";
    } else {
      const a = _getAudioEl();
      if (a) {
        a.volume = v;
        a.muted = v === 0;
      }
      muteBtn.innerHTML = v === 0 ? "&#128263;" : "&#128266;";
    }
  });
  muteBtn.addEventListener("click", () => {
    if (engine) {
      engine.setMuted(!engine.muted);
      muteBtn.innerHTML = engine.muted ? "&#128263;" : "&#128266;";
    } else {
      const a = _getAudioEl();
      if (a) {
        a.muted = !a.muted;
        muteBtn.innerHTML = a.muted ? "&#128263;" : "&#128266;";
      }
    }
  });

  for (const el of deckEls) {
    el.addEventListener("play", () => {
      if (el === _getAudioEl()) _updatePlayButton();
    });
    el.addEventListener("pause", () => {
      if (el === _getAudioEl()) _updatePlayButton();
    });
    el.addEventListener("loadedmetadata", () => {
      if (el !== _getAudioEl()) return;
      document.getElementById("player-time-tot").textContent = formatDurationSec(el.duration);
      _syncMediaSessionPositionState(true);
      drawWaveform();
    });
    el.addEventListener("timeupdate", () => {
      if (el !== _getAudioEl()) return;
      document.getElementById("player-time-cur").textContent = formatDurationSec(el.currentTime);
      if (el.duration) {
        document.getElementById("player-time-tot").textContent = formatDurationSec(el.duration);
      }
      if (playerState.cueChapters.length) {
        _syncCueChapterTitle();
      }
      _syncMediaSessionPositionState(false);
      drawWaveform();
    });
    el.addEventListener("ended", async () => {
      if (el !== _getAudioEl()) return;
      // If Dual-Deck Engine is actively crossfading / automixing, let it finish the handover!
      if (engine && engine.isTransitioning) return;
      if (playerState.index < playerState.queue.length - 1) {
        playerState.index++;
        _loadCurrentQueueTrack();
      } else if (engine && (engine.settings.autoDj || engine.settings.mode === "automix")) {
        const picked = await _fetchAutoDjNextTrack();
        if (picked) {
          playerState.queue.push(picked);
          playerState.index = playerState.queue.length - 1;
          _loadCurrentQueueTrack();
          return;
        }
        _updatePlayButton();
      } else {
        _updatePlayButton();
      }
    });
  }

  const seekFromEvent = (e) => {
    const audio = _getAudioEl();
    if (!audio || !(audio.duration > 0)) return;
    const rect = wrap.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const targetSec = ratio * audio.duration;
    if (engine) engine.seekActive(targetSec);
    else audio.currentTime = targetSec;
    drawWaveform();
  };

  wrap.addEventListener("pointerdown", (e) => {
    const audio = _getAudioEl();
    if (audio && audio.duration > 0 && (e.shiftKey || e.altKey)) {
      const rect = wrap.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const clickSec = ratio * audio.duration;
      if (e.shiftKey) saveCurrentTrackCue("in", clickSec);
      else if (e.altKey) saveCurrentTrackCue("out", clickSec);
      return;
    }
    playerState.isSeeking = true;
    wrap.setPointerCapture(e.pointerId);
    seekFromEvent(e);
  });
  wrap.addEventListener("pointermove", (e) => {
    const audio = _getAudioEl();
    const rect = wrap.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    playerState.hoverRatio = ratio;
    if (audio && audio.duration > 0) {
      const hoverSec = ratio * audio.duration;
      let tip = formatDurationSec(hoverSec);
      if (playerState.cueChapters.length) {
        const cIdx = _getActiveCueChapterIndex(hoverSec);
        const ch = playerState.cueChapters[cIdx];
        if (ch) tip += ` • #${ch.number} ${ch.artist} - ${ch.title}`;
      } else if (Array.isArray(playerState.segments) && playerState.segments.length) {
        const seg = playerState.segments.find((s) => hoverSec >= s.start && hoverSec <= s.end);
        if (seg && seg.label && seg.label !== "start" && seg.label !== "end") {
          tip += ` • ${seg.label.toUpperCase()}`;
        }
      }
      tooltip.textContent = tip;
      const clampedPct = Math.min(95, Math.max(5, ratio * 100));
      tooltip.style.left = `${clampedPct}%`;
      tooltip.classList.remove("hidden");
    }
    if (playerState.isSeeking) seekFromEvent(e);
    drawWaveform();
  });
  wrap.addEventListener("pointerup", () => {
    playerState.isSeeking = false;
  });
  wrap.addEventListener("pointerleave", () => {
    playerState.hoverRatio = null;
    playerState.isSeeking = false;
    tooltip.classList.add("hidden");
    drawWaveform();
  });

  window.addEventListener("resize", drawWaveform);
  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (document.getElementById("audio-bar").classList.contains("hidden")) return;
    const audio = _getAudioEl();
    if (!audio) return;
    if (e.code === "Space") {
      e.preventDefault();
      if (engine) engine.togglePlayPause();
      else if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
    } else if (e.code === "ArrowRight" && audio.duration) {
      const t = Math.min(audio.duration, audio.currentTime + 5);
      if (engine) engine.seekActive(t);
      else audio.currentTime = t;
    } else if (e.code === "ArrowLeft" && audio.duration) {
      const t = Math.max(0, audio.currentTime - 5);
      if (engine) engine.seekActive(t);
      else audio.currentTime = t;
    }
  });

  updatePlayerDspPills();
}

async function _fetchAutoDjNextTrack() {
  const cur = playerState.queue[playerState.index] || null;
  const played = playerState.queue.map((t) => t && t.file_path).filter(Boolean).slice(-250);
  const artistGuess = cur?.artist || (cur?.label && cur.label.includes(" — ") ? cur.label.split(" — ")[0] : "");
  try {
    const res = await api("/api/audio/automix/pick", {
      method: "POST",
      body: JSON.stringify({
        current_path: cur?.file_path || null,
        current_bpm: playerState.bpm || cur?.bpm || null,
        current_camelot: playerState.camelotKey || cur?.camelot_key || null,
        current_energy: playerState.energyScore ?? cur?.energy_score ?? null,
        last_artist: artistGuess || null,
        played_paths: played,
        count: 1,
        set_arc: _getActiveSetArc(),
        set_step: Math.max(0, playerState.queue.length),
      }),
    });
    if (res && Array.isArray(res.tracks) && res.tracks.length > 0) {
      return res.tracks[0];
    }
  } catch (err) {
    console.warn("Auto-DJ pick failed:", err);
  }
  return null;
}

async function startInfiniteAutoDj() {
  const btn = document.getElementById("sidebar-autodj-btn");
  const origHtml = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span>&#127911; Picking DJ Set...</span>`;
  }
  try {
    const res = await api("/api/audio/automix/pick", {
      method: "POST",
      body: JSON.stringify({
        played_paths: [],
        count: 6,
        set_arc: _getActiveSetArc(),
        set_step: 0,
      }),
    });
    const tracks = (res && res.tracks) || [];
    if (!tracks.length) {
      toast("No tracks found in Loose Tracks yet. Open Loose Tracks first to scan your library.", "error");
      return;
    }
    if (window.CompilarrEngine) {
      window.CompilarrEngine.updateSettings({ mode: "automix", autoDj: true });
      updatePlayerDspPills();
    }
    const opener = tracks[0];
    const info = opener.bpm && opener.camelot_key ? ` (${Math.round(opener.bpm)} BPM • ${opener.camelot_key})` : "";
    toast(`🎧 Auto DJ started across ${res.pool_size || tracks.length} tracks! Opener: ${opener.label}${info}`, "success");
    playQueue(tracks, 0);
  } catch (err) {
    toast(`Auto DJ error: ${err.message}`, "error");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  }
}

async function triggerDjMixNow() {
  const engine = window.CompilarrEngine;
  if (!engine) return;
  const audio = _getAudioEl();
  if (!audio || !audio.src) {
    return startInfiniteAutoDj();
  }
  if (audio.paused) {
    engine.togglePlayPause();
  }
  if (engine.settings.mode !== "automix") {
    engine.updateSettings({ mode: "automix", autoDj: true });
    updatePlayerDspPills();
  }
  const ok = await engine.triggerMixNow();
  updatePlayerDspPills();
  if (!ok) {
    toast("Already mixing or no next track available.", "info");
  }
}

function updatePlayerDspPills() {
  const engine = window.CompilarrEngine;
  if (!engine) return;
  const s = engine.settings;
  const modeBtn = document.getElementById("player-mode-btn");
  const dspBtn = document.getElementById("player-dsp-btn");
  if (modeBtn) {
    let label = "Gapless";
    if (s.mode === "direct") label = "Direct";
    else if (s.mode === "crossfade") label = `Crossfade ${s.crossfadeSec}s`;
    else if (s.mode === "automix") label = `🎛 DJ Mix ${s.automixBeats}b`;
    modeBtn.textContent = label;
    modeBtn.classList.toggle("active-mode", s.mode === "automix" || s.mode === "crossfade");
  }
  if (dspBtn) {
    const bypassed = s.mode === "direct" || s.dspBypass;
    const eqActive = !bypassed && (s.eqGains.some((g) => Math.abs(g) >= 0.2) || s.crossfeed || s.replayGain !== "off");
    dspBtn.textContent = bypassed ? "Direct Bypass" : eqActive ? "EQ / DSP On" : "EQ / DSP";
    dspBtn.classList.toggle("active-mode", eqActive);
  }
}

/* --- Live Mix Recording (🔴 Rec Mix + Automatic .cue Tracklist) --- */

let _pendingRecordedMix = null;

function _updateRecordingButtonUI(rec) {
  const btn = document.getElementById("player-rec-btn");
  if (!btn) return;
  if (rec && rec.recording) {
    btn.classList.add("is-recording");
    const durStr = formatDurationSec(rec.elapsedSec || 0);
    btn.innerHTML = `&#9209; ${durStr} &bull; ${rec.trackCount || 0}t`;
    btn.title = `Recording live DJ mix (${durStr}, ${rec.trackCount || 0} track(s) logged) — Click to stop & save with .cue tracklist`;
  } else {
    btn.classList.remove("is-recording");
    btn.innerHTML = `&#128308; Rec Mix`;
    btn.title = "Record your live DJ mix as a continuous audio file + automatic .cue tracklist (post-limiter, independent of speaker volume)";
  }
}

function _formatCueTimeClient(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const totalFrames = Math.round(s * 75);
  const frames = totalFrames % 75;
  const totalSecs = Math.floor(totalFrames / 75);
  const secs = totalSecs % 60;
  const mins = Math.floor(totalSecs / 60);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(mins)}:${pad(secs)}:${pad(frames)}`;
}

function _buildClientCueText(mixTitle, performer, audioFilename, tracks) {
  const escCue = (v) => String(v || "").replace(/"/g, "'").replace(/[\r\n]+/g, " ").trim();
  const ext = audioFilename.toLowerCase().endsWith(".mp3") ? "MP3" : "WAVE";
  const year = new Date().getFullYear();
  const lines = [
    `REM GENRE "Electronic"`,
    `REM DATE ${year}`,
    `REM COMMENT "Recorded live with Deckarr Dual-Deck AI DJ"`,
    `PERFORMER "${escCue(performer || "Deckarr Auto-DJ")}"`,
    `TITLE "${escCue(mixTitle || "Deckarr Live Mix")}"`,
    `FILE "${escCue(audioFilename)}" ${ext}`,
  ];
  const list = tracks && tracks.length ? tracks : [{ artist: performer || "Deckarr Auto-DJ", title: mixTitle || "Live Mix", start_sec: 0 }];
  let lastSec = -1;
  list.forEach((tr, i) => {
    let ts = i === 0 ? 0 : Math.max(0, Number(tr.start_sec) || 0);
    if (ts <= lastSec) ts = lastSec + 1;
    lastSec = ts;
    lines.push(`  TRACK ${String(i + 1).padStart(2, "0")} AUDIO`);
    lines.push(`    TITLE "${escCue(tr.title || tr.label || `Track ${i + 1}`)}"`);
    lines.push(`    PERFORMER "${escCue(tr.artist || "Unknown Artist")}"`);
    lines.push(`    INDEX 01 ${_formatCueTimeClient(ts)}`);
  });
  return lines.join("\n") + "\n";
}

async function toggleMixRecording() {
  const engine = window.CompilarrEngine;
  if (!engine) return toast("Audio engine is not initialized.", "error");

  if (engine.isRecording()) {
    const rec = await engine.stopRecording();
    if (!rec || !rec.blob || rec.blob.size === 0) {
      toast("Recording stopped (no audio captured).", "info");
      return;
    }
    _pendingRecordedMix = rec;
    openSaveRecordedMixModal(rec);
    return;
  }

  const audio = _getAudioEl();
  const curTrack = playerState.queue[playerState.index] || null;
  if (!audio || !audio.src) {
    toast("Start playing a track or Auto DJ first, then click Rec Mix!", "info");
    return;
  }

  try {
    engine.startRecording(curTrack);
    toast("🔴 Live Mix Recording started! Listening volume won't affect recording level.", "success");
  } catch (err) {
    toast(`Recording error: ${err.message}`, "error");
  }
}

function openSaveRecordedMixModal(rec) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const defaultTitle = `Deckarr Live Mix ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}`;
  const tracks = rec.tracks || [];
  const mb = (rec.blob.size / (1024 * 1024)).toFixed(1);

  const trackRowsHtml = tracks.length
    ? tracks
        .map(
          (t, i) => `
          <div class="rec-track-row">
            <span class="muted" style="min-width:22px;">${String(i + 1).padStart(2, "0")}.</span>
            <span class="rec-ts">${formatDurationSec(i === 0 ? 0 : t.start_sec)}</span>
            <span style="flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"><strong>${esc(t.artist)}</strong> — ${esc(t.title)}</span>
            <span class="muted" style="font-size:0.72rem;">${t.bpm ? `${Math.round(t.bpm)} BPM` : ""} ${esc(t.camelot_key || "")}</span>
          </div>
        `
        )
        .join("")
    : `<div class="muted" style="padding:8px;">Single continuous recording (1 chapter at 00:00).</div>`;

  const bodyHtml = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px;">
      <div>
        <label style="display:block;font-size:0.78rem;color:var(--text-muted);margin-bottom:4px;">Mix Title</label>
        <input type="text" id="rec-mix-title" value="${esc(defaultTitle)}" style="width:100%;" />
      </div>
      <div>
        <label style="display:block;font-size:0.78rem;color:var(--text-muted);margin-bottom:4px;">DJ / Performer</label>
        <input type="text" id="rec-mix-performer" value="Deckarr Auto-DJ" style="width:100%;" />
      </div>
    </div>

    <div style="margin-bottom:12px;">
      <label style="display:block;font-size:0.78rem;color:var(--text-muted);margin-bottom:4px;">Export Format (Server Studio Transcode)</label>
      <select id="rec-mix-format" style="width:100%;">
        <option value="mp3" selected>MP3 320 kbps + .cue (Best for Car USB &amp; Plexamp)</option>
        <option value="flac">FLAC Lossless + .cue (Archival Master Quality)</option>
        <option value="m4a">M4A AAC 256 kbps + .cue (Compact / Apple)</option>
        <option value="wav">WAV 16-bit PCM + .cue (Uncompressed)</option>
      </select>
    </div>

    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
      <strong style="font-size:0.82rem;">Automatic .cue Tracklist (${tracks.length} track${tracks.length === 1 ? "" : "s"})</strong>
      <button class="btn btn-sm" onclick="copyRecordedTracklist()">&#128203; Copy Tracklist</button>
    </div>
    <div class="rec-tracklist-box">${trackRowsHtml}</div>
    <div id="rec-save-result" style="margin-top:12px;"></div>
  `;

  const footerHtml = `
    <button class="btn" onclick="downloadRecordedMixLocally()" title="Instant browser download without waiting for server transcode">&#11015; Local Download (.${esc(rec.ext)} + .cue)</button>
    <button class="btn btn-primary" id="rec-save-server-btn" onclick="saveRecordedMixToServer()">&#128190; Save to Server (Recorded Mixes + .cue)</button>
  `;

  openModal(
    "🎙 Save Recorded DJ Mix",
    `Captured ${formatDurationSec(rec.durationSec)} (${mb} MB raw stream) • Ready to export with .cue chapters`,
    bodyHtml,
    footerHtml
  );
}

function copyRecordedTracklist() {
  if (!_pendingRecordedMix) return;
  const title = document.getElementById("rec-mix-title")?.value?.trim() || "Deckarr Live Mix";
  const lines = [title, ""];
  (_pendingRecordedMix.tracks || []).forEach((t, i) => {
    lines.push(`${String(i + 1).padStart(2, "0")}. [${formatDurationSec(i === 0 ? 0 : t.start_sec)}] ${t.artist} — ${t.title}`);
  });
  navigator.clipboard?.writeText(lines.join("\n")).then(
    () => toast("Tracklist copied to clipboard!", "success"),
    () => toast("Could not access clipboard.", "error")
  );
}

function _triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

function downloadRecordedMixLocally() {
  const rec = _pendingRecordedMix;
  if (!rec || !rec.blob) return;
  const title = (document.getElementById("rec-mix-title")?.value?.trim() || "Deckarr Live Mix").replace(/[<>:"/\\|?*]+/g, " ");
  const performer = document.getElementById("rec-mix-performer")?.value?.trim() || "Deckarr Auto-DJ";
  const audioFile = `${title}.${rec.ext || "webm"}`;
  const cueText = _buildClientCueText(title, performer, audioFile, rec.tracks || []);

  _triggerBlobDownload(rec.blob, audioFile);
  setTimeout(() => {
    _triggerBlobDownload(new Blob([cueText], { type: "text/plain;charset=utf-8" }), `${title}.cue`);
  }, 350);
  toast(`Downloaded ${audioFile} + ${title}.cue!`, "success");
}

async function saveRecordedMixToServer() {
  const rec = _pendingRecordedMix;
  if (!rec || !rec.blob) return;
  const title = document.getElementById("rec-mix-title")?.value?.trim() || "Deckarr Live Mix";
  const performer = document.getElementById("rec-mix-performer")?.value?.trim() || "Deckarr Auto-DJ";
  const fmt = document.getElementById("rec-mix-format")?.value || "mp3";

  const btn = document.getElementById("rec-save-server-btn");
  const resultEl = document.getElementById("rec-save-result");
  if (btn) {
    btn.disabled = true;
    btn.textContent = `Uploading & Transcoding ${fmt.toUpperCase()}...`;
  }
  if (resultEl) {
    resultEl.innerHTML = `<div class="muted" style="font-size:0.8rem;">Uploading mix to Deckarr server &amp; encoding studio ${esc(fmt.toUpperCase())} + .cue sheet...</div>`;
  }

  try {
    const fd = new FormData();
    fd.append("audio", rec.blob, `recording.${rec.ext || "webm"}`);
    fd.append("title", title);
    fd.append("performer", performer);
    fd.append("format", fmt);
    fd.append("tracks_json", JSON.stringify(rec.tracks || []));

    const resp = await fetch("/api/audio/recordings/save", {
      method: "POST",
      body: fd,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.detail || `Server error (${resp.status})`);
    }

    const mb = (data.size_bytes / (1024 * 1024)).toFixed(1);
    if (resultEl) {
      resultEl.innerHTML = `
        <div class="dsp-card" style="border-color:var(--success);">
          <div style="font-weight:700;color:var(--success);margin-bottom:4px;">&#10003; Saved to Server (${esc(data.format)} • ${mb} MB • ${data.track_count} CUE chapters)</div>
          <div class="muted" style="font-size:0.74rem;word-break:break-all;margin-bottom:8px;">${esc(data.folder)}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm btn-primary" onclick="closeModal(); playAudioPreview(${jsStr(data.audio_path)}, ${jsStr(data.title)}, ${jsStr(data.format)})">&#9654; Play Mix (with CUE Chapters)</button>
            <a class="btn btn-sm" href="${esc(data.download_audio_url)}" download>&#11015; Download ${esc(data.format)}</a>
            <a class="btn btn-sm" href="${esc(data.download_cue_url)}" download>&#11015; Download .cue</a>
          </div>
        </div>
      `;
    }
    toast(`💾 Saved "${data.title}" (${data.format} + .cue) to Recorded Mixes!`, "success");
    if (btn) btn.textContent = "✓ Saved to Server";
  } catch (err) {
    if (resultEl) {
      resultEl.innerHTML = `<div style="color:var(--danger);font-size:0.8rem;">Server save failed: ${esc(err.message)} — you can still use Local Download below!</div>`;
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = "💾 Retry Save to Server";
    }
    toast(`Save error: ${err.message}`, "error");
  }
}

function toggleDspDrawer(forceState = null, tab = null) {
  if (tab) playerState.dspDrawerTab = tab;
  if (forceState === null) {
    if (tab && playerState.dspDrawerOpen && document.querySelector(`#dsp-drawer-tabs .pill-btn.active`)?.dataset.dspTab !== tab) {
      playerState.dspDrawerOpen = true;
    } else {
      playerState.dspDrawerOpen = !playerState.dspDrawerOpen;
    }
  } else {
    playerState.dspDrawerOpen = Boolean(forceState);
  }
  if (playerState.dspDrawerOpen && playerState.queueDrawerOpen) {
    toggleQueueDrawer(false);
  }
  const el = document.getElementById("dsp-drawer");
  if (!el) return;
  el.classList.toggle("hidden", !playerState.dspDrawerOpen);
  if (playerState.dspDrawerOpen) {
    renderDspDrawer();
  }
}

/* --- Up Next Queue, Live DJ Suggestions & Start DJ Radio --- */

function updatePlayerQueueButton() {
  const btn = document.getElementById("player-queue-btn");
  if (!btn) return;
  const upcomingCount = playerState.index >= 0 ? Math.max(0, playerState.queue.length - 1 - playerState.index) : 0;
  btn.innerHTML = upcomingCount > 0 ? `&#128220; Up Next (${upcomingCount})` : `&#128220; Up Next`;
  btn.classList.toggle("active-mode", playerState.queueDrawerOpen);
}

function toggleQueueDrawer(forceState = null) {
  playerState.queueDrawerOpen = forceState === null ? !playerState.queueDrawerOpen : Boolean(forceState);
  if (playerState.queueDrawerOpen && playerState.dspDrawerOpen) {
    toggleDspDrawer(false);
  }
  const el = document.getElementById("queue-drawer");
  if (!el) return;
  el.classList.toggle("hidden", !playerState.queueDrawerOpen);
  updatePlayerQueueButton();
  if (playerState.queueDrawerOpen) {
    renderQueueDrawer();
    refreshDjSuggestions(false);
  }
}

function _getSuggestionAnchorTrack() {
  if (playerState.djSuggestAnchor === "tail" && playerState.queue.length > 0) {
    return playerState.queue[playerState.queue.length - 1] || playerState.queue[playerState.index] || null;
  }
  return playerState.queue[playerState.index] || null;
}

function setDjSuggestAnchor(mode) {
  playerState.djSuggestAnchor = mode === "tail" ? "tail" : "current";
  playerState.djSuggestionsSeedKey = "";
  renderQueueDrawer();
  refreshDjSuggestions(false);
}

async function refreshDjSuggestions(shuffleVariety = false) {
  const anchor = _getSuggestionAnchorTrack();
  const isCurrentAnchor = anchor && anchor === playerState.queue[playerState.index];
  const anchorBpm = isCurrentAnchor ? (playerState.bpm || anchor?.bpm || null) : (anchor?.bpm || null);
  const anchorKey = isCurrentAnchor ? (playerState.camelotKey || anchor?.camelot_key || null) : (anchor?.camelot_key || null);
  const anchorEnergy = isCurrentAnchor ? (playerState.energyScore ?? anchor?.energy_score ?? null) : (anchor?.energy_score ?? null);
  const activeArc = _getActiveSetArc();
  const suggestStep = playerState.djSuggestAnchor === "tail" ? Math.max(0, playerState.queue.length) : Math.max(0, playerState.index + 1);
  const seedKey = `${anchor?.file_path || ""}|${anchorBpm || ""}|${anchorKey || ""}|${anchorEnergy ?? ""}|${activeArc}|${playerState.djSuggestAnchor}|${playerState.queue.length}`;

  if (!shuffleVariety && seedKey === playerState.djSuggestionsSeedKey && playerState.djSuggestions.length > 0) {
    return;
  }

  playerState.djSuggestionsLoading = true;
  if (playerState.queueDrawerOpen) renderQueueDrawer();

  const excludeSet = new Set(playerState.queue.map((t) => t && t.file_path).filter(Boolean));
  if (shuffleVariety) {
    for (const prev of playerState.djSuggestions || []) {
      if (prev && prev.file_path) excludeSet.add(prev.file_path);
    }
  }

  const artistGuess =
    anchor?.artist ||
    (anchor?.label && anchor.label.includes(" — ") ? anchor.label.split(" — ")[0] : "");

  try {
    const res = await api("/api/audio/automix/suggest", {
      method: "POST",
      body: JSON.stringify({
        current_path: anchor?.file_path || null,
        current_bpm: anchorBpm,
        current_camelot: anchorKey,
        current_energy: anchorEnergy,
        last_artist: artistGuess || null,
        exclude_paths: Array.from(excludeSet).slice(-350),
        limit: 5,
        shuffle_variety: Boolean(shuffleVariety),
        set_arc: activeArc,
        set_step: suggestStep,
      }),
    });
    playerState.djSuggestions = (res && Array.isArray(res.suggestions)) ? res.suggestions : [];
    playerState.djSuggestionsSeedKey = seedKey;
  } catch (err) {
    console.warn("Live DJ suggestions failed:", err);
    playerState.djSuggestions = [];
  } finally {
    playerState.djSuggestionsLoading = false;
    if (playerState.queueDrawerOpen) renderQueueDrawer();
  }
}

function _invalidateStandbyIfNextChanged() {
  if (window.CompilarrEngine && typeof window.CompilarrEngine.invalidateStandbyPreload === "function") {
    window.CompilarrEngine.invalidateStandbyPreload();
  }
}

function queuePlayAt(idx) {
  if (idx < 0 || idx >= playerState.queue.length) return;
  playerState.index = idx;
  playerState.djSuggestionsSeedKey = "";
  _loadCurrentQueueTrack();
  updatePlayerQueueButton();
  if (playerState.queueDrawerOpen) {
    renderQueueDrawer();
    refreshDjSuggestions(false);
  }
}

function queueMoveItem(fromIdx, toIdx) {
  const minIdx = playerState.index + 1;
  const maxIdx = playerState.queue.length - 1;
  if (fromIdx < minIdx || fromIdx > maxIdx || toIdx < minIdx || toIdx > maxIdx || fromIdx === toIdx) return;
  const [moved] = playerState.queue.splice(fromIdx, 1);
  playerState.queue.splice(toIdx, 0, moved);
  if (fromIdx === minIdx || toIdx === minIdx) {
    _invalidateStandbyIfNextChanged();
  }
  _syncCueChapterTitle();
  updatePlayerQueueButton();
  if (playerState.queueDrawerOpen) renderQueueDrawer();
}

function queueRemoveItem(idx) {
  const minIdx = playerState.index + 1;
  if (idx < minIdx || idx >= playerState.queue.length) return;
  playerState.queue.splice(idx, 1);
  if (idx === minIdx) {
    _invalidateStandbyIfNextChanged();
  }
  _syncCueChapterTitle();
  updatePlayerQueueButton();
  if (playerState.queueDrawerOpen) renderQueueDrawer();
}

function queueClearUpcoming() {
  if (playerState.index < 0 || playerState.index >= playerState.queue.length - 1) return;
  playerState.queue = playerState.queue.slice(0, playerState.index + 1);
  _invalidateStandbyIfNextChanged();
  _syncCueChapterTitle();
  updatePlayerQueueButton();
  if (playerState.queueDrawerOpen) {
    playerState.djSuggestionsSeedKey = "";
    renderQueueDrawer();
    refreshDjSuggestions(false);
  }
}

async function queueAutoFillMore(count = 3) {
  const btn = document.getElementById("queue-autofill-btn");
  const origText = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Picking...";
  }
  try {
    const tail = playerState.queue[playerState.queue.length - 1] || playerState.queue[playerState.index] || null;
    const played = playerState.queue.map((t) => t && t.file_path).filter(Boolean).slice(-250);
    const artistGuess = tail?.artist || (tail?.label && tail.label.includes(" — ") ? tail.label.split(" — ")[0] : "");
    const res = await api("/api/audio/automix/pick", {
      method: "POST",
      body: JSON.stringify({
        current_path: tail?.file_path || null,
        current_bpm: (tail === playerState.queue[playerState.index] ? playerState.bpm : null) || tail?.bpm || null,
        current_camelot: (tail === playerState.queue[playerState.index] ? playerState.camelotKey : null) || tail?.camelot_key || null,
        current_energy: (tail === playerState.queue[playerState.index] ? playerState.energyScore : null) ?? tail?.energy_score ?? null,
        last_artist: artistGuess || null,
        played_paths: played,
        count,
        set_arc: _getActiveSetArc(),
        set_step: Math.max(0, playerState.queue.length),
      }),
    });
    const tracks = (res && res.tracks) || [];
    if (!tracks.length) {
      toast("No more matching tracks available in Loose Tracks.", "info");
      return;
    }
    const hadNoUpcoming = playerState.index === playerState.queue.length - 1;
    playerState.queue.push(...tracks);
    if (hadNoUpcoming) _invalidateStandbyIfNextChanged();
    _syncCueChapterTitle();
    updatePlayerQueueButton();
    if (playerState.queueDrawerOpen) {
      playerState.djSuggestionsSeedKey = "";
      renderQueueDrawer();
      refreshDjSuggestions(false);
    }
    toast(`Added ${tracks.length} harmonic Auto-DJ track(s) to Up Next.`, "success");
  } catch (err) {
    toast(`Auto-Fill error: ${err.message}`, "error");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function queueInsertSuggestion(sugIdx, position = "next") {
  const sug = (playerState.djSuggestions || [])[sugIdx];
  if (!sug || !sug.file_path) return;
  const item = {
    file_path: sug.file_path,
    artist: sug.artist || "",
    title: sug.title || "",
    label: sug.label || `${sug.artist || ""} — ${sug.title || ""}`,
    format: sug.format || "",
    bpm: sug.bpm || null,
    camelot_key: sug.camelot_key || "",
    musical_key: sug.musical_key || "",
    energy_score: sug.energy_score ?? null,
    is_transcode: sug.is_transcode ?? null,
    loudness_lufs: sug.loudness_lufs ?? null,
    replaygain_db: sug.replaygain_db ?? null,
    true_peak_db: sug.true_peak_db ?? null,
    beat_offset_sec: sug.beat_offset_sec ?? null,
    mix_in_sec: sug.mix_in_sec ?? null,
    mix_out_sec: sug.mix_out_sec ?? null,
    ai_analyzed: Boolean(sug.ai_analyzed),
    cue_source: sug.cue_source || "heuristic",
    match_reason: sug.match_reason || "",
    match_pct: sug.match_pct || null,
    is_mixed_album: false,
  };

  if (playerState.index < 0 || !playerState.queue.length) {
    playQueue([item], 0);
    return;
  }

  if (position === "next") {
    playerState.queue.splice(playerState.index + 1, 0, item);
    _invalidateStandbyIfNextChanged();
    toast(`Queued next: ${item.label}`, "success");
  } else {
    const hadNoUpcoming = playerState.index === playerState.queue.length - 1;
    playerState.queue.push(item);
    if (hadNoUpcoming) _invalidateStandbyIfNextChanged();
    toast(`Added to queue: ${item.label}`, "success");
  }

  playerState.djSuggestions.splice(sugIdx, 1);
  _syncCueChapterTitle();
  updatePlayerQueueButton();
  if (playerState.queueDrawerOpen) {
    renderQueueDrawer();
    if (playerState.djSuggestions.length < 3) {
      playerState.djSuggestionsSeedKey = "";
      refreshDjSuggestions(false);
    }
  }
}

async function queueMixSuggestionNow(sugIdx) {
  queueInsertSuggestion(sugIdx, "next");
  await triggerDjMixNow();
}

function onQueueDragStart(e, idx) {
  playerState._dragQueueIdx = idx;
  e.dataTransfer.effectAllowed = "move";
  try {
    e.dataTransfer.setData("text/plain", String(idx));
  } catch (_) {}
  e.currentTarget.classList.add("dragging");
}

function onQueueDragOver(e, idx) {
  if (playerState._dragQueueIdx < 0 || idx <= playerState.index) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "move";
  e.currentTarget.classList.add("drag-over");
}

function onQueueDragLeave(e) {
  e.currentTarget.classList.remove("drag-over");
}

function onQueueDrop(e, targetIdx) {
  e.preventDefault();
  e.currentTarget.classList.remove("drag-over");
  const fromIdx = playerState._dragQueueIdx;
  playerState._dragQueueIdx = -1;
  if (fromIdx >= 0 && fromIdx !== targetIdx) {
    queueMoveItem(fromIdx, targetIdx);
  }
}

function onQueueDragEnd(e) {
  playerState._dragQueueIdx = -1;
  e.currentTarget.classList.remove("dragging");
  document.querySelectorAll(".queue-row.drag-over").forEach((el) => el.classList.remove("drag-over"));
}

async function startDjRadioFromTrack(seedTrack, options = {}) {
  if (!seedTrack || !seedTrack.file_path) return;
  const keepPlayingCurrent = Boolean(options.keepPlayingCurrent);
  const artistGuess =
    seedTrack.artist ||
    (seedTrack.label && seedTrack.label.includes(" — ") ? seedTrack.label.split(" — ")[0] : "");

  toast(`📻 Building DJ Radio from ${seedTrack.label || seedTrack.title || "track"}...`, "info");
  try {
    const res = await api("/api/audio/automix/pick", {
      method: "POST",
      body: JSON.stringify({
        current_path: seedTrack.file_path,
        current_bpm: seedTrack.bpm || null,
        current_camelot: seedTrack.camelot_key || null,
        current_energy: seedTrack.energy_score ?? null,
        last_artist: artistGuess || null,
        played_paths: [seedTrack.file_path],
        count: 5,
        set_arc: _getActiveSetArc(),
        set_step: keepPlayingCurrent ? Math.max(0, playerState.index + 1) : 1,
      }),
    });
    const followUps = (res && res.tracks) || [];
    if (window.CompilarrEngine) {
      window.CompilarrEngine.updateSettings({ mode: "automix", autoDj: true });
      updatePlayerDspPills();
    }

    if (keepPlayingCurrent && playerState.index >= 0 && playerState.queue[playerState.index]?.file_path === seedTrack.file_path) {
      playerState.queue = [
        ...playerState.queue.slice(0, playerState.index + 1),
        ...followUps,
      ];
      _invalidateStandbyIfNextChanged();
      _syncCueChapterTitle();
      updatePlayerQueueButton();
      if (playerState.queueDrawerOpen) {
        playerState.djSuggestionsSeedKey = "";
        renderQueueDrawer();
        refreshDjSuggestions(false);
      }
      toast(
        followUps.length
          ? `📻 DJ Radio active! Queued ${followUps.length} harmonic matches after current track.`
          : "📻 DJ Radio enabled (Auto-DJ ON) — no additional Loose Tracks found.",
        "success"
      );
      return;
    }

    const radioSeed = {
      ...seedTrack,
      is_mixed_album: false,
      match_reason: "📻 DJ Radio Seed",
    };
    playQueue([radioSeed, ...followUps], 0);
    toast(
      followUps.length
        ? `📻 DJ Radio started from ${radioSeed.label} (+${followUps.length} harmonic matches queued)!`
        : `📻 DJ Radio started from ${radioSeed.label} (Auto-DJ ON).`,
      "success"
    );
  } catch (err) {
    toast(`DJ Radio error: ${err.message}`, "error");
  }
}

function startDjRadioFromLoose(idx) {
  const list = _getFilteredLooseTracks();
  const t = list[idx];
  if (!t) return;
  startDjRadioFromTrack({
    file_path: t.file_path,
    artist: t.artist || "",
    title: t.title || "",
    label: `${t.artist} — ${t.title}`,
    format: t.format || "",
    bpm: t.bpm || null,
    camelot_key: t.camelot_key || "",
    musical_key: t.musical_key || "",
    energy_score: t.energy_score ?? null,
    is_transcode: t.is_transcode ?? null,
    loudness_lufs: t.loudness_lufs ?? null,
    replaygain_db: t.replaygain_db ?? null,
    beat_offset_sec: t.beat_offset_sec ?? null,
    mix_in_sec: t.mix_in_sec ?? null,
    mix_out_sec: t.mix_out_sec ?? null,
    ai_analyzed: Boolean(t.ai_analyzed),
    cue_source: t.cue_source || "heuristic",
  });
}

function startDjRadioFromAlbum(releaseId, trackIdx) {
  const queue = _albumQueues.get(releaseId) || [];
  const t = queue[trackIdx];
  if (!t) return;
  startDjRadioFromTrack(t);
}

function startDjRadioFromCurrent() {
  const cur = playerState.queue[playerState.index];
  if (!cur) return startInfiniteAutoDj();
  startDjRadioFromTrack(
    {
      ...cur,
      bpm: playerState.bpm || cur.bpm || null,
      camelot_key: playerState.camelotKey || cur.camelot_key || "",
      energy_score: playerState.energyScore ?? cur.energy_score ?? null,
    },
    { keepPlayingCurrent: true }
  );
}

function renderQueueDrawer() {
  const body = document.getElementById("queue-drawer-body");
  const summaryEl = document.getElementById("queue-drawer-summary");
  if (!body) return;

  const cur = playerState.queue[playerState.index] || null;
  const upcoming = playerState.index >= 0 ? playerState.queue.slice(playerState.index + 1) : [];
  const history = playerState.index > 0 ? playerState.queue.slice(0, playerState.index) : [];

  if (summaryEl) {
    const autoOn = window.CompilarrEngine && (window.CompilarrEngine.settings.autoDj || window.CompilarrEngine.settings.mode === "automix");
    summaryEl.textContent = `${upcoming.length} upcoming${history.length ? ` • ${history.length} played` : ""}${autoOn ? " • Auto-DJ ON" : ""}`;
  }

  const arcSel = document.getElementById("queue-arc-select");
  if (arcSel) arcSel.value = _getActiveSetArc();

  const clearBtn = document.getElementById("queue-clear-btn");
  if (clearBtn) clearBtn.disabled = upcoming.length === 0;

  // Build Left Column: Current + Up Next Queue
  const curBpm = playerState.bpm || cur?.bpm;
  const curKey = playerState.camelotKey || cur?.camelot_key;
  const curEnergy = playerState.energyScore ?? cur?.energy_score ?? null;
  const currentRowHtml = cur
    ? `
      <div class="queue-row is-current">
        <span style="color:var(--accent);font-size:0.86rem;flex-shrink:0;" title="Now Playing">&#9654;</span>
        <div class="queue-row-main">
          <div class="queue-row-title">${esc(cur.label || cur.file_path)}</div>
          <div class="queue-row-sub">
            <span class="badge badge-imported" style="font-size:0.65rem;padding:1px 5px;">NOW PLAYING</span>
            ${curBpm ? `<span class="badge badge-downloading" style="font-size:0.66rem;padding:1px 5px;">${Math.round(curBpm)} BPM</span>` : ""}
            ${curKey ? `<span class="badge badge-unmixed" style="font-size:0.66rem;padding:1px 5px;">${esc(curKey)}</span>` : ""}
            ${renderEnergyBadge(curEnergy, true)}
            ${playerState.aiAnalyzed || cur.ai_analyzed ? `<span title="AI TrackSense mapped">&#129504;</span>` : ""}
          </div>
        </div>
      </div>
    `
    : `<div class="muted" style="font-size:0.8rem;padding:10px 4px;">No track playing yet. Click <strong>Start Auto DJ</strong> or pick a track!</div>`;

  const upcomingRowsHtml = upcoming.length
    ? upcoming
        .map((t, offset) => {
          const absIdx = playerState.index + 1 + offset;
          const isImmediateNext = offset === 0;
          const canUp = offset > 0;
          const canDown = offset < upcoming.length - 1;
          return `
            <div
              class="queue-row ${isImmediateNext ? "is-next" : ""}"
              draggable="true"
              ondragstart="onQueueDragStart(event, ${absIdx})"
              ondragover="onQueueDragOver(event, ${absIdx})"
              ondragleave="onQueueDragLeave(event)"
              ondrop="onQueueDrop(event, ${absIdx})"
              ondragend="onQueueDragEnd(event)"
            >
              <span class="queue-drag-handle" title="Drag to reorder">&#8942;&#8942;</span>
              <div class="queue-row-main" onclick="queuePlayAt(${absIdx})" title="Click to play now">
                <div class="queue-row-title">
                  <span class="muted" style="font-size:0.74rem;margin-right:4px;">${offset + 1}.</span>${esc(t.label || t.file_path)}
                </div>
                <div class="queue-row-sub">
                  ${isImmediateNext ? `<span class="badge badge-downloading" style="font-size:0.64rem;padding:1px 5px;">UP NEXT</span>` : ""}
                  ${t.bpm ? `<span>${Math.round(t.bpm)} BPM</span>` : ""}
                  ${t.camelot_key ? `<span class="badge badge-unmixed" style="font-size:0.65rem;padding:1px 5px;">${esc(t.camelot_key)}</span>` : ""}
                  ${renderEnergyBadge(t.energy_score, true)}
                  ${t.ai_analyzed ? `<span title="AI Cues">&#129504;</span>` : ""}
                  ${t.match_reason ? `<span class="muted" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:210px;" title="${esc(t.match_reason)}">${esc(t.match_reason)}</span>` : ""}
                </div>
              </div>
              <div class="queue-row-actions">
                ${isImmediateNext ? `<button class="queue-mini-btn primary" onclick="triggerDjMixNow()" title="Start beatmatched DJ transition into this track right now">&#127899;</button>` : ""}
                <button class="queue-mini-btn" ${canUp ? "" : "disabled"} onclick="queueMoveItem(${absIdx}, ${absIdx - 1})" title="Move up">&#9650;</button>
                <button class="queue-mini-btn" ${canDown ? "" : "disabled"} onclick="queueMoveItem(${absIdx}, ${absIdx + 1})" title="Move down">&#9660;</button>
                <button class="queue-mini-btn danger" onclick="queueRemoveItem(${absIdx})" title="Skip / Remove from queue">&times;</button>
              </div>
            </div>
          `;
        })
        .join("")
    : `<div class="muted" style="font-size:0.79rem;padding:12px 6px;text-align:center;">
        Queue is empty after this track. Pick from <strong>Live DJ Suggestions</strong> on the right or click <strong>+ Auto-Fill 3</strong>!
      </div>`;

  const historyHtml = history.length
    ? `
      <div class="queue-history-toggle">
        <button class="btn btn-sm" style="width:100%;font-size:0.74rem;" onclick="playerState.queueShowHistory = !playerState.queueShowHistory; renderQueueDrawer();">
          ${playerState.queueShowHistory ? "&#9652; Hide" : "&#9662; Show"} Previously Played (${history.length})
        </button>
        ${
          playerState.queueShowHistory
            ? `<div style="display:flex;flex-direction:column;gap:4px;margin-top:6px;">
                ${history
                  .map(
                    (t, hIdx) => `
                  <div class="queue-row is-history" onclick="queuePlayAt(${hIdx})" style="cursor:pointer;padding:5px 8px;">
                    <div class="queue-row-main">
                      <div class="queue-row-title" style="font-size:0.76rem;">${esc(t.label || t.file_path)}</div>
                    </div>
                    <span class="muted" style="font-size:0.7rem;">${t.bpm ? `${Math.round(t.bpm)} BPM` : ""} ${esc(t.camelot_key || "")}</span>
                  </div>
                `
                  )
                  .join("")}
              </div>`
            : ""
        }
      </div>
    `
    : "";

  // Build Right Column: Top 5 Live DJ Suggestions
  const anchorTrack = _getSuggestionAnchorTrack();
  const anchorLabel = anchorTrack ? (anchorTrack.label || anchorTrack.title || "Current Track") : "Library";

  let suggestionsHtml = "";
  if (playerState.djSuggestionsLoading) {
    suggestionsHtml = `<div class="muted" style="font-size:0.8rem;padding:18px 8px;text-align:center;">Scoring Camelot Key, BPM &amp; DJ Transition Brain...</div>`;
  } else if (!playerState.djSuggestions.length) {
    suggestionsHtml = `<div class="muted" style="font-size:0.8rem;padding:18px 8px;text-align:center;">No suggestions found yet. Make sure Loose Tracks have been scanned.</div>`;
  } else {
    suggestionsHtml = playerState.djSuggestions
      .map((s, sIdx) => {
        const pct = typeof s.match_pct === "number" ? s.match_pct : 80;
        const pctCls = pct >= 85 ? "" : "mid";
        const tags = Array.isArray(s.match_tags) && s.match_tags.length
          ? s.match_tags.slice(0, 3).map((tg) => `<span class="suggest-tag ${esc(tg.kind || "")}">${esc(tg.text)}</span>`).join("")
          : s.match_reason
            ? `<span class="suggest-tag">${esc(s.match_reason)}</span>`
            : "";
        return `
          <div class="suggest-card">
            <div class="queue-row-main" style="cursor:default;">
              <div class="queue-row-title" title="${esc(s.label)}">
                <span class="suggest-pct ${pctCls}">${pct}%</span>
                <span style="margin-left:5px;">${esc(s.label)}</span>
              </div>
              <div class="queue-row-sub" style="margin-top:4px;">
                ${s.bpm ? `<span class="badge badge-downloading" style="font-size:0.65rem;padding:1px 5px;">${Math.round(s.bpm)} BPM</span>` : ""}
                ${s.camelot_key ? `<span class="badge badge-unmixed" style="font-size:0.65rem;padding:1px 5px;">${esc(s.camelot_key)}</span>` : ""}
                ${renderEnergyBadge(s.energy_score, true)}
                ${tags}
              </div>
            </div>
            <div class="queue-row-actions">
              <button class="queue-mini-btn primary" onclick="queueInsertSuggestion(${sIdx}, 'next')" title="Insert as immediate next track (Deck B)">+ Next</button>
              <button class="queue-mini-btn" onclick="queueInsertSuggestion(${sIdx}, 'end')" title="Append to end of Up Next queue">+ End</button>
              <button class="queue-mini-btn" onclick="queueMixSuggestionNow(${sIdx})" title="Queue next &amp; immediately trigger beatmatched DJ transition!">&#127899;</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  body.innerHTML = `
    <div class="queue-drawer-grid">
      <div class="queue-col">
        <div class="queue-col-head">
          <span class="queue-col-title">&#127925; Queue &amp; Deck Order</span>
          <span class="muted" style="font-size:0.71rem;">Drag &#8942;&#8942; or use &#9650;/&#9660; to reorder</span>
        </div>
        <div class="queue-list">
          ${currentRowHtml}
          ${upcomingRowsHtml}
        </div>
        ${historyHtml}
      </div>

      <div class="queue-col">
        <div class="queue-col-head">
          <div>
            <div class="queue-col-title">&#10024; Live DJ Suggestions (Top 5)</div>
            <div class="muted" style="font-size:0.7rem;margin-top:2px;max-width:290px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(anchorLabel)}">
              Matching: <strong>${esc(anchorLabel)}</strong>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:4px;">
            <div class="pill-group" style="gap:2px;">
              <button class="pill-btn ${playerState.djSuggestAnchor === "current" ? "active" : ""}" style="padding:2px 7px;font-size:0.69rem;" onclick="setDjSuggestAnchor('current')" title="Suggest tracks that mix best out of the currently playing track">Current</button>
              <button class="pill-btn ${playerState.djSuggestAnchor === "tail" ? "active" : ""}" style="padding:2px 7px;font-size:0.69rem;" onclick="setDjSuggestAnchor('tail')" title="Suggest tracks that mix best after the last track in your Up Next queue">Queue End</button>
            </div>
            <button class="queue-mini-btn" onclick="refreshDjSuggestions(true)" title="Fetch 5 fresh harmonic alternatives">&#128260;</button>
          </div>
        </div>
        <div class="queue-list">
          ${suggestionsHtml}
        </div>
      </div>
    </div>
  `;
}

function switchDspDrawerTab(tab) {
  playerState.dspDrawerTab = tab;
  renderDspDrawer();
}

function setAudioSetting(key, val) {
  if (!window.CompilarrEngine) return;
  window.CompilarrEngine.updateSettings({ [key]: val });
  updatePlayerDspPills();
  renderDspDrawer();
  drawWaveform();
}

function setEqPresetUI(presetKey) {
  if (!window.CompilarrEngine) return;
  window.CompilarrEngine.applyEqPreset(presetKey);
  updatePlayerDspPills();
  renderDspDrawer();
}

function setEqBandUI(idx, val) {
  if (!window.CompilarrEngine) return;
  const num = parseFloat(val) || 0;
  window.CompilarrEngine.setEqBand(idx, num);
  const lbl = document.getElementById(`eq-val-${idx}`);
  if (lbl) lbl.textContent = `${num > 0 ? "+" : ""}${num.toFixed(1)}`;
  updatePlayerDspPills();
}

function setPreampUI(val) {
  if (!window.CompilarrEngine) return;
  const num = parseFloat(val) || 0;
  window.CompilarrEngine.updateSettings({ preampDb: num });
  const lbl = document.getElementById("eq-val-preamp");
  if (lbl) lbl.textContent = `${num > 0 ? "+" : ""}${num.toFixed(1)}`;
  updatePlayerDspPills();
}

async function _refreshDjTransitionStats() {
  const box = document.getElementById("dj-transition-stats-box");
  if (!box) return;
  try {
    const st = await api("/api/audio/transitions/stats");
    const lfmTag = st.lastfm_configured ? " • 🎵 Last.fm On" : "";
    if (!st.total_edges) {
      box.innerHTML = `No DJ transitions indexed yet — click <strong>Index Mix-Series</strong> or paste a DJ set!${lfmTag}`;
    } else {
      box.innerHTML = `<strong>${st.total_edges.toLocaleString()}</strong> transitions (${st.direct_transitions.toLocaleString()} direct A&rarr;B • Mix-Series: ${st.library_edges.toLocaleString()} • Pasted: ${st.pasted_edges.toLocaleString()})${lfmTag}`;
    }
  } catch (err) {
    box.textContent = "Transition graph ready.";
  }
}

async function rebuildDjTransitionGraphUI() {
  const btn = document.getElementById("btn-rebuild-transitions");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Indexing...";
  }
  try {
    const res = await api("/api/audio/transitions/rebuild", { method: "POST" });
    toast(
      `DJ Transition Brain indexed ${res.library_edges.toLocaleString()} transitions from ${res.sets_indexed} mix discs (${res.unique_tracks.toLocaleString()} tracks)!`,
      "success"
    );
    _refreshDjTransitionStats();
  } catch (err) {
    toast(err.message, "error");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = "&#128260; Index Mix-Series";
    }
  }
}

async function openPasteTracklistModal() {
  let statsHtml = "";
  try {
    const st = await api("/api/audio/transitions/stats");
    if (st.top_pairs && st.top_pairs.length) {
      statsHtml = `
        <div class="panel" style="margin-top:12px;padding:10px 12px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <strong style="font-size:0.82rem;">&#127942; Top Learned DJ Transitions (${st.total_edges.toLocaleString()} total)</strong>
            ${st.pasted_edges > 0 ? `<button class="btn btn-sm btn-danger" onclick="clearPastedTransitionsUI()">Clear Pasted Sets (${st.pasted_edges})</button>` : ""}
          </div>
          <div style="display:flex;flex-direction:column;gap:4px;font-size:0.78rem;">
            ${st.top_pairs
              .slice(0, 6)
              .map(
                (p) =>
                  `<div><strong>${esc(p.from)}</strong> &rarr; <strong>${esc(p.to)}</strong> <span class="badge badge-imported">${p.direct_count}x DJ</span> <span class="muted">${esc((p.sources || []).join(", "))}</span></div>`
              )
              .join("")}
          </div>
        </div>
      `;
    }
  } catch (_) {}

  openModal(
    "&#128203; Learn From DJ Tracklist",
    "Copy-paste any tracklist from 1001Tracklists, YouTube, SoundCloud, or a live DJ set. Deckarr learns which tracks mix best together!",
    `
      <div class="form-field" style="margin-bottom:10px;">
        <label>Set / Mix Name (shown in Auto-DJ match badge)</label>
        <input type="text" id="paste-tl-name" placeholder="e.g. Armin van Buuren @ ASOT 1000 / Tiesto Magik" />
      </div>
      <div class="form-field">
        <label>Tracklist (one track per line: '01. Artist - Title' or '[12:34] Artist - Title [Label]')</label>
        <textarea id="paste-tl-text" rows="10" style="width:100%;font-family:monospace;font-size:0.8rem;" placeholder="01. Above &amp; Beyond - Alone Tonight&#10;02. OceanLab - Satellite (Original Above &amp; Beyond Mix)&#10;03. Gareth Emery - Exposure&#10;..."></textarea>
      </div>
      ${statsHtml}
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="submitPastedTracklist()">&#129504; Learn Transitions</button>
    `
  );
}

async function submitPastedTracklist() {
  const set_name = (document.getElementById("paste-tl-name")?.value || "").trim() || "Custom DJ Set";
  const tracklist_text = (document.getElementById("paste-tl-text")?.value || "").trim();
  if (!tracklist_text) return toast("Paste a tracklist first", "error");
  try {
    const res = await api("/api/audio/transitions/paste", {
      method: "POST",
      body: JSON.stringify({ set_name, tracklist_text }),
    });
    toast(
      `Learned ${res.tracks_parsed} tracks (${res.edges_created + res.edges_updated} transitions; ${res.matched_in_library} tracks already in your Loose Tracks)!`,
      "success"
    );
    closeModal();
    _refreshDjTransitionStats();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function clearPastedTransitionsUI() {
  if (!confirm("Remove all manually pasted DJ tracklist transitions? (Your Mix-Series transitions stay intact.)")) return;
  try {
    const res = await api("/api/audio/transitions/pasted", { method: "DELETE" });
    toast(`Cleared ${res.deleted_edges} pasted transition edge(s).`, "info");
    closeModal();
    _refreshDjTransitionStats();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function saveCurrentTrackCue(which, explicitSec = null) {
  const tr = playerState.queue[playerState.index];
  const audio = _getAudioEl();
  if (!tr || !tr.file_path || !audio) return toast("Play a track first to set IN/OUT cues.", "error");
  const sec = explicitSec !== null ? explicitSec : audio.currentTime || 0;
  try {
    const body = { file_path: tr.file_path, snap_to_downbeat: true };
    if (which === "in") body.mix_in_sec = sec;
    else body.mix_out_sec = sec;
    const res = await api("/api/audio/cues", { method: "POST", body: JSON.stringify(body) });
    playerState.mixInSec = res.mix_in_sec;
    playerState.mixOutSec = res.mix_out_sec;
    playerState.cueSource = res.cue_source || "manual";
    tr.mix_in_sec = res.mix_in_sec;
    tr.mix_out_sec = res.mix_out_sec;
    if (window.CompilarrEngine) {
      window.CompilarrEngine.setActiveTrackMeta({
        mix_in_sec: res.mix_in_sec,
        mix_out_sec: res.mix_out_sec,
        cue_source: res.cue_source,
      });
    }
    toast(
      `Saved ${which === "in" ? "Mix-In" : "Mix-Out"} cue at ${formatDurationSec(which === "in" ? res.mix_in_sec : res.mix_out_sec)}!`,
      "success"
    );
    drawWaveform();
    if (playerState.dspDrawerOpen) renderDspDrawer();
  } catch (err) {
    toast(`Cue save error: ${err.message}`, "error");
  }
}

async function resetCurrentTrackCues() {
  const tr = playerState.queue[playerState.index];
  if (!tr || !tr.file_path) return;
  try {
    const res = await api("/api/audio/cues", {
      method: "POST",
      body: JSON.stringify({ file_path: tr.file_path, reset_to_auto: true }),
    });
    playerState.mixInSec = res.mix_in_sec;
    playerState.mixOutSec = res.mix_out_sec;
    playerState.cueSource = res.cue_source;
    if (window.CompilarrEngine) {
      window.CompilarrEngine.setActiveTrackMeta({
        mix_in_sec: res.mix_in_sec,
        mix_out_sec: res.mix_out_sec,
        cue_source: res.cue_source,
      });
    }
    toast("Reset cues back to automatic AI/detected values.", "info");
    drawWaveform();
    if (playerState.dspDrawerOpen) renderDspDrawer();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function runAiStructureOnCurrentTrack(force = false) {
  const tr = playerState.queue[playerState.index];
  if (!tr || !tr.file_path) return toast("Play a track first.", "error");
  const btn = document.getElementById("dsp-ai-scan-btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "🧠 Analyzing AI structure (~10-20s)...";
  }
  try {
    const res = await api(`/api/audio/ai-structure/analyze?path=${encodeURIComponent(tr.file_path)}&force=${force}`, {
      method: "POST",
    });
    if (playerState.queue[playerState.index]?.file_path === tr.file_path) {
      playerState.bpm = res.bpm ?? playerState.bpm;
      playerState.beatOffsetSec = res.beat_offset_sec ?? playerState.beatOffsetSec;
      playerState.mixInSec = res.mix_in_sec ?? playerState.mixInSec;
      playerState.mixOutSec = res.mix_out_sec ?? playerState.mixOutSec;
      playerState.segments = Array.isArray(res.segments) ? res.segments : [];
      playerState.downbeats = Array.isArray(res.downbeats) ? res.downbeats : [];
      playerState.cueSource = res.cue_source || "ai_allin1";
      playerState.aiAnalyzed = true;
      if (window.CompilarrEngine) {
        window.CompilarrEngine.setActiveTrackMeta(res);
      }
      _updatePlayerAnalysisBadges();
      drawWaveform();
      if (playerState.dspDrawerOpen) renderDspDrawer();
    }
    toast(
      `🧠 AI Structure done! ${res.segments?.length || 0} sections, ${res.downbeats?.length || 0} bar-1 downbeats (IN: ${formatDurationSec(res.mix_in_sec || 0)}, OUT: ${formatDurationSec(res.mix_out_sec || 0)})`,
      "success"
    );
  } catch (err) {
    toast(`AI Structure error: ${err.message}`, "error");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "🧠 AI Scan Track";
    }
  }
}

function renderDspDrawer() {
  const body = document.getElementById("dsp-drawer-body");
  const engine = window.CompilarrEngine;
  if (!body || !engine) return;
  const s = engine.settings;

  document.querySelectorAll("#dsp-drawer-tabs .pill-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.dspTab === playerState.dspDrawerTab);
  });

  if (playerState.dspDrawerTab === "automix") {
    const lufsText =
      typeof playerState.loudnessLufs === "number"
        ? `${playerState.loudnessLufs.toFixed(1)} LUFS (Gain ${playerState.replaygainDb >= 0 ? "+" : ""}${(playerState.replaygainDb || 0).toFixed(1)} dB)`
        : "Analyzes automatically on playback";
    const cueSrcMap = {
      manual: "✋ Manual",
      dj_tag: "🏷 DJ Tag / Rekordbox",
      ai_allin1: "🧠 AI (allin1)",
      heuristic: "⚡ Fast Estimate",
    };
    const cueSrcLabel = cueSrcMap[playerState.cueSource] || "⚡ Fast Estimate";
    const cuesText =
      typeof playerState.mixOutSec === "number"
        ? `IN: ${formatDurationSec(playerState.mixInSec || 0)} • OUT: ${formatDurationSec(playerState.mixOutSec)} • ${cueSrcLabel}`
        : "Auto-detected per track";
    const segSummary =
      Array.isArray(playerState.segments) && playerState.segments.length
        ? `${playerState.segments.length} AI sections • ${playerState.downbeats?.length || 0} downbeats`
        : "No AI structure scan yet (click AI Scan Track or batch-scan in Loose Tracks)";

    body.innerHTML = `
      <div class="dsp-grid">
        <div class="dsp-card">
          <h4>Playback &amp; Transition Mode</h4>
          <div class="pill-group" style="margin-bottom:10px;">
            <button class="pill-btn ${s.mode === "direct" ? "active" : ""}" onclick="setAudioSetting('mode','direct')">Direct (Bypass DSP)</button>
            <button class="pill-btn ${s.mode === "gapless" ? "active" : ""}" onclick="setAudioSetting('mode','gapless')">Gapless (0 ms)</button>
            <button class="pill-btn ${s.mode === "crossfade" ? "active" : ""}" onclick="setAudioSetting('mode','crossfade')">Crossfade</button>
            <button class="pill-btn ${s.mode === "automix" ? "active" : ""}" onclick="setAudioSetting('mode','automix')">&#127911; DJ Automix</button>
          </div>
          ${
            s.mode === "crossfade"
              ? `<div style="margin-top:8px;">
                  <div class="dsp-toggle-row"><span>Crossfade Duration</span><strong>${s.crossfadeSec}s</strong></div>
                  <input type="range" min="2" max="16" step="1" value="${s.crossfadeSec}" oninput="setAudioSetting('crossfadeSec', parseInt(this.value,10))" />
                 </div>`
              : ""
          }
          ${
            s.mode === "automix"
              ? `<div style="margin-top:8px;">
                  <div class="dsp-toggle-row"><span>DJ Phrase Length</span></div>
                  <div class="pill-group">
                    <button class="pill-btn ${s.automixBeats === 16 ? "active" : ""}" onclick="setAudioSetting('automixBeats',16)">16 Beats (Quick)</button>
                    <button class="pill-btn ${s.automixBeats === 32 ? "active" : ""}" onclick="setAudioSetting('automixBeats',32)">32 Beats (Trance)</button>
                    <button class="pill-btn ${s.automixBeats === 64 ? "active" : ""}" onclick="setAudioSetting('automixBeats',64)">64 Beats (Long Blend)</button>
                  </div>
                  <div class="dsp-toggle-row" style="margin-top:8px;"><span>DJ Transition Style</span></div>
                  <div class="pill-group">
                    <button class="pill-btn ${(s.automixStyle || "smart") === "smart" ? "active" : ""}" onclick="setAudioSetting('automixStyle','smart')" title="Automatically picks &amp; varies the best DJ transition style per track pair">&#129504; Smart Auto</button>
                    <button class="pill-btn ${s.automixStyle === "bass_swap" ? "active" : ""}" onclick="setAudioSetting('automixStyle','bass_swap')" title="Classic Trance 260 Hz Isolator Bass-Swap + HPF out">&#127899; Bass-Swap</button>
                    <button class="pill-btn ${s.automixStyle === "echo_out" ? "active" : ""}" onclick="setAudioSetting('automixStyle','echo_out')" title="Pioneer DJM 3/4-beat tempo-synced Echo Out + HPF">&#127754; Echo Out</button>
                    <button class="pill-btn ${s.automixStyle === "filter_blend" ? "active" : ""}" onclick="setAudioSetting('automixStyle','filter_blend')" title="Silky LPF In / HPF Out Dual Filter Blend (Progressive/Deep)">&#127898; Filter Blend</button>
                    <button class="pill-btn ${s.automixStyle === "drop_swap" ? "active" : ""}" onclick="setAudioSetting('automixStyle','drop_swap')" title="Energetic Phrase Cut / Drop-Swap on Bar 1 with Echo tail">&#9889; Drop-Swap</button>
                    <button class="pill-btn ${s.automixStyle === "wash" ? "active" : ""}" onclick="setAudioSetting('automixStyle','wash')" title="Lush Stereo Hall Reverb Breakdown Wash (Vocal/Uplifting)">&#10024; Breakdown Wash</button>
                  </div>
                  <div class="muted" style="font-size:0.74rem;margin-top:6px;">${esc(cuesText)}</div>
                  <div class="muted" style="font-size:0.71rem;margin-top:2px;">${esc(segSummary)}</div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
                    <button class="btn btn-sm" onclick="saveCurrentTrackCue('in')" title="Set current playhead as Mix-In (or Shift+Click on waveform)">[ Set IN</button>
                    <button class="btn btn-sm" onclick="saveCurrentTrackCue('out')" title="Set current playhead as Mix-Out (or Alt+Click on waveform)">Set OUT ]</button>
                    <button class="btn btn-sm btn-primary" id="dsp-ai-scan-btn" onclick="runAiStructureOnCurrentTrack(false)" title="Analyze exact Intro/Drop/Outro &amp; Bar-1 Downbeats with allin1 AI">&#129504; AI Scan Track</button>
                    ${playerState.cueSource === "manual" ? `<button class="btn btn-sm" onclick="resetCurrentTrackCues()" title="Revert manual cues back to AI cues">&#8634; Auto</button>` : ""}
                  </div>
                  <div class="muted" style="font-size:0.69rem;margin-top:4px;">Tip: <strong>Shift+Click</strong> waveform = Set IN • <strong>Alt+Click</strong> = Set OUT</div>
                 </div>`
              : `<div class="muted" style="font-size:0.76rem;margin-top:6px;">
                  ${s.mode === "direct" ? "Pure lossless pass-through — bypasses EQ, ReplayGain &amp; Limiter. (Note: true WASAPI Exclusive hardware bit-perfect will arrive in the Windows Desktop app.)" : "Dual-Deck pre-roll delivers seamless 0 ms transitions between tracks."}
                 </div>`
          }
        </div>

        <div class="dsp-card">
          <h4>Trance DJ Techniques (Automix)</h4>
          <label class="dsp-toggle-row">
            <span>Infinite Auto-DJ (Auto-pick next Camelot &amp; BPM track)</span>
            <input type="checkbox" ${s.autoDj ? "checked" : ""} onchange="setAudioSetting('autoDj', this.checked)" />
          </label>
          <label class="dsp-toggle-row">
            <span>Beatmatch BPM Sync + Live Jog-Wheel Phase-Lock</span>
            <input type="checkbox" ${s.beatmatch ? "checked" : ""} onchange="setAudioSetting('beatmatch', this.checked)" />
          </label>
          <label class="dsp-toggle-row">
            <span>Pioneer DJM Isolator Bass-Swap (260 Hz kick handover)</span>
            <input type="checkbox" ${s.bassSwap ? "checked" : ""} onchange="setAudioSetting('bassSwap', this.checked)" />
          </label>
          <label class="dsp-toggle-row">
            <span>Pioneer HPF Filter Sweep on outgoing track</span>
            <input type="checkbox" ${s.hpfSweep ? "checked" : ""} onchange="setAudioSetting('hpfSweep', this.checked)" />
          </label>
          <label class="dsp-toggle-row">
            <span>Smart Beat-Active Mix-In / Mix-Out cue points</span>
            <input type="checkbox" ${s.smartCues ? "checked" : ""} onchange="setAudioSetting('smartCues', this.checked)" />
          </label>
          <div class="dsp-toggle-row" style="margin-top:8px;"><span>DJ Set Arc (Energy 1–10 Progression)</span></div>
          <div class="pill-group">
            <button class="pill-btn ${(s.setArc || "auto") === "auto" ? "active" : ""}" onclick="setDjSetArc('auto')" title="Balanced natural energy flow (±1 around current track)">&#9878; Natural</button>
            <button class="pill-btn ${s.setArc === "warmup" ? "active" : ""}" onclick="setDjSetArc('warmup')" title="Gradual build from deep warm-up (E4) to driving club groove (E7)">&#127749; Warm-Up</button>
            <button class="pill-btn ${s.setArc === "peak_time" ? "active" : ""}" onclick="setDjSetArc('peak_time')" title="High-energy club &amp; festival bangers (E8–E10)">&#128293; Peak-Time</button>
            <button class="pill-btn ${s.setArc === "wave" ? "active" : ""}" onclick="setDjSetArc('wave')" title="Festival rollercoaster: climbs to E9 peak, melodic E5 breather, then climax">&#127754; Wave</button>
            <button class="pill-btn ${s.setArc === "afterhours" ? "active" : ""}" onclick="setDjSetArc('afterhours')" title="Smooth late-night wind-down from E6 toward deep E3–E4 grooves">&#127769; Afterhours</button>
          </div>
        </div>

        <div class="dsp-card">
          <h4>ReplayGain / Loudness Normalization</h4>
          <div class="pill-group" style="margin-bottom:8px;">
            <button class="pill-btn ${s.replayGain === "off" ? "active" : ""}" onclick="setAudioSetting('replayGain','off')">Off</button>
            <button class="pill-btn ${s.replayGain === "lufs14" ? "active" : ""}" onclick="setAudioSetting('replayGain','lufs14')">-14 LUFS (Club)</button>
            <button class="pill-btn ${s.replayGain === "lufs16" ? "active" : ""}" onclick="setAudioSetting('replayGain','lufs16')">-16 LUFS (Audiophile)</button>
          </div>
          <div class="muted" style="font-size:0.76rem;margin-top:6px;">
            <strong>Current Track:</strong> ${esc(lufsText)}
          </div>
          <div class="muted" style="font-size:0.74rem;margin-top:4px;">
            Automatically balances quiet 90s masters &amp; loud modern releases with True-Peak clipping protection.
          </div>
        </div>

        <div class="dsp-card">
          <h4>&#127911; DJ Transition Brain (Real DJ Sets)</h4>
          <div class="muted" id="dj-transition-stats-box" style="font-size:0.76rem;margin-bottom:8px;">
            Loading learned DJ transitions...
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm btn-primary" id="btn-rebuild-transitions" onclick="rebuildDjTransitionGraphUI()" title="Scan all Mix-Series, Compilations &amp; .cue sheets to learn real back-to-back DJ transitions">&#128260; Index Mix-Series</button>
            <button class="btn btn-sm" onclick="openPasteTracklistModal()" title="Paste any 1001Tracklists, YouTube or SoundCloud tracklist to train Auto-DJ">&#128203; Paste Tracklist</button>
          </div>
          <div class="muted" style="font-size:0.71rem;margin-top:6px;">
            Auto-DJ boosts tracks that real DJs actually mixed back-to-back (plus optional Last.fm key in Settings).
          </div>
        </div>
      </div>
    `;
    _refreshDjTransitionStats();
    return;
  }

  // Tab 2: Advanced DSP & 10-Band Equalizer
  const presets = window.COMPILARR_EQ_PRESETS || {};
  const labels = window.COMPILARR_EQ_LABELS || [];
  const preamp = Number(s.preampDb) || 0;

  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
      <div class="pill-group">
        ${Object.entries(presets)
          .map(
            ([key, p]) =>
              `<button class="pill-btn ${s.eqPreset === key ? "active" : ""}" onclick="setEqPresetUI('${key}')">${esc(p.name)}</button>`
          )
          .join("")}
      </div>
      <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:0.82rem;">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" ${s.crossfeed ? "checked" : ""} onchange="setAudioSetting('crossfeed', this.checked)" style="width:auto;" />
          <span>Headphone Crossfeed</span>
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" ${s.dspBypass || s.mode === "direct" ? "checked" : ""} onchange="setAudioSetting('dspBypass', this.checked)" style="width:auto;" />
          <span>Bypass All DSP (Direct)</span>
        </label>
        <button class="btn btn-sm" onclick="setEqPresetUI('flat')">Reset Flat</button>
      </div>
    </div>

    <div class="eq-rack" style="${s.dspBypass || s.mode === "direct" ? "opacity:0.45;pointer-events:none;" : ""}">
      <div class="eq-col eq-preamp">
        <span class="eq-val" id="eq-val-preamp">${preamp > 0 ? "+" : ""}${preamp.toFixed(1)}</span>
        <div class="eq-slider-wrap">
          <input type="range" class="eq-vslider" min="-12" max="12" step="0.5" value="${preamp}" oninput="setPreampUI(this.value)" />
        </div>
        <span class="eq-freq">Pre</span>
      </div>
      ${labels
        .map((lbl, idx) => {
          const g = Number(s.eqGains[idx]) || 0;
          return `
          <div class="eq-col">
            <span class="eq-val" id="eq-val-${idx}">${g > 0 ? "+" : ""}${g.toFixed(1)}</span>
            <div class="eq-slider-wrap">
              <input type="range" class="eq-vslider" min="-12" max="12" step="0.5" value="${g}" oninput="setEqBandUI(${idx}, this.value)" />
            </div>
            <span class="eq-freq">${lbl}</span>
          </div>`;
        })
        .join("")}
    </div>
  `;
}

/* --- Reusable Server Folder Browser Modal (Lidarr/Sonarr-style) --- */

let _fsTargetInputId = null;
let _fsCurrentPath = "";
let _fsOnSelectCallback = null;

async function openFolderBrowser(targetInputId, onSelectCallback = null) {
  _fsTargetInputId = targetInputId;
  _fsOnSelectCallback = onSelectCallback;
  const currentVal = document.getElementById(targetInputId)?.value?.trim() || "";
  openModal(
    "Select Server Folder",
    "Browse mounted TrueNAS / Docker folders inside Deckarr.",
    `<div class="loading-state">Loading mounted directories...</div>`
  );
  await loadFolderBrowserPath(currentVal);
}

async function loadFolderBrowserPath(path) {
  try {
    const data = await api(`/api/fs/browse?path=${encodeURIComponent(path || "")}`);
    _fsCurrentPath = data.current_path;
    const statusText = data.error
      ? `<span class="path-status err">&#10005; ${esc(data.error)}</span>`
      : data.writable
        ? `<span class="path-status ok">&#10003; Writable • ${formatBytes(data.free_bytes)} free</span>`
        : `<span class="path-status warn">&#9888; Read-only directory</span>`;

    const quickHtml = (data.quick_roots || [])
      .map(
        (r) =>
          `<button class="pill-btn ${r.path === data.current_path ? "active" : ""}" onclick="loadFolderBrowserPath(${jsStr(r.path)})">${esc(r.label)}</button>`
      )
      .join("");

    const rowsHtml = [];
    if (data.parent_path) {
      rowsHtml.push(`
        <div class="fs-item" onclick="loadFolderBrowserPath(${jsStr(data.parent_path)})">
          <div class="fs-item-name"><span>&#11014;</span><strong>.. (Parent folder)</strong></div>
          <span class="muted">${esc(data.parent_path)}</span>
        </div>
      `);
    }
    for (const d of data.directories || []) {
      rowsHtml.push(`
        <div class="fs-item" onclick="loadFolderBrowserPath(${jsStr(d.path)})">
          <div class="fs-item-name"><span>&#128193;</span><span>${esc(d.name)}</span></div>
          <span class="badge ${d.writable ? "badge-imported" : "badge-unmonitored"}">${d.writable ? "writable" : "read-only"}</span>
        </div>
      `);
    }
    if (!data.directories.length && !data.parent_path) {
      rowsHtml.push(`<div class="empty-state" style="border:none;">No subdirectories found.</div>`);
    }

    document.getElementById("modal-subtitle").textContent = `Current folder: ${data.current_path}`;
    document.getElementById("modal-body").innerHTML = `
      <div style="margin-bottom:10px;">
        <div class="muted" style="margin-bottom:6px;">Quick jump to mounted Docker folders:</div>
        <div class="pill-group">${quickHtml}</div>
      </div>
      <div class="input-with-btn">
        <input type="text" id="fs-path-bar" value="${esc(data.current_path)}" autocomplete="off" />
        <button class="btn" onclick="loadFolderBrowserPath(document.getElementById('fs-path-bar').value.trim())">Go</button>
        <button class="btn" onclick="promptNewFolderInBrowser()">+ New Folder</button>
      </div>
      ${statusText}
      <div class="fs-browser-list">${rowsHtml.join("")}</div>
    `;
    document.getElementById("fs-path-bar").addEventListener("keydown", (e) => {
      if (e.key === "Enter") loadFolderBrowserPath(e.target.value.trim());
    });
    document.getElementById("modal-footer").innerHTML = `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="confirmFolderSelection()">&#10003; Select This Folder</button>
    `;
  } catch (err) {
    document.getElementById("modal-body").innerHTML = `<div class="empty-state">Error browsing filesystem: ${esc(err.message)}</div>`;
  }
}

async function promptNewFolderInBrowser() {
  const name = prompt(`Create new subfolder inside:\n${_fsCurrentPath}\n\nFolder name:`);
  if (!name || !name.trim()) return;
  const joined = `${_fsCurrentPath.replace(/\/+$/, "")}/${name.trim()}`;
  try {
    const res = await api("/api/fs/mkdir", {
      method: "POST",
      body: JSON.stringify({ path: joined }),
    });
    toast(`Created folder: ${res.path}`, "success");
    await loadFolderBrowserPath(res.path);
  } catch (err) {
    toast(err.message, "error");
  }
}

function confirmFolderSelection() {
  const chosen = document.getElementById("fs-path-bar")?.value?.trim() || _fsCurrentPath;
  if (_fsTargetInputId) {
    const el = document.getElementById(_fsTargetInputId);
    if (el) el.value = chosen;
  }
  const cb = _fsOnSelectCallback;
  closeModal();
  if (typeof cb === "function") cb(chosen);
}

async function refreshSystemStatus() {
  try {
    const status = await api("/api/system/status");
    state.systemStatus = status;
    const setTxt = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };
    setTxt("badge-artist", status.artists_count ?? 0);
    setTxt("badge-mixed", status.mix_series_mixed_count ?? status.mix_series_count ?? 0);
    setTxt("badge-unmixed", status.mix_series_unmixed_count ?? status.mix_series_count ?? 0);
    setTxt("badge-comp", status.compilations_count ?? 0);
    setTxt("badge-wanted", status.wanted_count ?? 0);
    setTxt("badge-queue", status.queue_count ?? 0);
    setTxt("stat-imported", `${status.imported_count} / ${status.releases_count}`);
    setTxt("stat-stack", `${status.indexers_count} / ${status.clients_count}`);
    setTxt("app-version", `Deckarr v${status.version}`);
  } catch (err) {
    console.error("Status fetch error:", err);
  }
}

/* --- Navigation (with URL hash persistence so Refresh & Back/Forward stay on the exact page) --- */

const VALID_VIEWS = new Set([
  "folder-artist",
  "folder-mixed",
  "folder-unmixed",
  "folder-comp",
  "series-detail",
  "add",
  "wanted",
  "calendar",
  "loose",
  "activity",
  "import",
  "settings",
]);

let _suppressHashChange = false;

function _buildRouteHash() {
  if (state.view === "series-detail" && state.selectedSeriesId) {
    const ed = state.detailEditionFilter && state.detailEditionFilter !== "all" ? `/${state.detailEditionFilter}` : "";
    return `#series-detail/${state.selectedSeriesId}${ed}`;
  }
  if (state.view === "settings" && state.settingsTab) {
    return `#settings/${state.settingsTab}`;
  }
  return `#${state.view || "folder-artist"}`;
}

function _syncRouteHash() {
  const desired = _buildRouteHash();
  if (window.location.hash !== desired) {
    _suppressHashChange = true;
    window.location.hash = desired;
    setTimeout(() => {
      _suppressHashChange = false;
    }, 0);
  }
}

function _parseRouteFromHash() {
  const raw = (window.location.hash || "").replace(/^#\/?/, "").trim();
  if (!raw) return { view: "folder-artist", opts: {} };
  const parts = raw.split("/").filter(Boolean);
  const view = parts[0];
  if (!VALID_VIEWS.has(view)) return { view: "folder-artist", opts: {} };
  if (view === "series-detail" && parts[1]) {
    const id = parseInt(parts[1], 10);
    if (!Number.isNaN(id)) {
      return {
        view: "series-detail",
        opts: { seriesId: id, editionFilter: parts[2] || "all" },
      };
    }
    return { view: "folder-artist", opts: {} };
  }
  if (view === "settings" && parts[1]) {
    return { view: "settings", opts: { settingsTab: parts[1] } };
  }
  return { view, opts: {} };
}

function navigate(view, opts = {}) {
  if (view === "series") view = state.lastFolderView || "folder-mixed";
  if (view.startsWith("folder-")) state.lastFolderView = view;
  state.view = view;
  if (opts.seriesId !== undefined) state.selectedSeriesId = opts.seriesId;
  if (opts.editionFilter !== undefined) state.detailEditionFilter = opts.editionFilter;
  else if (view !== "series-detail") state.detailEditionFilter = "all";
  if (opts.settingsTab) state.settingsTab = opts.settingsTab;

  if (!opts.skipHashSync) _syncRouteHash();

  document.querySelectorAll(".nav-item").forEach((btn) => {
    const targetNav = view === "series-detail" ? state.lastFolderView : view;
    btn.classList.toggle("active", btn.dataset.view === targetNav);
  });
  renderView();
}

async function renderView() {
  await refreshSystemStatus();
  if (state.view === "folder-artist") return renderFolderLibrary("artist");
  if (state.view === "folder-mixed") return renderFolderLibrary("series_mixed");
  if (state.view === "folder-unmixed") return renderFolderLibrary("series_unmixed");
  if (state.view === "folder-comp") return renderFolderLibrary("compilation");
  if (state.view === "series-detail") return renderSeriesDetail(state.selectedSeriesId);
  if (state.view === "add") return renderAddSeries();
  if (state.view === "wanted") return renderWanted();
  if (state.view === "calendar") return renderCalendar();
  if (state.view === "loose") return renderLooseTracks();
  if (state.view === "dj-sets") return renderDjSetsView();
  if (state.view === "charts") return renderElectronicChartsView();
  if (state.view === "activity") return renderActivity();
  if (state.view === "import") return renderManualImport();
  if (state.view === "settings") return renderSettings();
}

/* --- 1. Folder Library Views (Artist Albums, Series Mixed/Unmixed, Compilations) --- */

const FOLDER_VIEW_META = {
  artist: {
    title: "Artist Albums",
    subtitle: "Electronic & Trance artist studio albums from your Artist Albums folder.",
    entryKind: "artist",
    editionFilter: "all",
    scanScope: "artist",
  },
  series_mixed: {
    title: "Series (Mixed)",
    subtitle: "Continuous DJ-mix editions of your Mix Series.",
    entryKind: "series",
    editionFilter: "mixed",
    scanScope: "series_mixed",
  },
  series_unmixed: {
    title: "Series (Unmixed)",
    subtitle: "Unmixed / extended-track editions of your Mix Series.",
    entryKind: "series",
    editionFilter: "unmixed",
    scanScope: "series_unmixed",
  },
  compilation: {
    title: "Compilations",
    subtitle: "Standard compilations (e.g. Trancemaster, World of Trance) ready to curate into Loose Tracks.",
    entryKind: "compilation",
    editionFilter: "all",
    scanScope: "compilation",
  },
};

async function scanExistingLibraryNow(scope = "all") {
  toast("Scanning existing folders on disk...");
  try {
    const res = await api(`/api/library/scan?scope=${encodeURIComponent(scope)}`, { method: "POST" });
    toast(
      `Scan complete: +${res.series_added} series/artists, +${res.releases_added} albums (${res.releases_updated} updated).`,
      "success"
    );
    renderView();
  } catch (err) {
    toast(err.message, "error");
  }
}

let _tracklistJobTimer = null;
let _wasTracklistJobRunning = false;

async function startBulkTracklistFetch(scope, seriesId = null, forceRematch = false) {
  const params = new URLSearchParams({
    scope,
    only_missing: forceRematch ? "false" : "true",
    force_rematch: forceRematch ? "true" : "false",
  });
  if (seriesId !== null && seriesId !== undefined) params.set("series_id", String(seriesId));
  try {
    const res = await api(`/api/releases/tracklists/fetch-bulk?${params.toString()}`, { method: "POST" });
    toast(res.message, res.started ? "info" : "success");
    if (res.started) {
      _wasTracklistJobRunning = true;
      updateTracklistJobBanner(res);
      ensureTracklistJobPolling();
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

async function cancelBulkTracklistJob() {
  try {
    const res = await api("/api/releases/tracklists/job/cancel", { method: "POST" });
    toast(res.message, "info");
  } catch (err) {
    toast(err.message, "error");
  }
}

function updateTracklistJobBanner(st) {
  const banner = document.getElementById("job-banner");
  if (!banner) return;
  if (!st || !st.running) {
    banner.classList.add("hidden");
    return;
  }
  banner.classList.remove("hidden");
  document.getElementById("job-banner-title").textContent =
    `Fetching Tracklists (${st.scope_label}): ${st.processed} / ${st.total} (${st.percent}%)`;
  document.getElementById("job-banner-detail").textContent =
    `Matched: ${st.matched} • Unmatched: ${st.failed}` + (st.current_album ? ` • Now: ${st.current_album}` : "");
  document.getElementById("job-banner-fill").style.width = `${st.percent || 0}%`;
}

function ensureTracklistJobPolling() {
  if (_tracklistJobTimer) return;
  _tracklistJobTimer = setInterval(async () => {
    try {
      const st = await api("/api/releases/tracklists/job");
      updateTracklistJobBanner(st);
      if (!st.running) {
        clearInterval(_tracklistJobTimer);
        _tracklistJobTimer = null;
        if (_wasTracklistJobRunning) {
          _wasTracklistJobRunning = false;
          toast(
            `Tracklists finished (${st.scope_label}): ${st.matched} matched, ${st.failed} unmatched.`,
            st.matched > 0 ? "success" : "info"
          );
          if (state.view === "series-detail") renderSeriesDetail(state.selectedSeriesId);
        }
      }
    } catch (_) {}
  }, 2000);
}

async function renderFolderLibrary(mode) {
  const meta = FOLDER_VIEW_META[mode] || FOLDER_VIEW_META.series_mixed;
  setHeader(
    meta.title,
    meta.subtitle,
    `
      <button class="btn" onclick="scanExistingLibraryNow(${jsStr(meta.scanScope)})">&#128269; Scan This Folder</button>
      <button class="btn" onclick="startBulkTracklistFetch(${jsStr(meta.scanScope)}, null)" title="Fetch official Discogs/MusicBrainz tracklists for all albums in this folder">&#128203; Fetch Tracklists</button>
      <button class="btn" onclick="scanExistingLibraryNow('all')">&#8635; Scan All Folders</button>
      <button class="btn btn-primary" onclick="navigate('add')">+ Add New</button>
    `
  );
  const container = document.getElementById("view-container");
  container.innerHTML = `<div class="loading-state">Loading ${esc(meta.title)}...</div>`;

  try {
    const rawList = await api(`/api/series?entry_kind=${encodeURIComponent(meta.entryKind)}`);
    if (mode === "series_mixed") {
      state.seriesList = rawList.filter(
        (s) => (s.mixed_total || 0) > 0 || ["mixed", "both", "both_force"].includes((s.edition_mode || "").toLowerCase())
      );
    } else if (mode === "series_unmixed") {
      state.seriesList = rawList.filter(
        (s) => (s.unmixed_total || 0) > 0 || ["unmixed", "both", "both_force"].includes((s.edition_mode || "").toLowerCase())
      );
    } else {
      state.seriesList = rawList;
    }
  } catch (err) {
    container.innerHTML = `<div class="empty-state">Failed to load library: ${esc(err.message)}</div>`;
    return;
  }

  if (!state.seriesList.length) {
    container.innerHTML = `
      <div class="empty-state">
        <h3 style="margin-bottom:8px;color:var(--text-main);">No entries in ${esc(meta.title)} yet</h3>
        <p style="margin-bottom:16px;">Already have music in this TrueNAS folder? Click <strong>Scan This Folder</strong> to import everything from disk in seconds, or add a new entry via MusicBrainz &amp; Discogs.</p>
        <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
          <button class="btn btn-primary" onclick="scanExistingLibraryNow(${jsStr(meta.scanScope)})">&#128269; Scan Existing ${esc(meta.title)} on Disk</button>
          <button class="btn" onclick="navigate('add')">+ Add New</button>
        </div>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="toolbar">
      <input type="text" id="series-filter-input" placeholder="Filter ${esc(meta.title)} by name or genre..." style="max-width:340px;" />
      <select id="series-sort-select" style="max-width:220px;">
        <option value="title">Sort: Name (A–Z)</option>
        <option value="completion">Sort: Completion %</option>
        <option value="volumes">Sort: Most Releases</option>
        <option value="latest">Sort: Latest Year</option>
      </select>
    </div>
    <div class="series-grid" id="series-grid"></div>
  `;

  const paintGrid = () => {
    const q = document.getElementById("series-filter-input").value.toLowerCase();
    const sortBy = document.getElementById("series-sort-select").value;
    let list = [...state.seriesList];

    if (q) {
      list = list.filter(
        (s) => s.title.toLowerCase().includes(q) || (s.genres || []).join(" ").toLowerCase().includes(q)
      );
    }

    const getCounts = (s) => {
      if (mode === "series_mixed") return { done: s.mixed_imported || 0, total: s.mixed_total || 0 };
      if (mode === "series_unmixed") return { done: s.unmixed_imported || 0, total: s.unmixed_total || 0 };
      return { done: s.imported_releases + (s.curated_releases || 0), total: s.total_releases };
    };

    list.sort((a, b) => {
      const ca = getCounts(a);
      const cb = getCounts(b);
      if (sortBy === "completion") {
        const pa = ca.total ? ca.done / ca.total : 0;
        const pb = cb.total ? cb.done / cb.total : 0;
        return pb - pa;
      }
      if (sortBy === "volumes") return cb.total - ca.total;
      if (sortBy === "latest") return (b.latest_year || 0) - (a.latest_year || 0);
      return a.sort_title.localeCompare(b.sort_title);
    });

    const grid = document.getElementById("series-grid");
    if (!list.length) {
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">No items match your filter.</div>`;
      return;
    }

    grid.innerHTML = list
      .map((s) => {
        const { done, total } = getCounts(s);
        const pct = total > 0 ? Math.round((done / total) * 100) : 0;
        const kind = s.entry_kind || "series";
        const badgeLabel = mode === "series_mixed" ? "Mixed" : mode === "series_unmixed" ? "Unmixed" : KIND_LABELS[kind];
        const coverHtml = s.cover_url
          ? `<img src="${esc(s.cover_url)}" alt="${esc(s.title)}" loading="lazy" onerror="this.style.display='none'" />`
          : `<div class="cover-placeholder">&#128191;</div>`;
        const incompleteWarnHtml =
          s.incomplete_releases > 0
            ? `<span class="cover-warn" title="${s.incomplete_releases} album(s) have missing tracks">&#9888; ${s.incomplete_releases} incomplete</span>`
            : "";
        return `
          <article class="series-card" onclick="navigate('series-detail', { seriesId: ${s.id}, editionFilter: ${jsStr(meta.editionFilter)} })">
            <div class="series-cover">
              ${coverHtml}
              <span class="cover-kind ${esc(kind)}">${esc(badgeLabel)}</span>
              <span class="cover-tag">${done} / ${total}</span>
              ${incompleteWarnHtml}
            </div>
            <div class="series-card-body">
              <div class="series-card-title">${esc(s.title)}</div>
              <div class="series-card-meta">
                <span>${esc((s.genres || []).slice(0, 2).join(" • ") || meta.title)}</span>
                <span>${s.latest_year || ""}</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill" style="width:${pct}%"></div>
              </div>
            </div>
          </article>
        `;
      })
      .join("");
  };

  document.getElementById("series-filter-input").addEventListener("input", paintGrid);
  document.getElementById("series-sort-select").addEventListener("change", paintGrid);
  paintGrid();
}

/* --- 2. Series / Compilation / Artist Detail --- */

function renderSeriesExternalLinks(series) {
  const kind = series.entry_kind || "series";
  const parts = [];

  // Discogs link(s)
  if (kind === "artist" && series.discogs_artist_id) {
    parts.push(
      `<a class="ext-link-pill hero-link linked-discogs" href="https://www.discogs.com/artist/${encodeURIComponent(series.discogs_artist_id)}" target="_blank" rel="noopener noreferrer" title="Open Discogs artist page">Discogs Artist &#8599;</a>`
    );
  } else {
    const rawQ = (series.discogs_query || series.title || "").trim();
    const queries = rawQ.split(",").map((x) => x.trim()).filter(Boolean);
    const primaryQ = queries[0] || series.title;
    parts.push(
      `<a class="ext-link-pill hero-link linked-discogs" href="https://www.discogs.com/search/?q=${encodeURIComponent(primaryQ)}&type=all" target="_blank" rel="noopener noreferrer" title="Open Discogs search for '${esc(primaryQ)}'">Discogs: ${esc(primaryQ)} &#8599;</a>`
    );
    for (const extraQ of queries.slice(1)) {
      parts.push(
        `<a class="ext-link-pill hero-link linked-discogs" href="https://www.discogs.com/search/?q=${encodeURIComponent(extraQ)}&type=all" target="_blank" rel="noopener noreferrer" title="Open Discogs search for '${esc(extraQ)}'">+ ${esc(extraQ)} &#8599;</a>`
      );
    }
  }

  // MusicBrainz link
  if (series.musicbrainz_series_id) {
    parts.push(
      `<a class="ext-link-pill hero-link linked-mb" href="https://musicbrainz.org/series/${encodeURIComponent(series.musicbrainz_series_id)}" target="_blank" rel="noopener noreferrer" title="Open linked MusicBrainz Series (${esc(series.musicbrainz_series_id)})">MusicBrainz Series &#8599;</a>`
    );
  } else if (series.musicbrainz_artist_id) {
    parts.push(
      `<a class="ext-link-pill hero-link linked-mb" href="https://musicbrainz.org/artist/${encodeURIComponent(series.musicbrainz_artist_id)}" target="_blank" rel="noopener noreferrer" title="Open linked MusicBrainz Artist (${esc(series.musicbrainz_artist_id)})">MusicBrainz Artist &#8599;</a>`
    );
  } else {
    const mbType = kind === "artist" ? "artist" : "release_group";
    const mbQ = (series.discogs_query || series.title || "").split(",")[0].trim() || series.title;
    parts.push(
      `<a class="ext-link-pill hero-link" href="https://musicbrainz.org/search?query=${encodeURIComponent(mbQ)}&type=${mbType}" target="_blank" rel="noopener noreferrer" title="Search '${esc(mbQ)}' on MusicBrainz">MusicBrainz Search &#8599;</a>`
    );
  }

  return `<div class="ext-links-row" style="margin-top:8px;">${parts.join("")}</div>`;
}

function renderReleaseExternalLinks(r, compact = true) {
  const titleQ = (r.title || "").trim();
  let dgUrl = `https://www.discogs.com/search/?q=${encodeURIComponent(titleQ)}&type=all`;
  let dgCls = "";
  let dgTitle = `Search '${titleQ}' on Discogs (not linked to an exact ID yet)`;
  if (r.discogs_master_id) {
    dgUrl = `https://www.discogs.com/master/${encodeURIComponent(r.discogs_master_id)}`;
    dgCls = "linked-discogs";
    dgTitle = `Open Discogs Master #${r.discogs_master_id}`;
  } else if (r.discogs_release_id) {
    dgUrl = `https://www.discogs.com/release/${encodeURIComponent(r.discogs_release_id)}`;
    dgCls = "linked-discogs";
    dgTitle = `Open Discogs Release #${r.discogs_release_id}`;
  }

  let mbUrl = `https://musicbrainz.org/search?query=${encodeURIComponent(titleQ)}&type=release_group`;
  let mbCls = "";
  let mbTitle = `Search '${titleQ}' on MusicBrainz (not linked to an exact ID yet)`;
  if (r.musicbrainz_release_id) {
    mbUrl = `https://musicbrainz.org/release/${encodeURIComponent(r.musicbrainz_release_id)}`;
    mbCls = "linked-mb";
    mbTitle = `Open MusicBrainz Release (${r.musicbrainz_release_id})`;
  } else if (r.musicbrainz_release_group_id) {
    mbUrl = `https://musicbrainz.org/release-group/${encodeURIComponent(r.musicbrainz_release_group_id)}`;
    mbCls = "linked-mb";
    mbTitle = `Open MusicBrainz Release Group (${r.musicbrainz_release_group_id})`;
  }

  const dgLabel = compact ? "Discogs &#8599;" : r.discogs_master_id || r.discogs_release_id ? "Discogs Page &#8599;" : "Discogs Search &#8599;";
  const mbLabel = compact ? "MB &#8599;" : r.musicbrainz_release_id || r.musicbrainz_release_group_id ? "MusicBrainz Page &#8599;" : "MusicBrainz Search &#8599;";

  return `
    <span class="ext-links-row" onclick="event.stopPropagation()">
      <a class="ext-link-pill ${dgCls}" href="${dgUrl}" target="_blank" rel="noopener noreferrer" title="${esc(dgTitle)}">${dgLabel}</a>
      <a class="ext-link-pill ${mbCls}" href="${mbUrl}" target="_blank" rel="noopener noreferrer" title="${esc(mbTitle)}">${mbLabel}</a>
    </span>
  `;
}

async function renderSeriesDetail(seriesId) {
  const container = document.getElementById("view-container");
  container.innerHTML = `<div class="loading-state">Loading details...</div>`;

  let series;
  try {
    [series, state.profiles] = await Promise.all([
      api(`/api/series/${seriesId}`),
      api("/api/quality-profiles"),
    ]);
  } catch (err) {
    container.innerHTML = `<div class="empty-state">Error: ${esc(err.message)}</div>`;
    return;
  }

  const kind = series.entry_kind || "series";
  const doneCount = series.imported_releases + (series.curated_releases || 0);

  const hasOfficialMatch = Boolean(
    kind === "artist" ? series.musicbrainz_artist_id : series.musicbrainz_series_id
  );
  const matchStatusText = hasOfficialMatch
    ? "Official MB Match"
    : "Unmatched (click Match Series)";

  setHeader(
    series.title,
    `${KIND_LABELS[kind] || kind} • ${doneCount} of ${series.total_releases} completed • ${matchStatusText} • Tagging: ${series.plex_album_artist_mode}`,
    `
      <button class="btn" onclick="navigate('series')">&larr; Back</button>
      <button class="btn ${hasOfficialMatch ? "" : "btn-primary"}" onclick="openMatchSeriesModal(${series.id}, ${jsStr(series.title)}, ${jsStr(kind)}, ${jsStr(series.musicbrainz_series_id || series.musicbrainz_artist_id || "")})" title="Pick the exact official MusicBrainz Series (separates e.g. Anjunadeep from Explorations / Yearbook / Ibiza) and clean non-matching WANTED items">&#127919; Match Series</button>
      <button class="btn" onclick="refreshSeries(${series.id})">&#8635; Refresh Metadata</button>
      <button class="btn" onclick="startBulkTracklistFetch('series', ${series.id}, false)" title="Fetch official tracklists for albums missing one">&#128203; Fetch Tracklists</button>
      <button class="btn" onclick="startBulkTracklistFetch('series', ${series.id}, true)" title="Re-match all albums in this series with strict volume matching">&#8635; Re-match Tracklists</button>
      <button class="btn" onclick="fetchSeriesCoversNow(${series.id})" title="Download &amp; embed high-res cover art for missing covers">&#128444; Fetch Covers</button>
      <button class="btn btn-primary" onclick="searchMissingInSeries(${series.id})">&#128269; Search Missing</button>
      <button class="btn" onclick="openAddManualReleaseModal(${series.id}, ${jsStr(kind)})">+ Manual Release</button>
      <button class="btn" onclick="openEditSeriesModal(${series.id})">Edit</button>
      <button class="btn btn-danger" onclick="deleteSeries(${series.id}, ${jsStr(series.title)})">Delete</button>
    `
  );

  const profileName = (state.profiles.find((p) => p.id === series.quality_profile_id) || {}).name || "Default";
  const coverHtml = series.cover_url
    ? `<img src="${esc(series.cover_url)}" alt="${esc(series.title)}" onerror="this.style.display='none'" />`
    : `<div class="cover-placeholder">&#128191;</div>`;

  const visibleReleases =
    kind === "series" && state.detailEditionFilter !== "all"
      ? series.releases.filter((r) => (r.edition || "standard") === state.detailEditionFilter)
      : series.releases;

  const rowsHtml = visibleReleases.length
    ? visibleReleases
        .map((r) => {
          const dmEntries = Object.entries(r.disc_mixers || {});
          const mixerDisplay = dmEntries.length
            ? dmEntries.map(([d, dj]) => `CD${esc(d)}: ${esc(dj)}`).join("<br/>")
            : esc(r.mixer || "Various Artists");
          const edBadge =
            r.edition === "mixed"
              ? `<span class="badge badge-mixed">Mixed</span>`
              : r.edition === "unmixed"
                ? `<span class="badge badge-unmixed">Unmixed</span>`
                : `<span class="badge badge-standard">${esc(r.release_type)}</span>`;
          const curateBtn =
            r.status === "imported" && r.local_path
              ? `<button class="btn btn-sm btn-success" onclick="event.stopPropagation();openCurateModal(${r.id}, ${jsStr(r.title)}, ${series.id})" title="Pick favorite tracks to save to Loose Tracks">Curate</button>`
              : "";
          const showMultiDjBtn = kind !== "artist" && (r.disc_count || 1) > 1;
          const metaSubParts = [];
          if (r.track_count) metaSubParts.push(`${r.track_count} tracks`);
          if ((r.disc_count || 1) > 1) metaSubParts.push(`${r.disc_count} CDs`);
          if (r.label) metaSubParts.push(r.label);
          if (r.catalog_number) metaSubParts.push(r.catalog_number);

          let compPill = "";
          if (r.has_official_tracklist && r.status === "imported") {
            const expected = r.present_track_count + r.missing_track_count;
            if (r.missing_track_count > 0) {
              compPill = ` <span class="badge badge-wanted" title="${r.missing_track_count} track(s) missing vs official tracklist">&#9888; ${r.present_track_count}/${expected}</span>`;
            } else if (expected > 0) {
              compPill = ` <span class="badge badge-imported" title="Complete album">&#10003; ${r.present_track_count}/${expected}</span>`;
            }
          }

          return `
          <tr class="album-row-clickable" onclick="toggleAlbumTrackDrawer(${r.id}, ${series.id}, ${jsStr(kind)})">
            <td>
              <span class="expand-caret" id="caret-${r.id}">&#9656;</span>
              <span class="vol-pill">${esc(r.volume_number || r.year || "—")}</span>
            </td>
            <td>
              <div style="font-weight:600;">${esc(r.title)}</div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:3px;">
                ${metaSubParts.length ? `<span class="muted" style="font-size:0.75rem;">${esc(metaSubParts.join(" • "))}</span>` : ""}
                ${renderReleaseExternalLinks(r, true)}
              </div>
            </td>
            <td>${edBadge}</td>
            <td style="font-size:0.81rem;">${mixerDisplay}</td>
            <td>${r.year || "—"}</td>
            <td><span class="badge badge-${esc(r.status)}">${esc(r.status)}${r.quality_obtained ? ` • ${esc(r.quality_obtained)}` : ""}</span>${compPill}</td>
            <td onclick="event.stopPropagation()">
              <div style="display:flex;gap:5px;flex-wrap:wrap;">
                <button class="btn btn-sm" onclick="toggleReleaseMonitor(${r.id}, ${!r.monitored}, ${series.id})" title="Toggle monitor">
                  ${r.monitored ? "&#9733;" : "&#9734;"}
                </button>
                <button class="btn btn-sm" onclick="toggleAlbumTrackDrawer(${r.id}, ${series.id}, ${jsStr(kind)})" title="Inspect tracks &amp; completeness">Tracks</button>
                <button class="btn btn-sm" onclick="openLinkReleaseFolderModal(${r.id}, ${jsStr(r.title)}, ${series.id})" title="${r.local_path ? `Linked: ${esc(r.local_path)} — Click to relink or unlink folder` : "Link this release directly to an existing folder on disk (Lidarr-style)"}">${r.local_path ? "&#128193;" : "&#128193; Link"}</button>
                ${showMultiDjBtn ? `<button class="btn btn-sm" onclick="openDiscMixersModal(${r.id}, ${series.id}, ${jsStr(r.title)}, ${jsStr(r.mixer)}, ${jsStr(JSON.stringify(r.disc_mixers || {}))}, ${r.disc_count || 2}, ${Boolean(r.local_path)})" title="Set DJ per disc (${r.disc_count} CDs)">DJs (${r.disc_count}CD)</button>` : ""}
                ${curateBtn}
                <button class="btn btn-sm" onclick="autoSearchRelease(${r.id}, ${series.id})" title="Auto-search &amp; grab">Auto</button>
                <button class="btn btn-sm btn-primary" onclick="openInteractiveSearchModal(${r.id}, ${jsStr(r.title)})">Search</button>
              </div>
            </td>
          </tr>
          <tr class="track-drawer-row hidden" id="drawer-row-${r.id}">
            <td colspan="7">
              <div class="track-drawer" id="drawer-body-${r.id}"></div>
            </td>
          </tr>
        `;
        })
        .join("")
    : `<tr><td colspan="7" class="muted" style="text-align:center;padding:24px;">No releases found yet. Try Refresh Metadata or add one manually.</td></tr>`;

  container.innerHTML = `
    <div class="panel">
      <div class="series-hero">
        <div class="series-hero-cover">${coverHtml}</div>
        <div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <h2 style="font-size:1.3rem;">${esc(series.title)}</h2>
            <span class="badge badge-source">${esc(KIND_LABELS[kind] || kind)}</span>
            ${kind === "series" ? `<span class="badge badge-mixed">Editions: ${esc(series.edition_mode)}</span>` : ""}
          </div>
          <p class="muted" style="margin-top:4px;">${esc(series.description || "")}</p>
          <div class="chip-row">
            ${(series.genres || []).map((g) => `<span class="chip">${esc(g)}</span>`).join("")}
            <span class="chip">Profile: ${esc(profileName)}</span>
            <span class="chip">Monitored: ${series.monitored ? "Yes" : "No"}</span>
            <span class="chip">Template: ${esc(series.folder_template)}</span>
          </div>
          ${renderSeriesExternalLinks(series)}
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header">
        <h2>${kind === "artist" ? "Studio Albums" : "Volumes &amp; Releases"} (${visibleReleases.length}${visibleReleases.length !== series.releases.length ? ` of ${series.releases.length}` : ""})</h2>
        ${
          kind === "series"
            ? `<div class="pill-group">
                <button class="pill-btn ${state.detailEditionFilter === "all" ? "active" : ""}" onclick="setDetailEditionFilter('all', ${series.id})">All (${series.releases.length})</button>
                <button class="pill-btn ${state.detailEditionFilter === "mixed" ? "active" : ""}" onclick="setDetailEditionFilter('mixed', ${series.id})">Mixed (${series.mixed_total || 0})</button>
                <button class="pill-btn ${state.detailEditionFilter === "unmixed" ? "active" : ""}" onclick="setDetailEditionFilter('unmixed', ${series.id})">Unmixed (${series.unmixed_total || 0})</button>
              </div>`
            : `<span class="muted">Sorted chronologically / by volume</span>`
        }
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>${kind === "artist" ? "Year" : "Vol #"}</th>
              <th>Title</th>
              <th>Edition / Type</th>
              <th>DJ / Mixer (per disc)</th>
              <th>Year</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </div>
  `;
}

function setDetailEditionFilter(ed, seriesId) {
  state.detailEditionFilter = ed;
  _syncRouteHash();
  renderSeriesDetail(seriesId);
}

async function refreshSeries(seriesId) {
  toast("Refreshing from MusicBrainz & Discogs...");
  try {
    const res = await api(`/api/series/${seriesId}/refresh`, { method: "POST" });
    toast(`Refreshed: +${res.added} new, ${res.updated} enriched (${res.total} total)`, "success");
    renderSeriesDetail(seriesId);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function searchMissingInSeries(seriesId) {
  toast("Searching enabled indexers for missing items...");
  try {
    const res = await api(`/api/series/${seriesId}/search-missing`, { method: "POST" });
    toast(`Checked ${res.checked} item(s), grabbed ${res.grabbed}.`, res.grabbed > 0 ? "success" : "info");
    renderSeriesDetail(seriesId);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function toggleReleaseMonitor(releaseId, monitored, seriesId) {
  try {
    await api(`/api/releases/${releaseId}`, {
      method: "PATCH",
      body: JSON.stringify({ monitored }),
    });
    renderSeriesDetail(seriesId);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function autoSearchRelease(releaseId, seriesId) {
  toast("Running automatic search...");
  try {
    const res = await api(`/api/releases/${releaseId}/auto-search`, { method: "POST" });
    if (res.grabbed) {
      toast(`Grabbed [${res.quality}] from ${res.indexer} (score ${res.score})`, "success");
    } else {
      toast(res.message || "No suitable match found.", "error");
    }
    if (seriesId) renderSeriesDetail(seriesId);
    else renderWanted();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function deleteSeries(seriesId, title) {
  if (!confirm(`Delete "${title}" from Deckarr? (Local music files are not deleted.)`)) return;
  try {
    await api(`/api/series/${seriesId}`, { method: "DELETE" });
    toast(`Deleted "${title}"`, "success");
    navigate("series");
  } catch (err) {
    toast(err.message, "error");
  }
}

/* --- Lidarr-Style Expandable Track Drawer & Dynamic Multi-Disc DJs Modal --- */

async function toggleAlbumTrackDrawer(releaseId, seriesId, entryKind) {
  const row = document.getElementById(`drawer-row-${releaseId}`);
  const caret = document.getElementById(`caret-${releaseId}`);
  const body = document.getElementById(`drawer-body-${releaseId}`);
  if (!row || !body) return;

  const isOpen = !row.classList.contains("hidden");
  if (isOpen) {
    row.classList.add("hidden");
    if (caret) caret.innerHTML = "&#9656;";
    return;
  }

  row.classList.remove("hidden");
  if (caret) caret.innerHTML = "&#9662;";
  body.innerHTML = `<div class="muted" style="padding:10px 0;">Inspecting local audio files &amp; tracklist...</div>`;

  try {
    const data = await api(`/api/releases/${releaseId}/inspect`);
    renderTrackDrawerContent(body, data, seriesId, entryKind);
  } catch (err) {
    body.innerHTML = `<div class="muted" style="color:var(--danger);">Failed to inspect album: ${esc(err.message)}</div>`;
  }
}

const _albumQueues = new Map();

function playAlbumTrack(releaseId, trackIdx) {
  const queue = _albumQueues.get(releaseId) || [];
  if (queue.length) playQueue(queue, trackIdx);
}

async function fetchSeriesCoversNow(seriesId) {
  toast("Downloading & embedding high-res cover art from Discogs / Cover Art Archive...");
  try {
    const res = await api(`/api/series/${seriesId}/fetch-covers?embed=true&only_missing=true`, { method: "POST" });
    toast(`Covers: ${res.downloaded} downloaded (${res.embedded_files} files embedded), ${res.skipped} already had local cover.`, res.downloaded > 0 ? "success" : "info");
    renderSeriesDetail(seriesId);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function fetchReleaseCoverNow(releaseId, seriesId) {
  toast("Downloading & embedding cover art...");
  try {
    const res = await api(`/api/releases/${releaseId}/fetch-cover?embed=true`, { method: "POST" });
    if (res.ok) {
      toast(`Cover saved & embedded in ${res.embedded_count} file(s)!`, "success");
      renderSeriesDetail(seriesId);
    } else {
      toast(res.message || "No cover found.", "error");
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

async function writeAlbumBpmKeyTags(releaseId, seriesId, entryKind) {
  toast("Measuring & writing BPM + Camelot Key tags to audio files...");
  try {
    const res = await api(`/api/releases/${releaseId}/write-bpm-key`, { method: "POST" });
    toast(`Wrote BPM & Key tags to ${res.written_count} / ${res.total_files} file(s)!`, "success");
    const body = document.getElementById(`drawer-body-${releaseId}`);
    if (body) {
      const data = await api(`/api/releases/${releaseId}/inspect`);
      renderTrackDrawerContent(body, data, seriesId, entryKind);
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

async function analyzeAlbumBpmNow(releaseId, seriesId, entryKind) {
  toast("Analyzing BPM, Camelot Key, waveforms & Fake-FLAC integrity...");
  try {
    const res = await api(`/api/releases/${releaseId}/analyze-bpm`, { method: "POST" });
    const tcNote = res.transcode_count > 0 ? ` • ⚠ ${res.transcode_count} possible transcode(s)!` : "";
    toast(`Analyzed ${res.measured_count} / ${res.total_files} track(s)${tcNote}`, res.transcode_count > 0 ? "error" : "success");
    const body = document.getElementById(`drawer-body-${releaseId}`);
    if (body && res.inspection) {
      renderTrackDrawerContent(body, res.inspection, seriesId, entryKind);
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

function renderTrackDrawerContent(bodyEl, data, seriesId, entryKind) {
  const comp = data.completeness || {};
  let statusBadge = "";
  if (data.has_official_tracklist) {
    if (comp.is_complete) {
      statusBadge = `<span class="badge badge-imported">&#10003; Complete (${comp.present} / ${comp.expected} tracks)</span>`;
    } else {
      statusBadge = `<span class="badge badge-wanted">&#9888; Incomplete (${comp.present} / ${comp.expected} — ${comp.missing} missing)</span>`;
    }
    if (comp.extra > 0) {
      statusBadge += ` <span class="badge badge-downloading">+${comp.extra} extra local file(s)</span>`;
    }
  } else if (comp.present > 0) {
    statusBadge = `<span class="badge badge-downloading">${comp.present} local track(s) on disk</span> <span class="muted">Click "Fetch Official Tracklist" to verify completeness</span>`;
  } else {
    statusBadge = `<span class="badge badge-unmonitored">No local files &amp; no official tracklist yet</span>`;
  }

  const dm = data.disc_mixers || {};
  const discCount = data.disc_count || 1;
  const hasLocal = Boolean(data.local_path);

  // Build ordered playable album queue so Next/Prev plays through the whole album!
  const albumIsMixed = (data.edition === "mixed") || ((data.release_type || "").toLowerCase() === "dj-mix");
  const playableQueue = [];
  const pathToQueueIdx = new Map();
  for (const t of data.tracks || []) {
    if (t.file_path) {
      pathToQueueIdx.set(t.file_path, playableQueue.length);
      const trackIsMixed = albumIsMixed || /\(mixed\)/i.test(t.file_name || "") || /\(mixed\)/i.test(t.title || "");
      playableQueue.push({
        file_path: t.file_path,
        artist: t.artist || "",
        title: t.title || "",
        album: data.title || "",
        cover_url: data.cover_url || "",
        label: `${t.artist} — ${t.title}`,
        format: t.format || "",
        bpm: t.bpm || null,
        camelot_key: t.camelot_key || "",
        musical_key: t.musical_key || "",
        energy_score: t.energy_score ?? null,
        is_transcode: t.is_transcode ?? null,
        is_mixed_album: trackIsMixed,
      });
    }
  }
  _albumQueues.set(data.release_id, playableQueue);

  // Group tracks by disc number
  const byDisc = new Map();
  for (const t of data.tracks || []) {
    const d = t.disc || 1;
    if (!byDisc.has(d)) byDisc.set(d, []);
    byDisc.get(d).push(t);
  }
  const discNums = Array.from(byDisc.keys()).sort((a, b) => a - b);

  const tablesHtml = discNums.length
    ? discNums
        .map((dNum) => {
          const discDj = dm[String(dNum)] || (discCount === 1 ? data.mixer : "");
          const heading =
            discNums.length > 1 || discDj
              ? `<div class="disc-heading">Disc ${dNum}${discDj ? ` — DJ / Mixer: ${esc(discDj)}` : ""}</div>`
              : "";
          const rows = byDisc
            .get(dNum)
            .map((t) => {
              const rowCls = t.status === "missing" ? "track-row-missing" : t.status === "extra" ? "track-row-extra" : "";
              const techParts = [
                t.bitrate_kbps ? `${t.bitrate_kbps} kbps` : "",
                t.sample_rate ? `${(t.sample_rate / 1000).toFixed(1)} kHz` : "",
                t.bit_depth ? `${t.bit_depth}-bit` : "",
              ].filter(Boolean);
              const statusPill =
                t.status === "present"
                  ? `<span class="badge badge-imported">&#10003; On Disk</span>`
                  : t.status === "missing"
                    ? `<span class="badge badge-failed">&#10005; Missing</span>`
                    : `<span class="badge badge-downloading">+ Extra</span>`;
              const qIdx = t.file_path ? pathToQueueIdx.get(t.file_path) : -1;
              const transcodeBadge =
                t.is_transcode === true
                  ? `<div style="margin-top:3px;"><span class="badge badge-failed" title="High-frequency cutoff around ${t.cutoff_khz || 16} kHz">&#9888; Fake FLAC? (${t.cutoff_khz || 16}kHz)</span></div>`
                  : t.is_transcode === false
                    ? `<div style="margin-top:3px;"><span class="badge badge-imported" title="Verified spectrum above 18.5 kHz">&#10003; True Lossless</span></div>`
                    : "";
              return `
                <tr class="${rowCls}">
                  <td style="font-family:monospace;">${esc(t.number || "—")}</td>
                  <td style="white-space:nowrap;">
                    ${
                      qIdx >= 0
                        ? `<div style="display:flex;gap:4px;align-items:center;">
                            <button class="btn btn-sm" onclick="playAlbumTrack(${data.release_id}, ${qIdx})" title="Play from here">&#9654;</button>
                            ${!albumIsMixed ? `<button class="btn btn-sm btn-radio-mini" onclick="startDjRadioFromAlbum(${data.release_id}, ${qIdx})" title="Start Harmonic DJ Radio from this track">&#128251;</button>` : ""}
                           </div>`
                        : "—"
                    }
                  </td>
                  <td>${esc(t.artist)}</td>
                  <td>
                    <div style="font-weight:500;">${esc(t.title)}</div>
                    ${t.file_name ? `<div class="muted" style="font-size:0.71rem;">${esc(t.file_name)}</div>` : ""}
                  </td>
                  <td class="muted" style="font-size:0.78rem;">${esc(t.album_artist || "—")}</td>
                  <td style="font-family:monospace;">${formatDurationSec(t.duration_sec)}</td>
                  <td data-bpm-path="${esc(t.file_path || "")}">
                    ${t.bpm ? `<span class="badge badge-downloading">${esc(t.bpm)}</span>` : `<span class="muted">—</span>`}
                    ${t.camelot_key ? ` <span class="badge badge-unmixed" title="${esc(t.musical_key || "")}">${esc(t.camelot_key)}</span>` : ""}
                    ${t.energy_score ? ` ${renderEnergyBadge(t.energy_score)}` : ""}
                  </td>
                  <td>
                    ${t.format ? `<span class="chip">${esc(t.format)}</span>` : "—"}
                    ${techParts.length ? `<div class="muted" style="font-size:0.7rem;">${esc(techParts.join(" • "))}</div>` : ""}
                    ${transcodeBadge}
                  </td>
                  <td>${formatBytes(t.size_bytes)}</td>
                  <td>${statusPill}</td>
                </tr>
              `;
            })
            .join("");

          return `
            ${heading}
            <div class="table-wrap">
              <table class="track-subtable">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Play</th>
                    <th>Artist</th>
                    <th>Track Title</th>
                    <th>Album Artist Tag</th>
                    <th>Length</th>
                    <th>BPM / Key</th>
                    <th>Format &amp; Integrity</th>
                    <th>Size</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>
            </div>
          `;
        })
        .join("")
    : `<div class="muted" style="padding:10px 0;">No tracks found yet. Click <strong>Fetch Official Tracklist</strong> to pull the tracklist from Discogs / MusicBrainz.</div>`;

  // Optional CUE Sheet Chapters (gapless continuous mix chapter skipper!)
  const cueSheets = data.cue_sheets || [];
  let cueHtml = "";
  if (cueSheets.length) {
    window._cueRegistry = window._cueRegistry || {};
    cueHtml = cueSheets
      .map((cs, csIdx) => {
        const regKey = `cue_${data.release_id}_${csIdx}`;
        window._cueRegistry[regKey] = cs;
        const rows = (cs.tracks || [])
          .map(
            (ch) => `
            <tr>
              <td style="font-family:monospace;">${esc(ch.number)}</td>
              <td><button class="btn btn-sm btn-primary" onclick="playCueMixAt(window._cueRegistry['${regKey}'].audio_file_path, ${jsStr(cs.album_title || cs.audio_file_name)}, ${ch.start_sec}, window._cueRegistry['${regKey}'].tracks)" title="Jump seamlessly to ${formatDurationSec(ch.start_sec)}">&#9654;</button></td>
              <td style="font-family:monospace;color:var(--warn);">${formatDurationSec(ch.start_sec)}</td>
              <td>${esc(ch.artist)}</td>
              <td style="font-weight:500;">${esc(ch.title)}</td>
              <td style="font-family:monospace;">${ch.duration_sec ? formatDurationSec(ch.duration_sec) : "—"}</td>
            </tr>`
          )
          .join("");
        return `
          <div class="disc-heading" style="color:var(--warn);background:rgba(251,191,36,0.08);">
            &#128191; CUE Mix Chapters: ${esc(cs.cue_name)} (${cs.tracks.length} tracks — gapless continuous mix)
          </div>
          <div class="table-wrap">
            <table class="track-subtable">
              <thead><tr><th>#</th><th>Jump</th><th>Start</th><th>Artist</th><th>Track Title</th><th>Duration</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
        `;
      })
      .join("");
  }

  bodyEl.innerHTML = `
    <div class="track-drawer-bar">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        ${statusBadge}
        ${renderReleaseExternalLinks(data, false)}
        ${data.local_path ? `<span class="muted" style="font-size:0.74rem;"><code>${esc(data.local_path)}</code></span>` : ""}
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        ${playableQueue.length ? `<button class="btn btn-sm btn-success" onclick="playAlbumTrack(${data.release_id}, 0)">&#9654; Play Album</button>` : ""}
        ${hasLocal ? `<button class="btn btn-sm" onclick="analyzeAlbumBpmNow(${data.release_id}, ${seriesId}, ${jsStr(entryKind)})">&#127926; Analyze BPM / Key / FLAC</button>` : ""}
        ${hasLocal ? `<button class="btn btn-sm" onclick="writeAlbumBpmKeyTags(${data.release_id}, ${seriesId}, ${jsStr(entryKind)})">&#127991; Write BPM/Key Tags</button>` : ""}
        <button class="btn btn-sm" onclick="fetchReleaseCoverNow(${data.release_id}, ${seriesId})">&#128444; Fetch Cover</button>
        <button class="btn btn-sm btn-primary" onclick="fetchOfficialTracklistInline(${data.release_id}, ${seriesId}, ${jsStr(entryKind)}, ${Boolean(data.has_official_tracklist)})">&#8635; ${data.has_official_tracklist ? "Re-match Tracklist" : "Fetch Official Tracklist"}</button>
        ${entryKind !== "artist" ? `<button class="btn btn-sm" onclick="openDiscMixersModal(${data.release_id}, ${seriesId}, ${jsStr(data.title)}, ${jsStr(data.mixer)}, ${jsStr(JSON.stringify(dm))}, ${discCount}, ${hasLocal})">${discCount > 1 ? `Edit DJs (${discCount} CDs)` : "Edit DJ / Mixer"}</button>` : ""}
        ${hasLocal ? `<button class="btn btn-sm" onclick="retagReleaseNow(${data.release_id}, ${seriesId}, ${jsStr(entryKind)})">Re-tag Local Files</button>` : ""}
      </div>
    </div>
    ${cueHtml}
    ${tablesHtml}
  `;
}

async function fetchOfficialTracklistInline(releaseId, seriesId, entryKind, forceRematch = false) {
  const body = document.getElementById(`drawer-body-${releaseId}`);
  toast(forceRematch ? "Re-matching official tracklist (strict volume check)..." : "Matching official tracklist on Discogs / MusicBrainz...");
  try {
    const res = await api(`/api/releases/${releaseId}/tracks?force_rematch=${forceRematch ? "true" : "false"}`, { method: "POST" });
    if (res.track_count > 0) {
      toast(`Loaded official tracklist (${res.track_count} tracks)!`, "success");
    } else {
      toast("No exact matching tracklist found on Discogs/MusicBrainz for this volume.", "error");
    }
    if (body && res.inspection) {
      renderTrackDrawerContent(body, res.inspection, seriesId, entryKind);
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

async function retagReleaseNow(releaseId, seriesId, entryKind) {
  toast("Re-tagging local audio files...");
  try {
    const res = await api(`/api/releases/${releaseId}/retag`, { method: "POST" });
    toast(`Re-tagged ${res.tagged_count} file(s) successfully!`, "success");
    const body = document.getElementById(`drawer-body-${releaseId}`);
    if (body) {
      const data = await api(`/api/releases/${releaseId}/inspect`);
      renderTrackDrawerContent(body, data, seriesId, entryKind);
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

function openDiscMixersModal(releaseId, seriesId, title, currentMixer, discMixersJsonStr, discCount = 1, hasLocal = false) {
  let dm = {};
  try {
    dm = JSON.parse(discMixersJsonStr || "{}");
  } catch (_) {}

  const realDiscs = Math.max(1, Number(discCount) || 1);
  let discInputsHtml = "";
  if (realDiscs > 1) {
    for (let d = 1; d <= realDiscs; d++) {
      discInputsHtml += `
        <div class="form-field">
          <label>Disc ${d} (CD${d}) DJ</label>
          <input type="text" id="dm-disc-${d}" value="${esc(dm[String(d)] || "")}" placeholder="DJ for CD${d} (optional)" />
        </div>
      `;
    }
  }

  openModal(
    realDiscs > 1 ? `Per-Disc DJs (${realDiscs} CDs) — ${title}` : `Edit DJ / Mixer — ${title}`,
    realDiscs > 1
      ? `This album has ${realDiscs} discs. Set a DJ per disc if different DJs mixed each CD (written as ALBUMARTIST per disc).`
      : "Set the DJ / Mixer for this 1-disc album (written as ALBUMARTIST when tagging).",
    `
      <div class="form-grid">
        <div class="form-field">
          <label>${realDiscs > 1 ? "Overall / Fallback DJ" : "DJ / Mixer (ALBUMARTIST)"}</label>
          <input type="text" id="dm-overall" value="${esc(currentMixer || "")}" placeholder="e.g. Above &amp; Beyond" />
        </div>
        ${discInputsHtml}
      </div>
      ${
        hasLocal
          ? `<label style="display:flex;align-items:center;gap:8px;margin-top:14px;font-size:0.85rem;cursor:pointer;">
              <input type="checkbox" id="dm-retag" checked style="width:auto;" />
              <span>Immediately re-write <code>ALBUMARTIST</code> tags on local files after saving</span>
            </label>`
          : ""
      }
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="saveDiscMixers(${releaseId}, ${seriesId}, ${realDiscs})">Save</button>
    `
  );
}

async function saveDiscMixers(releaseId, seriesId, realDiscs = 1) {
  const disc_mixers = {};
  if (realDiscs > 1) {
    for (let d = 1; d <= realDiscs; d++) {
      const val = document.getElementById(`dm-disc-${d}`)?.value?.trim();
      if (val) disc_mixers[String(d)] = val;
    }
  }
  const doRetag = document.getElementById("dm-retag")?.checked || false;
  try {
    await api(`/api/releases/${releaseId}`, {
      method: "PATCH",
      body: JSON.stringify({
        mixer: document.getElementById("dm-overall").value.trim(),
        disc_mixers,
      }),
    });
    if (doRetag) {
      await api(`/api/releases/${releaseId}/retag`, { method: "POST" });
      toast("Saved DJs & re-tagged local files!", "success");
    } else {
      toast("DJ / Mixer saved!", "success");
    }
    closeModal();
    renderSeriesDetail(seriesId);
  } catch (err) {
    toast(err.message, "error");
  }
}

let _curateFiles = [];

let _matchSeriesResults = [];

async function openMatchSeriesModal(seriesId, currentTitle, entryKind, currentMbId = "") {
  _matchSeriesResults = [];
  openModal(
    `&#127919; Match Official Series — ${currentTitle}`,
    "Pick the exact curated MusicBrainz Series (or Discogs query) so spin-offs like Explorations, Yearbook, or label samplers never mix into this series.",
    `
      <div class="input-with-btn" style="margin-bottom:10px;">
        <input type="text" id="match-series-query" value="${esc(currentTitle)}" placeholder="Search series name (e.g. Anjunadeep, Anjunabeats Volume)..." autocomplete="off" />
        <button class="btn btn-primary" onclick="runMatchSeriesSearch(${seriesId}, ${jsStr(entryKind)}, ${jsStr(currentMbId)})">&#128269; Search</button>
      </div>
      <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:12px;font-size:0.82rem;">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" id="match-prune-wanted" checked style="width:auto;" />
          <span>Remove non-matching <strong>WANTED</strong> items (keeps all imported albums safe)</span>
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" id="match-rename-series" style="width:auto;" />
          <span>Also update series display title to official name</span>
        </label>
      </div>
      <div id="match-series-results">
        <div class="loading-state">Searching MusicBrainz &amp; Discogs...</div>
      </div>
    `,
    `<button class="btn" onclick="closeModal()">Close</button>`
  );
  const inp = document.getElementById("match-series-query");
  if (inp) {
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") runMatchSeriesSearch(seriesId, entryKind, currentMbId);
    });
  }
  await runMatchSeriesSearch(seriesId, entryKind, currentMbId);
}

async function runMatchSeriesSearch(seriesId, entryKind, currentMbId = "") {
  const box = document.getElementById("match-series-results");
  const q = (document.getElementById("match-series-query")?.value || "").trim();
  if (!box) return;
  if (q.length < 2) {
    box.innerHTML = `<div class="muted" style="padding:12px;">Enter at least 2 characters to search.</div>`;
    return;
  }
  box.innerHTML = `<div class="loading-state">Searching official series options for "${esc(q)}"...</div>`;
  try {
    const items = await api(
      `/api/series/lookup?q=${encodeURIComponent(q)}&sources=both&entry_kind=${encodeURIComponent(entryKind || "series")}`
    );
    // Put official curated MusicBrainz Series first!
    items.sort((a, b) => {
      const aMb = a.musicbrainz_series_id || a.musicbrainz_artist_id ? 1 : 0;
      const bMb = b.musicbrainz_series_id || b.musicbrainz_artist_id ? 1 : 0;
      return bMb - aMb;
    });
    _matchSeriesResults = items;
    if (!items.length) {
      box.innerHTML = `<div class="empty-state">No matching series found for "${esc(q)}". Try a broader or shorter title (e.g. "Anjunabeats Volume").</div>`;
      return;
    }

    box.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:8px;max-height:420px;overflow-y:auto;">
        ${items
          .map((item, idx) => {
            const isMbOfficial = Boolean(item.musicbrainz_series_id || item.musicbrainz_artist_id);
            const isCurrent = Boolean(
              currentMbId && (item.musicbrainz_series_id === currentMbId || item.musicbrainz_artist_id === currentMbId)
            );
            const srcBadge = isMbOfficial
              ? `<span class="badge badge-imported">&#9733; Official MusicBrainz Series</span>`
              : `<span class="badge badge-unmonitored">Discogs Keyword (${item.estimated_releases || "?"})</span>`;
            const samples = (item.sample_titles || []).length
              ? `<div class="muted" style="font-size:0.74rem;margin-top:3px;">Samples: ${esc(item.sample_titles.join(" • "))}</div>`
              : "";
            return `
              <div class="panel" style="margin:0;padding:10px 12px;${isCurrent ? "border-color:var(--accent);" : ""}">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
                  <div style="min-width:0;flex:1;">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      <strong style="font-size:0.92rem;">${esc(item.title)}</strong>
                      ${srcBadge}
                      ${isCurrent ? `<span class="badge badge-downloading">Currently Linked</span>` : ""}
                    </div>
                    ${item.description ? `<div class="muted" style="font-size:0.77rem;margin-top:2px;">${esc(item.description)}</div>` : ""}
                    ${samples}
                  </div>
                  <div style="display:flex;gap:6px;flex-shrink:0;">
                    ${
                      entryKind !== "artist"
                        ? `<button class="btn btn-sm" id="match-prev-btn-${idx}" onclick="previewMatchCandidate(${idx})">&#128065; Preview</button>`
                        : ""
                    }
                    <button class="btn btn-sm btn-primary" onclick="applyOfficialSeriesMatch(${seriesId}, ${idx})">&#10003; Select</button>
                  </div>
                </div>
                <div id="match-prev-box-${idx}" class="hidden" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);font-size:0.77rem;"></div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  } catch (err) {
    box.innerHTML = `<div class="empty-state">Search error: ${esc(err.message)}</div>`;
  }
}

async function previewMatchCandidate(idx) {
  const item = _matchSeriesResults[idx];
  const prevBox = document.getElementById(`match-prev-box-${idx}`);
  const btn = document.getElementById(`match-prev-btn-${idx}`);
  if (!item || !prevBox) return;
  prevBox.classList.remove("hidden");
  prevBox.innerHTML = `<span class="muted">Fetching official volume list...</span>`;
  if (btn) btn.disabled = true;
  try {
    const params = new URLSearchParams({
      q: item.discogs_query || item.title,
      title: item.title,
    });
    if (item.musicbrainz_series_id) params.set("musicbrainz_series_id", item.musicbrainz_series_id);
    const data = await api(`/api/series/preview-editions?${params.toString()}`);
    const listStr = (data.sample_titles || []).map((t) => `<span class="chip" style="margin:2px;">${esc(t)}</span>`).join(" ");
    prevBox.innerHTML = `
      <div><strong>${data.total_found} volume(s) found</strong>${data.has_unmixed ? ` (${data.unmixed_count} with Unmixed)` : ""}</div>
      <div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:3px;">${listStr || `<span class="muted">No volumes returned</span>`}</div>
    `;
  } catch (err) {
    prevBox.innerHTML = `<span class="path-status err">${esc(err.message)}</span>`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function applyOfficialSeriesMatch(seriesId, idx) {
  const item = _matchSeriesResults[idx];
  if (!item) return;
  const pruneWanted = Boolean(document.getElementById("match-prune-wanted")?.checked);
  const renameSeries = Boolean(document.getElementById("match-rename-series")?.checked);
  toast(`Matching to "${item.title}" & refreshing official volumes...`);
  closeModal();
  try {
    const res = await api(`/api/series/${seriesId}/match-official`, {
      method: "POST",
      body: JSON.stringify({
        musicbrainz_series_id: item.musicbrainz_series_id || null,
        musicbrainz_artist_id: item.musicbrainz_artist_id || null,
        discogs_artist_id: item.discogs_artist_id || null,
        discogs_query: item.discogs_query || item.title,
        official_title: item.title,
        prune_non_matching_wanted: pruneWanted,
        rename_series: renameSeries,
      }),
    });
    toast(
      `Matched "${res.title}"! Pruned ${res.removed_wanted} old wanted item(s), synced ${res.added} added / ${res.updated} enriched.`,
      "success"
    );
    renderSeriesDetail(seriesId);
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function openLinkReleaseFolderModal(releaseId, releaseTitle, seriesId) {
  openModal(
    `&#128193; Link Folder — ${releaseTitle}`,
    "Map an existing album folder on disk directly to this release (no files are moved or deleted).",
    `<div class="loading-state">Scanning series folder on disk...</div>`
  );
  try {
    const info = await api(`/api/releases/${releaseId}/suggest-folder`);
    const sibs = info.sibling_folders || [];

    const currentHtml = info.current_local_path
      ? `<div class="panel" style="margin-bottom:12px;padding:10px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
           <div style="min-width:0;flex:1;">
             <div class="muted" style="font-size:0.75rem;">Currently linked folder:</div>
             <code style="font-size:0.8rem;word-break:break-all;">${esc(info.current_local_path)}</code>
           </div>
           <button class="btn btn-sm btn-danger" onclick="submitUnlinkReleaseFolder(${releaseId}, ${seriesId})">Unlink Folder</button>
         </div>`
      : "";

    const sibRowsHtml = sibs.length
      ? `
        <div style="margin-bottom:14px;">
          <div style="font-weight:600;font-size:0.84rem;margin-bottom:6px;">
            Quick Pick — Folders inside <code>${esc(info.suggested_dir)}</code> (${sibs.length})
          </div>
          <div class="fs-browser-list" style="max-height:240px;">
            ${sibs
              .map((f) => {
                const statusBadge = f.is_current
                  ? `<span class="badge badge-imported">Linked here</span>`
                  : f.linked_to
                    ? `<span class="badge badge-unmonitored" title="Currently linked to ${esc(f.linked_to.title)}">Linked &rarr; ${esc(f.linked_to.volume_number ? `#${f.linked_to.volume_number} ` : "")}${esc(f.linked_to.title)}</span>`
                    : `<span class="badge badge-wanted">Unlinked</span>`;
                return `
                  <div class="fs-item" style="cursor:default;gap:10px;">
                    <div class="fs-item-name" style="min-width:0;flex:1;">
                      <span>&#128193;</span>
                      <div style="min-width:0;">
                        <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(f.name)}</div>
                        <div class="muted" style="font-size:0.74rem;">${f.audio_count} track(s) &bull; ${esc(f.quality || "Audio")} &bull; ${formatBytes(f.size_bytes)}</div>
                      </div>
                    </div>
                    <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
                      ${statusBadge}
                      ${
                        f.is_current
                          ? ""
                          : `<button class="btn btn-sm btn-primary" onclick="submitLinkReleaseFolder(${releaseId}, ${seriesId}, ${jsStr(f.path)})">&#10003; Link</button>`
                      }
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>
        </div>
      `
      : "";

    document.getElementById("modal-body").innerHTML = `
      ${currentHtml}
      ${sibRowsHtml}
      <div>
        <div style="font-weight:600;font-size:0.84rem;margin-bottom:6px;">Or pick any folder on disk:</div>
        <div class="input-with-btn">
          <input type="text" id="link-rel-folder-path" value="${esc(info.current_local_path || info.suggested_dir || "")}" autocomplete="off" placeholder="/allmusic/..." />
          <button class="btn" onclick="browseLinkReleaseFolder(document.getElementById('link-rel-folder-path').value.trim())">Browse</button>
          <button class="btn btn-primary" onclick="submitLinkReleaseFolder(${releaseId}, ${seriesId}, document.getElementById('link-rel-folder-path').value.trim())">&#10003; Link Path</button>
        </div>
        <div id="link-rel-browser" style="margin-top:8px;"></div>
      </div>
    `;
    document.getElementById("modal-footer").innerHTML = `
      <button class="btn" onclick="closeModal()">Close</button>
    `;
  } catch (err) {
    document.getElementById("modal-body").innerHTML = `<div class="empty-state">Could not load folders: ${esc(err.message)}</div>`;
  }
}

async function browseLinkReleaseFolder(path) {
  const wrap = document.getElementById("link-rel-browser");
  const inp = document.getElementById("link-rel-folder-path");
  if (!wrap) return;
  wrap.innerHTML = `<div class="muted" style="padding:8px;">Loading folders...</div>`;
  try {
    const data = await api(`/api/fs/browse?path=${encodeURIComponent(path || "")}`);
    if (inp && data.current_path) inp.value = data.current_path;
    const rows = [];
    if (data.parent_path) {
      rows.push(`
        <div class="fs-item" onclick="browseLinkReleaseFolder(${jsStr(data.parent_path)})">
          <div class="fs-item-name"><span>&#11014;</span><strong>.. (Parent folder)</strong></div>
          <span class="muted">${esc(data.parent_path)}</span>
        </div>
      `);
    }
    for (const d of data.directories || []) {
      rows.push(`
        <div class="fs-item" onclick="browseLinkReleaseFolder(${jsStr(d.path)})">
          <div class="fs-item-name"><span>&#128193;</span><span>${esc(d.name)}</span></div>
          <span class="muted" style="font-size:0.75rem;">Open</span>
        </div>
      `);
    }
    wrap.innerHTML = `<div class="fs-browser-list" style="max-height:200px;">${rows.join("") || `<div class="muted" style="padding:10px;">No subfolders — click <strong>Link Path</strong> above to link this folder!</div>`}</div>`;
  } catch (err) {
    wrap.innerHTML = `<div class="path-status err">${esc(err.message)}</div>`;
  }
}

async function submitLinkReleaseFolder(releaseId, seriesId, folderPath) {
  if (!folderPath) return toast("Select or enter a folder path first", "error");
  try {
    const res = await api(`/api/releases/${releaseId}/link-folder`, {
      method: "POST",
      body: JSON.stringify({ folder_path: folderPath }),
    });
    const extra = res.unlinked_others && res.unlinked_others.length ? ` (unlinked from: ${res.unlinked_others.join(", ")})` : "";
    toast(`Linked folder (${res.track_count} tracks • ${res.quality})${extra}`, "success");
    closeModal();
    renderSeriesDetail(seriesId);
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function submitUnlinkReleaseFolder(releaseId, seriesId) {
  if (!confirm("Unlink this folder from the release? (No files on disk will be deleted.)")) return;
  try {
    await api(`/api/releases/${releaseId}/unlink-folder`, { method: "POST" });
    toast("Folder unlinked (files on disk untouched).", "info");
    closeModal();
    renderSeriesDetail(seriesId);
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function openCurateModal(releaseId, title, seriesId) {
  openModal(
    `Curate to Loose Tracks — ${title}`,
    "Select the favorite tracks to keep in Loose Tracks. All tags except Artist, Title, BPM & Camelot Key are automatically stripped on transfer.",
    `<div class="loading-state">Reading audio files from disk...</div>`
  );
  try {
    const files = await api(`/api/releases/${releaseId}/files`);
    _curateFiles = files;
    if (!files.length) {
      document.getElementById("modal-body").innerHTML = `<div class="empty-state">No audio files found in this release folder.</div>`;
      return;
    }

    document.getElementById("modal-body").innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:10px;">
        <div style="display:flex;gap:8px;">
          <button class="btn btn-sm" onclick="toggleAllCurate(true)">Select All</button>
          <button class="btn btn-sm" onclick="toggleAllCurate(false)">Select None</button>
        </div>
        <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;font-size:0.84rem;">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="curate-cleanup" />
            <span>Delete remaining compilation folder &amp; mark as <strong>Curated</strong> (won't re-download)</span>
          </label>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Keep</th><th>Play</th><th>Artist &amp; Track</th><th>Format</th><th>Length</th><th>Size</th><th>Loose Tracks Check</th></tr></thead>
          <tbody>
            ${files
              .map(
                (f, idx) => `
                <tr class="${f.already_in_loose ? "row-dup-quality" : ""}">
                  <td><input type="checkbox" class="curate-cb" data-idx="${idx}" /></td>
                  <td><button class="btn btn-sm" onclick="playCurateTrackAt(${idx})">&#9654;</button></td>
                  <td>
                    <div style="font-weight:600;">${esc(f.artist)} — ${esc(f.title)}</div>
                    <div class="muted" style="font-size:0.74rem;">${esc(f.file_name)}</div>
                  </td>
                  <td><span class="chip">${esc(f.format)}</span></td>
                  <td>${formatDurationSec(f.duration_sec)}</td>
                  <td>${formatBytes(f.size_bytes)}</td>
                  <td>
                    ${
                      f.already_in_loose
                        ? `<span class="badge badge-quality">Already in Loose</span><div class="muted" style="font-size:0.72rem;margin-top:2px;">${esc((f.loose_matches || []).join(", "))}</div>`
                        : `<span class="muted">New</span>`
                    }
                  </td>
                </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
    document.getElementById("modal-footer").innerHTML = `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="submitCurate(${releaseId}, ${seriesId}, 'move')">Move Selected → Loose Tracks</button>
      <button class="btn" onclick="submitCurate(${releaseId}, ${seriesId}, 'copy')">Copy Selected → Loose Tracks</button>
    `;
  } catch (err) {
    document.getElementById("modal-body").innerHTML = `<div class="empty-state">Error: ${esc(err.message)}</div>`;
  }
}

function playCurateTrackAt(idx) {
  const queue = (_curateFiles || []).map((f) => ({
    file_path: f.file_path,
    label: `${f.artist} — ${f.title}`,
    format: f.format || "",
    bpm: null,
  }));
  playQueue(queue, idx);
}

function toggleAllCurate(checked) {
  document.querySelectorAll(".curate-cb").forEach((cb) => (cb.checked = checked));
}

async function submitCurate(releaseId, seriesId, mode) {
  const selected = [];
  document.querySelectorAll(".curate-cb:checked").forEach((cb) => {
    const f = _curateFiles[parseInt(cb.dataset.idx, 10)];
    if (f) selected.push(f.file_path);
  });
  const cleanup = document.getElementById("curate-cleanup")?.checked || false;
  if (!selected.length && !cleanup) {
    return toast("Select at least one track (or check cleanup to remove the compilation).", "error");
  }
  if (cleanup && !confirm(`Save ${selected.length} track(s) to Loose Tracks and permanently delete the rest of this compilation folder?`)) {
    return;
  }

  if (selected.length) {
    toast(`Transferring ${selected.length} track(s), cleaning tags & scanning BPM / Key / Fake-FLAC...`);
  }

  try {
    const res = await api(`/api/releases/${releaseId}/curate`, {
      method: "POST",
      body: JSON.stringify({ file_paths: selected, mode, cleanup_after: cleanup }),
    });
    const fakeMsg =
      res.transcode_warnings > 0
        ? ` — ⚠ ${res.transcode_warnings} possible Fake-FLAC (${(res.transcode_files || []).slice(0, 2).join(", ")})`
        : "";
    toast(
      `Saved ${res.saved_count} track(s) to Loose Tracks (BPM/Key/FLAC scanned)` +
        (res.cleaned_up ? " & cleaned up compilation" : "") +
        fakeMsg,
      res.transcode_warnings > 0 ? "error" : "success"
    );
    _looseReport = null; // Invalidate browser cache so new tracks show immediately on Loose Tracks tab
    closeModal();
    renderSeriesDetail(seriesId);
  } catch (err) {
    toast(err.message, "error");
  }
}

let _lastInteractiveCandidates = [];

async function openInteractiveSearchModal(releaseId, title) {
  openModal(
    `Interactive Search — ${title}`,
    "Querying Torznab, Newznab, Prowlarr, and Soulseek (slskd) indexers...",
    `<div class="loading-state">Searching indexers and scoring matches...</div>`
  );
  try {
    const candidates = await api(`/api/releases/${releaseId}/search`);
    _lastInteractiveCandidates = candidates;
    document.getElementById("modal-subtitle").textContent = `Found ${candidates.length} candidate release(s)`;
    if (!candidates.length) {
      document.getElementById("modal-body").innerHTML = `
        <div class="empty-state">
          No results returned. Make sure at least one indexer (Prowlarr / Torznab / Newznab / slskd) is enabled in <strong>Settings → Indexers</strong>.
        </div>`;
      return;
    }

    document.getElementById("modal-body").innerHTML = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Score</th>
              <th>Release Name</th>
              <th>Indexer</th>
              <th>Quality</th>
              <th>Size</th>
              <th>Peers</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${candidates
              .map(
                (c, i) => `
                <tr>
                  <td>
                    <span class="badge ${c.rejected ? "badge-rejected" : "badge-imported"}" title="${esc([...c.score_breakdown, ...c.rejection_reasons].join("\n"))}">
                      ${c.score}${c.rejected ? " ✕" : ""}
                    </span>
                  </td>
                  <td>
                    <div style="font-weight:600;word-break:break-word;">${esc(c.title)}</div>
                    ${c.rejection_reasons.length ? `<div style="color:var(--danger);font-size:0.75rem;">${esc(c.rejection_reasons.join(" • "))}</div>` : `<div class="muted" style="font-size:0.74rem;">${esc(c.score_breakdown.slice(0, 3).join(" • "))}</div>`}
                  </td>
                  <td>
                    <div>${esc(c.indexer_name)}</div>
                    <div class="muted">${esc(c.protocol)}</div>
                  </td>
                  <td><span class="chip">${esc(c.quality)}</span></td>
                  <td>${formatBytes(c.size_bytes)}</td>
                  <td>${c.seeders !== null && c.seeders !== undefined ? c.seeders : "—"}</td>
                  <td>
                    <button class="btn btn-sm ${c.rejected ? "" : "btn-primary"}" onclick="grabInteractiveCandidate(${releaseId}, ${i})">Grab</button>
                  </td>
                </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  } catch (err) {
    document.getElementById("modal-body").innerHTML = `<div class="empty-state">Search error: ${esc(err.message)}</div>`;
  }
}

async function grabInteractiveCandidate(releaseId, idx) {
  const candidate = _lastInteractiveCandidates[idx];
  if (!candidate) return;
  try {
    const res = await api("/api/releases/grab", {
      method: "POST",
      body: JSON.stringify({ release_id: releaseId, candidate }),
    });
    toast(`Sent "${res.title}" to download client!`, "success");
    closeModal();
    renderView();
  } catch (err) {
    toast(err.message, "error");
  }
}

function openAddManualReleaseModal(seriesId, entryKind) {
  openModal(
    "Add Manual Release",
    "Add a custom volume, mix edition, or studio album.",
    `
      <div class="form-grid">
        <div class="form-field"><label>Title *</label><input type="text" id="mr-title" placeholder="e.g. Global Underground 045: Rotterdam" /></div>
        <div class="form-field"><label>Volume Number</label><input type="text" id="mr-vol" placeholder="e.g. 045" /></div>
        <div class="form-field">
          <label>Edition</label>
          <select id="mr-edition">
            <option value="standard" ${entryKind !== "series" ? "selected" : ""}>Standard</option>
            <option value="mixed" ${entryKind === "series" ? "selected" : ""}>Mixed Only</option>
            <option value="unmixed">Unmixed Only</option>
            <option value="both">Both (Mixed + Unmixed)</option>
          </select>
        </div>
        <div class="form-field"><label>DJ / Mixer</label><input type="text" id="mr-mixer" placeholder="e.g. Joris Voorn" /></div>
        <div class="form-field"><label>Year</label><input type="number" id="mr-year" placeholder="2024" /></div>
        <div class="form-field">
          <label>Type</label>
          <select id="mr-type">
            <option value="DJ-mix" ${entryKind === "series" ? "selected" : ""}>DJ-mix</option>
            <option value="Compilation" ${entryKind === "compilation" ? "selected" : ""}>Compilation</option>
            <option value="Album" ${entryKind === "artist" ? "selected" : ""}>Album</option>
          </select>
        </div>
        <div class="form-field"><label>Label</label><input type="text" id="mr-label" placeholder="e.g. Armada Music" /></div>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="submitManualRelease(${seriesId})">Add Release</button>
    `
  );
}

async function submitManualRelease(seriesId) {
  const title = document.getElementById("mr-title").value.trim();
  if (!title) return toast("Title is required", "error");
  const yearVal = document.getElementById("mr-year").value;
  try {
    await api(`/api/series/${seriesId}/releases`, {
      method: "POST",
      body: JSON.stringify({
        title,
        volume_number: document.getElementById("mr-vol").value.trim(),
        edition: document.getElementById("mr-edition").value,
        mixer: document.getElementById("mr-mixer").value.trim() || "Various Artists",
        year: yearVal ? parseInt(yearVal, 10) : null,
        release_type: document.getElementById("mr-type").value,
        label: document.getElementById("mr-label").value.trim(),
        monitored: true,
      }),
    });
    toast("Release added!", "success");
    closeModal();
    renderSeriesDetail(seriesId);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function openEditSeriesModal(seriesId) {
  const [series, profiles] = await Promise.all([
    api(`/api/series/${seriesId}`),
    api("/api/quality-profiles"),
  ]);
  openModal(
    `Edit — ${series.title}`,
    "Configure category, Mixed/Unmixed tracking, quality profile, folder template, and DJ tagging.",
    `
      <div class="form-grid">
        <div class="form-field"><label>Title</label><input type="text" id="es-title" value="${esc(series.title)}" /></div>
        <div class="form-field">
          <label>Category (Target Subfolder)</label>
          <select id="es-kind">
            <option value="series" ${series.entry_kind === "series" ? "selected" : ""}>Mix Series → Series (Mixed) &amp; Series (Unmixed)</option>
            <option value="compilation" ${series.entry_kind === "compilation" ? "selected" : ""}>Compilation → Compilations</option>
            <option value="artist" ${series.entry_kind === "artist" ? "selected" : ""}>Artist → Artist Albums</option>
          </select>
        </div>
        <div class="form-field">
          <label>Mix Series Edition Mode</label>
          <select id="es-edmode">
            <option value="mixed" ${series.edition_mode === "mixed" ? "selected" : ""}>Mixed Only</option>
            <option value="unmixed" ${series.edition_mode === "unmixed" ? "selected" : ""}>Unmixed Only</option>
            <option value="both" ${series.edition_mode === "both" ? "selected" : ""}>Both (Smart — Unmixed only where it exists)</option>
            <option value="both_force" ${series.edition_mode === "both_force" ? "selected" : ""}>Both (Force Mixed + Unmixed for every volume)</option>
            <option value="any" ${series.edition_mode === "any" ? "selected" : ""}>Single / Any Edition</option>
          </select>
        </div>
        <div class="form-field" style="grid-column:1 / -1;">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
            <input type="checkbox" id="es-cleanup-editions" checked style="width:auto;" />
            <span>Automatically remove Wanted rows of disabled editions when switching to Mixed Only / Unmixed Only (never deletes owned albums)</span>
          </label>
        </div>
        <div class="form-field">
          <label>Quality Profile</label>
          <select id="es-profile">
            ${profiles.map((p) => `<option value="${p.id}" ${p.id === series.quality_profile_id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}
          </select>
        </div>
        <div class="form-field"><label>MusicBrainz Series UUID</label><input type="text" id="es-mbid" value="${esc(series.musicbrainz_series_id || "")}" /></div>
        <div class="form-field"><label>MusicBrainz Artist UUID</label><input type="text" id="es-mbaid" value="${esc(series.musicbrainz_artist_id || "")}" /></div>
        <div class="form-field"><label>Discogs Query (comma-separated for multiple, e.g. 25 Years of Anjuna, Anjuna25)</label><input type="text" id="es-discogs" value="${esc(series.discogs_query || "")}" placeholder="e.g. 20 Years of Anjunabeats, 20 Years of Anjunadeep" /></div>
        <div class="form-field"><label>Root Folder</label><input type="text" id="es-root" value="${esc(series.root_folder)}" /></div>
        <div class="form-field"><label>Folder Template</label><input type="text" id="es-tpl" value="${esc(series.folder_template)}" /></div>
        <div class="form-field">
          <label>Plex / Plexamp Album Artist Tag</label>
          <select id="es-plex">
            <option value="mixer_per_disc" ${series.plex_album_artist_mode === "mixer_per_disc" ? "selected" : ""}>DJ / Mixer (per disc for multi-DJ)</option>
            <option value="mixer" ${series.plex_album_artist_mode === "mixer" ? "selected" : ""}>DJ / Mixer (single)</option>
            <option value="series_name" ${series.plex_album_artist_mode === "series_name" ? "selected" : ""}>Series Name</option>
            <option value="various_artists" ${series.plex_album_artist_mode === "various_artists" ? "selected" : ""}>Various Artists</option>
          </select>
        </div>
        <div class="form-field">
          <label>Monitoring</label>
          <select id="es-monitored">
            <option value="true" ${series.monitored ? "selected" : ""}>Monitored</option>
            <option value="false" ${!series.monitored ? "selected" : ""}>Unmonitored</option>
          </select>
        </div>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="submitEditSeries(${seriesId})">Save Changes</button>
    `
  );
}

async function submitEditSeries(seriesId) {
  try {
    await api(`/api/series/${seriesId}`, {
      method: "PATCH",
      body: JSON.stringify({
        title: document.getElementById("es-title").value.trim(),
        entry_kind: document.getElementById("es-kind").value,
        edition_mode: document.getElementById("es-edmode").value,
        cleanup_unwanted_editions: document.getElementById("es-cleanup-editions")?.checked ?? false,
        quality_profile_id: parseInt(document.getElementById("es-profile").value, 10),
        musicbrainz_series_id: document.getElementById("es-mbid").value.trim() || null,
        musicbrainz_artist_id: document.getElementById("es-mbaid").value.trim() || null,
        discogs_query: document.getElementById("es-discogs").value.trim(),
        root_folder: document.getElementById("es-root").value.trim(),
        folder_template: document.getElementById("es-tpl").value.trim(),
        plex_album_artist_mode: document.getElementById("es-plex").value,
        monitored: document.getElementById("es-monitored").value === "true",
      }),
    });
    toast("Updated! Click 'Refresh Metadata' if you changed Edition Mode.", "success");
    closeModal();
    renderSeriesDetail(seriesId);
  } catch (err) {
    toast(err.message, "error");
  }
}

/* --- 3. Add New (Mix Series / Compilation / Artist) --- */

let _lookupResults = [];

async function renderAddSeries() {
  setHeader(
    "Add New Entry",
    "Choose Mixed Only, Unmixed Only, or Both (with live Unmixed availability check) BEFORE adding a series or album."
  );
  state.profiles = await api("/api/quality-profiles");
  const container = document.getElementById("view-container");
  container.innerHTML = `
    <div class="panel">
      <div class="form-grid" style="margin-bottom:12px;">
        <div class="form-field">
          <label>Category / Destination Folder</label>
          <select id="lookup-kind">
            <option value="series">Mix Series → Series (Mixed) &amp; Series (Unmixed)</option>
            <option value="compilation">Compilation → Compilations (e.g. Trancemaster)</option>
            <option value="artist">Artist → Artist Albums (studio albums only)</option>
          </select>
        </div>
        <div class="form-field">
          <label>Search Query</label>
          <input type="text" id="lookup-input" placeholder="e.g. In Search of Sunrise, Trancemaster, Tiësto..." />
        </div>
        <div class="form-field">
          <label>Metadata Sources</label>
          <select id="lookup-source">
            <option value="both">MusicBrainz + Discogs</option>
            <option value="musicbrainz">MusicBrainz only</option>
            <option value="discogs">Discogs only</option>
          </select>
        </div>
        <div class="form-field">
          <label>Quality Profile</label>
          <select id="lookup-profile">
            ${state.profiles.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="form-actions" style="margin-top:0;">
        <button class="btn btn-primary" id="lookup-btn">Search</button>
        <span class="muted">Clicking <strong>+ Add</strong> opens an edition picker where Deckarr checks whether an <strong>Unmixed</strong> edition actually exists.</span>
      </div>
    </div>
    <div id="lookup-results"></div>
  `;

  const doLookup = async () => {
    const q = document.getElementById("lookup-input").value.trim();
    const sources = document.getElementById("lookup-source").value;
    const entryKind = document.getElementById("lookup-kind").value;
    if (q.length < 2) return toast("Enter at least 2 characters", "error");
    const resultsDiv = document.getElementById("lookup-results");
    resultsDiv.innerHTML = `<div class="loading-state">Searching MusicBrainz &amp; Discogs for ${esc(KIND_LABELS[entryKind])} "${esc(q)}"...</div>`;
    try {
      const results = await api(
        `/api/series/lookup?q=${encodeURIComponent(q)}&sources=${sources}&entry_kind=${entryKind}`
      );
      _lookupResults = results;
      if (!results.length) {
        resultsDiv.innerHTML = `<div class="empty-state">No matches found for "${esc(q)}".<br/><br/><button class="btn btn-primary" onclick="openAddSeriesModal(null, ${jsStr(q)}, ${jsStr(entryKind)})">Create Custom ${esc(KIND_LABELS[entryKind])} "${esc(q)}"</button></div>`;
        return;
      }
      resultsDiv.innerHTML = `
        <div class="lookup-list">
          ${results
            .map(
              (r, idx) => `
              <div class="lookup-card">
                <div class="lookup-thumb">
                  ${r.cover_url ? `<img src="${esc(r.cover_url)}" alt="" onerror="this.style.display='none'" />` : `<span style="font-size:1.8rem;opacity:0.4;">&#128191;</span>`}
                </div>
                <div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <strong style="font-size:1.05rem;">${esc(r.title)}</strong>
                    <span class="badge badge-source">${esc(r.source)}</span>
                    <span class="chip">${esc(KIND_LABELS[entryKind])}</span>
                    ${r.estimated_releases ? `<span class="chip">~${r.estimated_releases} releases</span>` : ""}
                  </div>
                  <div class="muted" style="margin-top:4px;">${esc(r.description)}</div>
                  ${r.sample_titles && r.sample_titles.length ? `<div class="muted" style="margin-top:4px;font-size:0.78rem;">Samples: ${esc(r.sample_titles.join(" • "))}</div>` : ""}
                  <div class="chip-row">${(r.genres || []).map((g) => `<span class="chip">${esc(g)}</span>`).join("")}</div>
                </div>
                <div>
                  ${
                    r.already_added
                      ? `<span class="badge badge-imported">Already Added</span>`
                      : `<button class="btn btn-primary" onclick="openAddSeriesModal(${idx})">+ Add...</button>`
                  }
                </div>
              </div>`
            )
            .join("")}
        </div>
      `;
    } catch (err) {
      resultsDiv.innerHTML = `<div class="empty-state">Lookup error: ${esc(err.message)}</div>`;
    }
  };

  document.getElementById("lookup-btn").addEventListener("click", doLookup);
  document.getElementById("lookup-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") doLookup();
  });
}

let _pendingAddItem = null;

async function openAddSeriesModal(idx, customTitle = null, customKind = null) {
  const item = idx !== null && idx !== undefined ? _lookupResults[idx] : {
    title: customTitle || "",
    description: "",
    cover_url: "",
    genres: [],
    entry_kind: customKind || "series",
    discogs_query: customTitle || "",
  };
  if (!item || !item.title) return;
  const entryKind = customKind || document.getElementById("lookup-kind")?.value || item.entry_kind || "series";
  const defaultProfileId = parseInt(document.getElementById("lookup-profile")?.value, 10) || 1;
  _pendingAddItem = { ...item, entry_kind: entryKind };

  const isMixSeries = entryKind === "series";
  openModal(
    `Add ${KIND_LABELS[entryKind] || "Entry"} — ${item.title}`,
    isMixSeries
      ? "Choose whether to track Mixed, Unmixed, or Both BEFORE adding."
      : "Configure monitoring and quality options before adding.",
    `
      ${
        isMixSeries
          ? `<div id="add-ed-probe" class="panel" style="padding:10px 12px;margin-bottom:12px;background:var(--bg-surface-2);">
              <span class="muted">&#128269; Checking Discogs &amp; MusicBrainz for separate Unmixed editions...</span>
             </div>`
          : ""
      }
      <div class="form-grid">
        ${
          isMixSeries
            ? `<div class="form-field" style="grid-column:1 / -1;">
                <label>Edition to Download / Track</label>
                <select id="add-ed-mode">
                  <option value="mixed" selected>Mixed Only (continuous DJ mix)</option>
                  <option value="unmixed">Unmixed Only (full-length extended tracks)</option>
                  <option value="both">Both — Smart (Mixed + Unmixed only where an Unmixed edition exists)</option>
                  <option value="both_force">Both — Force (Mixed + Unmixed for every volume)</option>
                </select>
              </div>`
            : ""
        }
        <div class="form-field">
          <label>Monitoring Mode</label>
          <select id="add-monitor-mode">
            <option value="all">Monitor All Volumes (adds missing to Wanted)</option>
            <option value="future">Future / New Releases Only (keeps Wanted clean)</option>
            <option value="none">None — Add Unmonitored (pick volumes manually)</option>
          </select>
        </div>
        <div class="form-field">
          <label>Quality Profile</label>
          <select id="add-profile-id">
            ${(state.profiles || []).map((p) => `<option value="${p.id}" ${p.id === defaultProfileId ? "selected" : ""}>${esc(p.name)}</option>`).join("")}
          </select>
        </div>
        <div class="form-field" style="grid-column:1 / -1;">
          <label>Discogs Search Query (optional — comma-separated for multiple)</label>
          <input type="text" id="add-discogs-q" value="${esc(item.discogs_query || item.title)}" />
        </div>
        <div class="form-field" style="grid-column:1 / -1;">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
            <input type="checkbox" id="add-search-now" style="width:auto;" />
            <span>Automatically search indexers for first 5 wanted volumes right after adding</span>
          </label>
        </div>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" id="add-confirm-btn" onclick="confirmAddSeriesModal()">+ Add to Deckarr</button>
    `
  );

  // Live probe Discogs & MusicBrainz to see if Unmixed editions actually exist!
  if (isMixSeries) {
    try {
      const q = encodeURIComponent(item.discogs_query || item.title);
      const t = encodeURIComponent(item.title);
      const mb = item.musicbrainz_series_id ? `&musicbrainz_series_id=${encodeURIComponent(item.musicbrainz_series_id)}` : "";
      const probe = await api(`/api/series/preview-editions?q=${q}&title=${t}${mb}`);
      const box = document.getElementById("add-ed-probe");
      const sel = document.getElementById("add-ed-mode");
      if (box) {
        if (probe.has_unmixed) {
          box.innerHTML = `
            <div style="color:var(--ok);font-weight:700;">&#10003; Unmixed editions detected (${probe.unmixed_count} of ${probe.total_found} volumes found)!</div>
            <div class="muted" style="font-size:0.78rem;margin-top:4px;">Unmixed examples: ${esc((probe.unmixed_samples || []).join(" • "))}</div>
          `;
          if (sel) sel.value = "both";
        } else {
          box.innerHTML = `
            <div style="font-weight:700;">&#8505; No separate Unmixed editions found on Discogs/MB (${probe.total_found} Mixed release(s) found)</div>
            <div class="muted" style="font-size:0.78rem;margin-top:4px;"><strong>Mixed Only</strong> is pre-selected so you won't get fake Wanted items. You can still choose Unmixed or Both if you know they exist.</div>
          `;
          if (sel) sel.value = "mixed";
        }
      }
    } catch (_) {
      const box = document.getElementById("add-ed-probe");
      if (box) {
        box.innerHTML = `<span class="muted">Could not preview editions automatically — choose Mixed, Unmixed, or Both below.</span>`;
      }
    }
  }
}

async function confirmAddSeriesModal() {
  const item = _pendingAddItem;
  if (!item) return;
  const btn = document.getElementById("add-confirm-btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Adding & fetching releases...";
  }
  const entryKind = item.entry_kind || "series";
  const edMode = document.getElementById("add-ed-mode")?.value || (entryKind === "series" ? "mixed" : "any");
  const monMode = document.getElementById("add-monitor-mode")?.value || "all";
  const profileId = parseInt(document.getElementById("add-profile-id")?.value, 10) || 1;
  const dgQuery = document.getElementById("add-discogs-q")?.value.trim() || item.title;
  const searchOnAdd = document.getElementById("add-search-now")?.checked ?? false;

  try {
    const created = await api("/api/series", {
      method: "POST",
      body: JSON.stringify({
        title: item.title,
        description: item.description || "",
        cover_url: item.cover_url || "",
        genres: item.genres || [],
        entry_kind: entryKind,
        edition_mode: edMode,
        monitor_mode: monMode,
        series_type: item.series_type || "both",
        musicbrainz_series_id: item.musicbrainz_series_id || null,
        musicbrainz_artist_id: item.musicbrainz_artist_id || null,
        discogs_query: dgQuery,
        discogs_artist_id: item.discogs_artist_id || null,
        quality_profile_id: profileId,
        monitored: monMode !== "none",
        auto_search: monMode !== "none",
        search_on_add: searchOnAdd,
      }),
    });
    closeModal();
    toast(`Added "${created.title}" (${created.total_releases} item(s), mode: ${edMode})!`, "success");
    navigate("series-detail", { seriesId: created.id });
  } catch (err) {
    toast(err.message, "error");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "+ Add to Deckarr";
    }
  }
}

/* --- 4. Wanted / Missing --- */

let _wantedItems = [];
let _wantedSelectedIds = new Set();
let _wantedFilterEdition = "all";
let _wantedFilterQuery = "";

async function renderWanted() {
  setHeader(
    "Wanted / Missing",
    "All monitored albums, compilations, and Mixed/Unmixed volumes not yet imported.",
    `
      <button class="btn btn-primary" onclick="openWantedCleanupModal()">&#129529; Sync &amp; Clean Wanted</button>
      <button class="btn" onclick="renderWanted()">Refresh</button>
    `
  );
  const container = document.getElementById("view-container");
  container.innerHTML = `<div class="loading-state">Loading wanted releases...</div>`;

  try {
    const qs = new URLSearchParams({ limit: "400" });
    if (_wantedFilterEdition !== "all") qs.set("edition", _wantedFilterEdition);
    if (_wantedFilterQuery.trim()) qs.set("q", _wantedFilterQuery.trim());
    _wantedItems = await api(`/api/releases/wanted?${qs.toString()}`);
    _wantedSelectedIds = new Set([..._wantedSelectedIds].filter((id) => _wantedItems.some((r) => r.id === id)));
    paintWantedView();
  } catch (err) {
    container.innerHTML = `<div class="empty-state">Error: ${esc(err.message)}</div>`;
  }
}

function paintWantedView() {
  const container = document.getElementById("view-container");
  const allChecked = _wantedItems.length > 0 && _wantedItems.every((r) => _wantedSelectedIds.has(r.id));

  container.innerHTML = `
    <div class="panel" style="padding:12px 16px;margin-bottom:14px;">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
        <div class="pill-group">
          <button class="pill-btn ${_wantedFilterEdition === "all" ? "active" : ""}" onclick="setWantedEditionFilter('all')">All Editions</button>
          <button class="pill-btn ${_wantedFilterEdition === "mixed" ? "active" : ""}" onclick="setWantedEditionFilter('mixed')">Mixed</button>
          <button class="pill-btn ${_wantedFilterEdition === "unmixed" ? "active" : ""}" onclick="setWantedEditionFilter('unmixed')">Unmixed</button>
          <button class="pill-btn ${_wantedFilterEdition === "standard" ? "active" : ""}" onclick="setWantedEditionFilter('standard')">Standard / Artist</button>
        </div>
        <input type="text" id="wanted-search-input" value="${esc(_wantedFilterQuery)}" placeholder="Filter by series, title, or DJ..." style="max-width:260px;" onkeydown="if(event.key==='Enter'){ _wantedFilterQuery=this.value; renderWanted(); }" />
        <button class="btn btn-sm" onclick="_wantedFilterQuery=document.getElementById('wanted-search-input').value; renderWanted();">Filter</button>
        <div style="margin-left:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <button class="btn btn-sm" id="wanted-unmon-btn" onclick="bulkWantedAction('unmonitor')" ${_wantedSelectedIds.size ? "" : "disabled"}>Unmonitor Selected (${_wantedSelectedIds.size})</button>
          <button class="btn btn-sm btn-danger" id="wanted-del-btn" onclick="bulkWantedAction('delete')" ${_wantedSelectedIds.size ? "" : "disabled"}>Remove Selected (${_wantedSelectedIds.size})</button>
        </div>
      </div>
    </div>
    ${
      !_wantedItems.length
        ? `<div class="empty-state">All monitored items are imported, curated, or queued!</div>`
        : `<div class="panel">
            <div class="muted" style="font-size:0.78rem;margin-bottom:8px;">Showing ${_wantedItems.length} wanted item(s). Use <strong>Sync &amp; Clean Wanted</strong> above to automatically merge owned duplicates and remove phantom Unmixed entries.</div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th style="width:32px;"><input type="checkbox" id="wanted-cb-all" ${allChecked ? "checked" : ""} onchange="toggleAllWantedChecks(this.checked)" /></th>
                    <th>Series / Artist</th>
                    <th>Vol #</th>
                    <th>Edition</th>
                    <th>Title</th>
                    <th>DJ / Mixer</th>
                    <th>Year</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${_wantedItems
                    .map(
                      (r) => `
                      <tr>
                        <td><input type="checkbox" ${ _wantedSelectedIds.has(r.id) ? "checked" : "" } onchange="toggleWantedCheck(${r.id}, this.checked)" /></td>
                        <td><a href="#" style="color:var(--accent);text-decoration:none;font-weight:600;" onclick="event.preventDefault();navigate('series-detail',{seriesId:${r.series_id}})">${esc(r.series_title)}</a></td>
                        <td><span class="vol-pill">${esc(r.volume_number || "—")}</span></td>
                        <td><span class="badge badge-${esc(r.edition)}">${esc(r.edition)}</span></td>
                        <td>${esc(r.title)}</td>
                        <td>${esc(r.mixer)}</td>
                        <td>${r.year || "—"}</td>
                        <td>
                          <div style="display:flex;gap:6px;">
                            <button class="btn btn-sm" onclick="autoSearchRelease(${r.id}, null)">Auto-Grab</button>
                            <button class="btn btn-sm btn-primary" onclick="openInteractiveSearchModal(${r.id}, ${jsStr(r.title)})">Search</button>
                            <button class="btn btn-sm" onclick="quickUnmonitorWanted(${r.id})" title="Unmonitor (hide from Wanted)">&#128683;</button>
                          </div>
                        </td>
                      </tr>`
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          </div>`
    }
  `;
}

function setWantedEditionFilter(ed) {
  _wantedFilterEdition = ed;
  _wantedSelectedIds.clear();
  renderWanted();
}

function toggleWantedCheck(id, checked) {
  if (checked) _wantedSelectedIds.add(id);
  else _wantedSelectedIds.delete(id);
  const uBtn = document.getElementById("wanted-unmon-btn");
  const dBtn = document.getElementById("wanted-del-btn");
  if (uBtn) {
    uBtn.disabled = _wantedSelectedIds.size === 0;
    uBtn.textContent = `Unmonitor Selected (${_wantedSelectedIds.size})`;
  }
  if (dBtn) {
    dBtn.disabled = _wantedSelectedIds.size === 0;
    dBtn.textContent = `Remove Selected (${_wantedSelectedIds.size})`;
  }
}

function toggleAllWantedChecks(checked) {
  _wantedSelectedIds.clear();
  if (checked) _wantedItems.forEach((r) => _wantedSelectedIds.add(r.id));
  paintWantedView();
}

async function quickUnmonitorWanted(id) {
  try {
    await api("/api/releases/wanted/bulk-action", {
      method: "POST",
      body: JSON.stringify({ release_ids: [id], action: "unmonitor" }),
    });
    _wantedItems = _wantedItems.filter((r) => r.id !== id);
    _wantedSelectedIds.delete(id);
    paintWantedView();
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function bulkWantedAction(action) {
  const ids = [..._wantedSelectedIds];
  if (!ids.length) return;
  if (action === "delete" && !confirm(`Remove ${ids.length} selected wanted entry/entries from Deckarr? (Owned albums on disk are never touched.)`)) {
    return;
  }
  try {
    const res = await api("/api/releases/wanted/bulk-action", {
      method: "POST",
      body: JSON.stringify({ release_ids: ids, action }),
    });
    toast(`${action === "delete" ? "Removed" : "Unmonitored"} ${res.affected} wanted item(s).`, "success");
    _wantedSelectedIds.clear();
    renderWanted();
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function openWantedCleanupModal() {
  openModal(
    "Sync & Clean Wanted List",
    "Safely remove duplicate Wanted entries for albums you already own, wrong Discogs/MB matches, and phantom Unmixed entries.",
    `
      <div class="form-grid" style="margin-bottom:12px;">
        <label style="grid-column:1/-1;display:flex;align-items:center;gap:8px;cursor:pointer;">
          <input type="checkbox" id="wc-dedup" checked onchange="previewWantedCleanup()" style="width:auto;" />
          <span><strong>Merge &amp; remove duplicates of albums already on disk</strong> (preserves Discogs/MB IDs &amp; cover art on your owned album)</span>
        </label>
        <label style="grid-column:1/-1;display:flex;align-items:center;gap:8px;cursor:pointer;">
          <input type="checkbox" id="wc-wrong" checked onchange="previewWantedCleanup()" style="width:auto;" />
          <span><strong>Remove wrong-series Discogs/MB hits</strong> (e.g. "10 Years Of Anjunabeats" inside "20 Years of Anjuna")</span>
        </label>
        <label style="grid-column:1/-1;display:flex;align-items:center;gap:8px;cursor:pointer;">
          <input type="checkbox" id="wc-unmixed" checked onchange="previewWantedCleanup()" style="width:auto;" />
          <span><strong>Remove phantom Unmixed entries on Mixed-only series</strong> &amp; switch those series to <em>Mixed Only</em></span>
        </label>
        <label style="grid-column:1/-1;display:flex;align-items:center;gap:8px;cursor:pointer;">
          <input type="checkbox" id="wc-unmon-rem" onchange="previewWantedCleanup()" style="width:auto;" />
          <span>Also mark all remaining Wanted entries as <strong>Unmonitored</strong> (clean slate — you pick what to monitor)</span>
        </label>
      </div>
      <div id="wc-preview-box" class="panel" style="background:var(--bg-surface-2);padding:12px;">
        <span class="muted">Calculating cleanup preview...</span>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" id="wc-apply-btn" onclick="applyWantedCleanup()">&#129529; Apply Cleanup</button>
    `
  );
  previewWantedCleanup();
}

async function previewWantedCleanup() {
  const box = document.getElementById("wc-preview-box");
  if (!box) return;
  box.innerHTML = `<span class="muted">Scanning Wanted list...</span>`;
  try {
    const res = await api("/api/releases/wanted/cleanup", {
      method: "POST",
      body: JSON.stringify({
        deduplicate_imported: document.getElementById("wc-dedup")?.checked ?? true,
        remove_wrong_series_hits: document.getElementById("wc-wrong")?.checked ?? true,
        prune_unwanted_unmixed: document.getElementById("wc-unmixed")?.checked ?? true,
        unmonitor_remaining: document.getElementById("wc-unmon-rem")?.checked ?? false,
        dry_run: true,
      }),
    });
    box.innerHTML = `
      <div style="display:flex;gap:14px;flex-wrap:wrap;margin-bottom:8px;">
        <div><strong>Wanted now:</strong> ${res.total_wanted_before}</div>
        <div style="color:var(--ok);"><strong>Wanted after:</strong> ${res.total_wanted_after}</div>
        <div><strong>To remove:</strong> ${res.total_to_remove}</div>
        ${res.unmonitored_count ? `<div><strong>To unmonitor:</strong> ${res.unmonitored_count}</div>` : ""}
      </div>
      <div class="muted" style="font-size:0.8rem;line-height:1.5;">
        • Already owned on disk (duplicates): <strong>${res.dup_imported_count}</strong><br/>
        • Wrong-series Discogs/MB mismatches: <strong>${res.wrong_series_count}</strong><br/>
        • Phantom Unmixed on Mixed-only series: <strong>${res.phantom_unmixed_count}</strong> (${res.series_switched_to_mixed.length} series switched to <em>Mixed Only</em>)
      </div>
      ${
        res.sample_removed && res.sample_removed.length
          ? `<div style="margin-top:10px;max-height:150px;overflow-y:auto;font-size:0.76rem;border-top:1px solid var(--border);padding-top:8px;">
              <strong>Examples to remove:</strong>
              ${res.sample_removed.slice(0, 12).map((s) => `<div class="muted">• [${esc(s.series)}] (${esc(s.edition)}) ${esc(s.title)} — <em>${esc(s.reason)}</em></div>`).join("")}
             </div>`
          : ""
      }
    `;
  } catch (err) {
    box.innerHTML = `<span style="color:var(--danger);">Error: ${esc(err.message)}</span>`;
  }
}

async function applyWantedCleanup() {
  const btn = document.getElementById("wc-apply-btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Cleaning...";
  }
  try {
    const res = await api("/api/releases/wanted/cleanup", {
      method: "POST",
      body: JSON.stringify({
        deduplicate_imported: document.getElementById("wc-dedup")?.checked ?? true,
        remove_wrong_series_hits: document.getElementById("wc-wrong")?.checked ?? true,
        prune_unwanted_unmixed: document.getElementById("wc-unmixed")?.checked ?? true,
        unmonitor_remaining: document.getElementById("wc-unmon-rem")?.checked ?? false,
        dry_run: false,
      }),
    });
    closeModal();
    toast(
      `Cleaned Wanted: removed ${res.total_to_remove} duplicate/phantom item(s)${res.unmonitored_count ? `, unmonitored ${res.unmonitored_count}` : ""} (${res.total_wanted_before} → ${res.total_wanted_after})!`,
      "success"
    );
    renderWanted();
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "🧹 Apply Cleanup";
    }
  }
}

/* --- 4b. Release Calendar / New Releases --- */

async function renderCalendar() {
  setHeader(
    "Release Calendar & New Releases",
    "Upcoming and recent volumes across all your monitored Mix Series, Compilations, and Artists."
  );
  const container = document.getElementById("view-container");
  container.innerHTML = `<div class="loading-state">Loading release calendar...</div>`;

  try {
    const data = await api("/api/calendar?years_back=2");
    const renderSection = (title, items) => {
      if (!items || !items.length) return "";
      return `
        <div class="panel">
          <div class="panel-header"><h2>${esc(title)} (${items.length})</h2></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Date / Year</th><th>Series / Artist</th><th>Vol #</th><th>Edition</th><th>Release Title</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>
                ${items
                  .map(
                    (r) => `
                    <tr>
                      <td style="font-family:monospace;">${esc(r.release_date || r.year || "—")}</td>
                      <td><a href="#" style="color:var(--accent);text-decoration:none;font-weight:600;" onclick="event.preventDefault();navigate('series-detail',{seriesId:${r.series_id}})">${esc(r.series_title)}</a></td>
                      <td><span class="vol-pill">${esc(r.volume_number || "—")}</span></td>
                      <td><span class="badge badge-${esc(r.edition)}">${esc(r.edition)}</span></td>
                      <td><strong>${esc(r.title)}</strong> <span class="muted">${esc(r.mixer && r.mixer !== "Various Artists" ? `• ${r.mixer}` : "")}</span></td>
                      <td><span class="badge badge-${esc(r.status)}">${esc(r.status)}</span></td>
                      <td>
                        ${
                          r.status === "wanted"
                            ? `<div style="display:flex;gap:6px;">
                                <button class="btn btn-sm" onclick="autoSearchRelease(${r.id}, null)">Auto-Grab</button>
                                <button class="btn btn-sm btn-primary" onclick="openInteractiveSearchModal(${r.id}, ${jsStr(r.title)})">Search</button>
                              </div>`
                            : `<span class="muted">—</span>`
                        }
                      </td>
                    </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;
    };

    const html =
      renderSection("Upcoming Releases", data.upcoming) +
      renderSection(`New in ${data.current_year}`, data.this_year) +
      renderSection("Recent Releases (Previous 2 Years)", data.recent);

    container.innerHTML =
      html ||
      `<div class="empty-state">No recent or upcoming releases found yet. Click <strong>Refresh Metadata</strong> on your monitored series to discover new volumes!</div>`;
  } catch (err) {
    container.innerHTML = `<div class="empty-state">Calendar error: ${esc(err.message)}</div>`;
  }
}

/* --- 5. Loose Tracks & Non-Destructive Duplicate Inspector (In-Place Delete + Multi-Select) --- */

let _looseReport = null;
const _looseSelectedPaths = new Set();
let _looseRenderLimit = 250;
let _fpJobTimer = null;
let _wasFpJobRunning = false;
let _bpmJobTimer = null;
let _wasBpmJobRunning = false;
let _looseMinSim = (() => {
  try {
    return parseFloat(localStorage.getItem("compilarr_loose_min_sim") || "90") || 90;
  } catch (_) {
    return 90;
  }
})();

function changeLooseMinSim(val) {
  _looseMinSim = parseFloat(val) || 90;
  try {
    localStorage.setItem("compilarr_loose_min_sim", String(_looseMinSim));
  } catch (_) {}
  _looseReport = null;
  renderLooseTracks(true);
}

async function renderLooseTracks(forceReload = false) {
  setHeader(
    "Loose Tracks",
    "Browse curated tracks, click any artist to explore their full discography, or launch Beatmatched DJ Mixes — nothing is ever auto-deleted.",
    `
      <button class="btn" onclick="openArtistDiscographyPrompt()" title="Browse any artist's full Discogs / MusicBrainz discography (singles, EPs, remixes &amp; albums)">&#127908; Artist Discography</button>
      <button class="btn btn-primary" onclick="renderLooseTracks(true)">&#8635; Rescan Loose Tracks</button>
    `
  );
  const container = document.getElementById("view-container");

  if (!_looseReport || forceReload) {
    container.innerHTML = `<div class="loading-state">Loading Loose Tracks (using fast SQLite cache)...</div>`;
    _looseSelectedPaths.clear();
    try {
      _looseReport = await api(`/api/loose-tracks/report?min_similarity=${encodeURIComponent(_looseMinSim)}`);
    } catch (err) {
      container.innerHTML = `<div class="empty-state">Scan failed: ${esc(err.message)}</div>`;
      return;
    }
  }

  if (!_looseReport.exists) {
    container.innerHTML = `
      <div class="empty-state">
        <h3 style="margin-bottom:8px;color:var(--text-main);">Loose Tracks folder not created yet</h3>
        <p>Configured path: <code>${esc(_looseReport.folder)}</code></p>
        <p style="margin-top:8px;">It will be created automatically the first time you curate tracks from a compilation, or you can create it in Settings.</p>
      </div>
    `;
    return;
  }

  // Update subtitle subtly with folder path so we don't need a separate noisy legend strip
  const subEl = document.getElementById("page-subtitle");
  if (subEl && _looseReport.folder) {
    subEl.textContent = `Folder: ${_looseReport.folder} — Click any summary card to filter; nothing is ever auto-deleted.`;
  }

  container.innerHTML = `
    <div class="panel hidden" id="fp-job-panel" style="border-color:var(--purple);margin-bottom:14px;">
      <div class="job-banner-top">
        <div>
          <strong id="fp-job-title">&#129516; Acoustic Fingerprint Scan</strong>
          <span class="muted" id="fp-job-detail" style="margin-left:10px;"></span>
        </div>
        <button class="btn btn-sm btn-danger" onclick="cancelLooseFingerprintScan()">Cancel</button>
      </div>
      <div class="progress-track" style="margin-top:8px;">
        <div class="progress-fill" id="fp-job-fill" style="width:0%"></div>
      </div>
    </div>
    <div class="panel hidden" id="bpm-job-panel" style="border-color:var(--accent);margin-bottom:14px;">
      <div class="job-banner-top">
        <div>
          <strong id="bpm-job-title">&#127926; BPM / Camelot Key / Fake-FLAC Background Scan</strong>
          <span class="muted" id="bpm-job-detail" style="margin-left:10px;"></span>
        </div>
        <button class="btn btn-sm btn-danger" onclick="cancelLooseAnalysisScan()">Cancel</button>
      </div>
      <div class="progress-track" style="margin-top:8px;">
        <div class="progress-fill" id="bpm-job-fill" style="width:0%"></div>
      </div>
    </div>
    <div class="panel hidden" id="ai-job-panel" style="border-color:var(--success);margin-bottom:14px;">
      <div class="job-banner-top">
        <div>
          <strong id="ai-job-title">&#129504; AI Music Structure &amp; Downbeat Cue Scan (allin1)</strong>
          <span class="muted" id="ai-job-detail" style="margin-left:10px;"></span>
        </div>
        <button class="btn btn-sm btn-danger" onclick="cancelAiStructureScan()">Cancel</button>
      </div>
      <div class="progress-track" style="margin-top:8px;">
        <div class="progress-fill" id="ai-job-fill" style="width:0%"></div>
      </div>
    </div>

    <div class="kpi-grid" id="loose-kpi-grid"></div>

    <div class="panel">
      <div class="smart-crates-bar" id="loose-crates-bar"></div>
      <div class="loose-toolbar">
        <div class="loose-toolbar-filters">
          <input type="text" id="loose-search-input" placeholder="Search artist, title, or filename..." style="flex:1;min-width:190px;max-width:290px;" />
          <input type="number" id="loose-bpm-min" placeholder="BPM min" style="width:94px;" title="Filter minimum BPM (e.g. 136)" />
          <input type="number" id="loose-bpm-max" placeholder="BPM max" style="width:94px;" title="Filter maximum BPM (e.g. 142)" />
          <input type="text" id="loose-key-filter" placeholder="Key (8A)" style="width:96px;" title="Filter Camelot Key (e.g. 8A, 11B)" />
          <select id="loose-energy-filter" style="width:128px;" title="Filter by Mixed In Key-style Energy Score (1–10)">
            <option value="">Energy: All</option>
            <option value="1-4">⚡ 1–4 Chill</option>
            <option value="5-6">⚡ 5–6 Warm-Up</option>
            <option value="7-8">⚡ 7–8 Club</option>
            <option value="9-10">⚡ 9–10 Peak</option>
          </select>
          <span id="loose-active-filter-chip"></span>
        </div>

        <div class="loose-toolbar-actions">
          <button class="btn btn-sm btn-primary" onclick="startHarmonicDjMix()" title="Sort tracks by Camelot Key &amp; BPM and start a seamless Beatmatched DJ Automix set!">&#127911; Harmonic DJ Mix</button>
          <div class="tools-dropdown-wrap" id="loose-tools-wrap">
            <button class="btn btn-sm" id="loose-tools-toggle" onclick="toggleLooseToolsMenu(event)" title="AI Structure, BPM/Key, Fingerprint, Rekordbox XML &amp; Duplicate tools">&#128736; Scan &amp; Tools &#9662;</button>
            <div class="tools-dropdown-menu hidden" id="loose-tools-menu"></div>
          </div>
        </div>
      </div>

      <div class="loose-selection-bar hidden" id="loose-selection-bar">
        <strong id="loose-sel-count" style="font-size:0.83rem;color:var(--accent);">0 selected</strong>
        <button class="btn btn-sm" onclick="looseSelectVisible(true)">Select Visible</button>
        <button class="btn btn-sm" onclick="looseSelectVisible(false)">Clear</button>
        <button class="btn btn-sm btn-success" id="loose-clean-btn" onclick="openCleanLooseTracksPreview()">&#10024; Clean Names &amp; Tags (0)</button>
        <button class="btn btn-sm btn-danger" id="loose-bulk-delete-btn" onclick="deleteSelectedLooseTracks()">Delete Selected (0)</button>
        <span class="muted" style="margin-left:auto;font-size:0.76rem;">Deleting updates in-place without re-scanning</span>
      </div>

      <div class="table-wrap" id="loose-table-wrap"></div>
    </div>
  `;

  document.getElementById("loose-search-input").addEventListener("input", () => paintLooseTable(false));
  document.getElementById("loose-bpm-min").addEventListener("input", () => paintLooseTable(false));
  document.getElementById("loose-bpm-max").addEventListener("input", () => paintLooseTable(false));
  document.getElementById("loose-key-filter").addEventListener("input", () => { _activeSmartCrateId = null; _renderSmartCratesBar(); paintLooseTable(false); });
  document.getElementById("loose-energy-filter").addEventListener("change", () => { _activeSmartCrateId = null; _renderSmartCratesBar(); paintLooseTable(false); });
  loadSmartCratesUI();
  refreshLooseReportUI(false);
  pollLooseFingerprintStatus();
  pollLooseAnalysisStatus();
  pollAiStructureStatus();
}

function toggleLooseToolsMenu(e) {
  if (e) e.stopPropagation();
  const menu = document.getElementById("loose-tools-menu");
  if (!menu) return;
  const isOpen = !menu.classList.contains("hidden");
  menu.classList.toggle("hidden", isOpen);
  if (!isOpen) {
    _renderLooseToolsMenu();
  }
}

function closeLooseToolsMenu() {
  const menu = document.getElementById("loose-tools-menu");
  if (menu) menu.classList.add("hidden");
}

document.addEventListener("click", (e) => {
  const wrap = document.getElementById("loose-tools-wrap");
  if (wrap && !wrap.contains(e.target)) {
    closeLooseToolsMenu();
  }
});

function _renderLooseToolsMenu() {
  const menu = document.getElementById("loose-tools-menu");
  if (!menu || !_looseReport) return;
  const tracks = _looseReport.tracks || [];
  const flaggedCount = tracks.filter((t) => t.duplicate_status !== "unique").length;
  const transcodeCount = tracks.filter((t) => t.is_transcode === true).length;

  menu.innerHTML = `
    <div class="tools-dropdown-section">Audio &amp; AI Scans</div>
    <button class="tools-dropdown-item" onclick="closeLooseToolsMenu();openAiStructureScanModal()">
      <span>&#129504; AI Structure &amp; Cues (TrackSense)</span>
    </button>
    <button class="tools-dropdown-item" onclick="closeLooseToolsMenu();analyzeSelectedLooseTracks()">
      <span>&#127926; Analyze BPM / Key / Fake-FLAC</span>
    </button>
    <button class="tools-dropdown-item" onclick="closeLooseToolsMenu();startLooseFingerprintScan(false)">
      <span>&#129516; Acoustic Fingerprint Scan</span>
    </button>
    <button class="tools-dropdown-item" onclick="closeLooseToolsMenu();openRekordboxImportModal()">
      <span>&#128229; Import Rekordbox XML Cues</span>
    </button>
    <button class="tools-dropdown-item" onclick="closeLooseToolsMenu();openExportDjModal()">
      <span>&#128228; Export Rekordbox XML / M3U8</span>
    </button>

    <div class="tools-dropdown-sep"></div>
    <div class="tools-dropdown-section">Filters &amp; Batch Actions</div>
    <button class="tools-dropdown-item ${state.looseFilter === "flagged" ? "active-filter" : ""}" onclick="setLooseFilterUI('flagged');closeLooseToolsMenu()">
      <span>&#128269; All Duplicates</span>
      <span class="badge badge-unmonitored">${flaggedCount}</span>
    </button>
    <button class="tools-dropdown-item ${state.looseFilter === "transcode" ? "active-filter" : ""}" onclick="setLooseFilterUI('transcode');closeLooseToolsMenu()">
      <span>&#9888; Fake-FLAC Suspects</span>
      <span class="badge ${transcodeCount > 0 ? "badge-failed" : "badge-unmonitored"}">${transcodeCount}</span>
    </button>
    <button class="tools-dropdown-item" onclick="closeLooseToolsMenu();looseSelectAutoDuplicates()">
      <span>&#129529; Select Exact &amp; Lower-Quality Dups</span>
    </button>
    <button class="tools-dropdown-item" onclick="closeLooseToolsMenu();looseSelectVisible(true)">
      <span>&#9745; Select Visible Tracks</span>
    </button>

    <div class="tools-dropdown-sep"></div>
    <div class="tools-dropdown-select-row" onclick="event.stopPropagation()">
      <label for="loose-min-sim">Audio Match Sensitivity</label>
      <select id="loose-min-sim" onchange="changeLooseMinSim(this.value);closeLooseToolsMenu()">
        <option value="86" ${_looseMinSim === 86 ? "selected" : ""}>&ge; 86% (Broad)</option>
        <option value="90" ${_looseMinSim === 90 ? "selected" : ""}>&ge; 90% (Balanced)</option>
        <option value="94" ${_looseMinSim === 94 ? "selected" : ""}>&ge; 94% (Strict)</option>
        <option value="96" ${_looseMinSim === 96 ? "selected" : ""}>&ge; 96% (No Intro Diffs)</option>
        <option value="98" ${_looseMinSim === 98 ? "selected" : ""}>&ge; 98% (Near-Exact)</option>
      </select>
    </div>
  `;
}

function setLooseFilterUI(nextFilter) {
  if (nextFilter !== "all" && state.looseFilter === nextFilter) {
    state.looseFilter = "all";
  } else {
    state.looseFilter = nextFilter;
  }
  _looseRenderLimit = 250;
  refreshLooseReportUI(false);
}

let _smartCrates = [];
let _activeSmartCrateId = null;

function _trackMatchesSmartCrate(t, crate) {
  if (!crate) return true;
  const q = String(crate.search || "").trim().toLowerCase();
  if (q) {
    const hay = `${t.artist || ""} ${t.title || ""} ${t.file_name || ""}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  if (crate.bpm_min !== null && crate.bpm_min !== undefined && crate.bpm_min !== "") {
    if (t.bpm === null || t.bpm === undefined || Number(t.bpm) < Number(crate.bpm_min)) return false;
  }
  if (crate.bpm_max !== null && crate.bpm_max !== undefined && crate.bpm_max !== "") {
    if (t.bpm === null || t.bpm === undefined || Number(t.bpm) > Number(crate.bpm_max)) return false;
  }
  if (crate.energy_min !== null && crate.energy_min !== undefined && crate.energy_min !== "") {
    const e = Number(t.energy_score);
    if (!Number.isFinite(e) || e < Number(crate.energy_min)) return false;
  }
  if (crate.energy_max !== null && crate.energy_max !== undefined && crate.energy_max !== "") {
    const e = Number(t.energy_score);
    if (!Number.isFinite(e) || e > Number(crate.energy_max)) return false;
  }
  const keyRaw = String(crate.camelot_key || "").trim().toLowerCase();
  if (keyRaw) {
    const toks = keyRaw.split(/[,;/\s]+/).map((s) => s.trim()).filter(Boolean);
    const ck = String(t.camelot_key || "").trim().toLowerCase();
    const mk = String(t.musical_key || "").trim().toLowerCase();
    if (!toks.some((tok) => tok === ck || (tok.length >= 2 && mk.includes(tok)))) return false;
  }
  if (crate.flac_only) {
    const fmt = String(t.format || "").toUpperCase();
    const fp = String(t.file_path || "").toLowerCase();
    if (!fmt.includes("FLAC") && !fp.endsWith(".flac") && !fp.endsWith(".wav") && !fp.endsWith(".aiff") && !fp.endsWith(".alac")) {
      return false;
    }
  }
  if (crate.ai_only) {
    if (!t.ai_analyzed && !["ai_allin1", "manual", "dj_tag"].includes(t.cue_source)) return false;
  }
  if (crate.exclude_transcodes && t.is_transcode === true) return false;
  return true;
}

async function loadSmartCratesUI() {
  try {
    const res = await api("/api/smart-crates");
    _smartCrates = (res && Array.isArray(res.crates)) ? res.crates : [];
  } catch (_) {
    _smartCrates = [];
  }
  _renderSmartCratesBar();
}

function _renderSmartCratesBar() {
  const bar = document.getElementById("loose-crates-bar");
  if (!bar) return;
  const allTracks = (_looseReport && _looseReport.tracks) || [];
  const activeCrate = _smartCrates.find((c) => c.id === _activeSmartCrateId) || null;

  const pillsHtml = [
    `<button type="button" class="crate-pill ${!activeCrate ? "active" : ""}" onclick="selectSmartCrate(null)">&#128230; All Tracks <span class="crate-pill-cnt">${allTracks.length}</span></button>`,
    ..._smartCrates.map((c) => {
      const cnt = allTracks.reduce((acc, t) => acc + (_trackMatchesSmartCrate(t, c) ? 1 : 0), 0);
      const active = activeCrate && activeCrate.id === c.id;
      return `<button type="button" class="crate-pill ${active ? "active" : ""}" onclick="selectSmartCrate(${jsStr(c.id)})" title="${esc(c.name)}">${esc(c.icon || "📦")} ${esc(c.name)} <span class="crate-pill-cnt">${cnt}</span></button>`;
    }),
  ].join("");

  const activeActions = activeCrate
    ? `
      <button class="btn btn-sm btn-primary" onclick="playActiveSmartCrate()" title="Start harmonic DJ set from this Smart Crate (with its configured DJ Set Arc)">&#127911; Mix Crate</button>
      <button class="btn btn-sm" onclick="openExportDjModal('visible')" title="Export this Smart Crate as Rekordbox XML or M3U8">&#128228; Export</button>
      <button class="btn btn-sm" onclick="openSmartCrateModal(${jsStr(activeCrate.id)})" title="Edit this Smart Crate">&#9998;</button>
      <button class="btn btn-sm btn-danger" onclick="deleteSmartCrateUI(${jsStr(activeCrate.id)})" title="Delete this Smart Crate">&times;</button>
    `
    : `<button class="btn btn-sm" onclick="openExportDjModal('visible')" title="Export Loose Tracks as Rekordbox XML or M3U8">&#128228; Export</button>`;

  bar.innerHTML = `
    <div class="smart-crates-pills">${pillsHtml}</div>
    <div class="smart-crates-actions">
      ${activeActions}
      <button class="btn btn-sm" onclick="openSmartCrateModal(null)" title="Save current filter rules as a reusable Smart Crate">+ Save Crate</button>
    </div>
  `;
}

function selectSmartCrate(crateId) {
  _activeSmartCrateId = crateId || null;
  const crate = _smartCrates.find((c) => c.id === _activeSmartCrateId) || null;
  const qEl = document.getElementById("loose-search-input");
  const minBEl = document.getElementById("loose-bpm-min");
  const maxBEl = document.getElementById("loose-bpm-max");
  const keyEl = document.getElementById("loose-key-filter");
  const engEl = document.getElementById("loose-energy-filter");

  if (crate) {
    if (qEl) qEl.value = crate.search || "";
    if (minBEl) minBEl.value = crate.bpm_min ?? "";
    if (maxBEl) maxBEl.value = crate.bpm_max ?? "";
    if (keyEl) keyEl.value = crate.camelot_key || "";
    if (engEl) {
      const rangeStr = crate.energy_min && crate.energy_max ? `${crate.energy_min}-${crate.energy_max}` : "";
      engEl.value = ["1-4", "5-6", "7-8", "9-10"].includes(rangeStr) ? rangeStr : "";
    }
  } else {
    if (qEl) qEl.value = "";
    if (minBEl) minBEl.value = "";
    if (maxBEl) maxBEl.value = "";
    if (keyEl) keyEl.value = "";
    if (engEl) engEl.value = "";
  }
  _looseRenderLimit = 250;
  _renderSmartCratesBar();
  paintLooseTable(false);
}

function playActiveSmartCrate() {
  const crate = _smartCrates.find((c) => c.id === _activeSmartCrateId) || null;
  const list = _getFilteredLooseTracks();
  if (!list.length) return toast("No tracks match this Smart Crate yet.", "info");
  const sorted = typeof window.sortQueueHarmonically === "function" ? window.sortQueueHarmonically(list) : list;
  const queue = sorted.map((t) => ({
    file_path: t.file_path,
    artist: t.artist || "",
    title: t.title || "",
    label: `${t.artist} — ${t.title}`,
    format: t.format || "",
    bpm: t.bpm || null,
    camelot_key: t.camelot_key || "",
    musical_key: t.musical_key || "",
    energy_score: t.energy_score ?? null,
    is_transcode: t.is_transcode ?? null,
    loudness_lufs: t.loudness_lufs ?? null,
    replaygain_db: t.replaygain_db ?? null,
    beat_offset_sec: t.beat_offset_sec ?? null,
    mix_in_sec: t.mix_in_sec ?? null,
    mix_out_sec: t.mix_out_sec ?? null,
    ai_analyzed: Boolean(t.ai_analyzed),
    cue_source: t.cue_source || "heuristic",
  }));
  if (window.CompilarrEngine) {
    const patch = { mode: "automix", autoDj: true };
    if (crate && crate.set_arc) patch.setArc = crate.set_arc;
    window.CompilarrEngine.updateSettings(patch);
    updatePlayerDspPills();
  }
  toast(`🎧 Mixing Smart Crate "${crate ? crate.name : "Filtered"}" (${queue.length} harmonic tracks)!`, "success");
  playQueue(queue, 0);
}

function openSmartCrateModal(editId = null) {
  const existing = editId ? _smartCrates.find((c) => c.id === editId) : null;
  const energySel = document.getElementById("loose-energy-filter")?.value || "";
  const [curEMin, curEMax] = energySel.includes("-") ? energySel.split("-").map((v) => parseInt(v, 10)) : ["", ""];

  const c = existing || {
    id: "",
    name: "",
    icon: "🔥",
    search: document.getElementById("loose-search-input")?.value || "",
    bpm_min: document.getElementById("loose-bpm-min")?.value || "",
    bpm_max: document.getElementById("loose-bpm-max")?.value || "",
    camelot_key: document.getElementById("loose-key-filter")?.value || "",
    energy_min: curEMin,
    energy_max: curEMax,
    flac_only: false,
    ai_only: false,
    exclude_transcodes: true,
    set_arc: _getActiveSetArc(),
  };

  openModal(
    existing ? `✎ Edit Smart Crate — ${existing.name}` : "📦 New Smart Crate",
    "Smart Crates dynamically match tracks across your Loose Tracks library and sync to Desktop Player & Rekordbox XML.",
    `
      <div style="display:grid;grid-template-columns:76px 1fr;gap:10px;margin-bottom:10px;">
        <div>
          <label style="display:block;font-size:0.77rem;color:var(--text-muted);margin-bottom:4px;">Icon</label>
          <input type="text" id="sc-icon" value="${esc(c.icon || "📦")}" maxlength="4" style="width:100%;text-align:center;" />
        </div>
        <div>
          <label style="display:block;font-size:0.77rem;color:var(--text-muted);margin-bottom:4px;">Crate Name</label>
          <input type="text" id="sc-name" value="${esc(c.name || "")}" placeholder="e.g. Peak-Time 138 BPM (8A-10A)" style="width:100%;" />
        </div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:10px;">
        <div>
          <label style="display:block;font-size:0.77rem;color:var(--text-muted);margin-bottom:4px;">BPM Min</label>
          <input type="number" id="sc-bpm-min" value="${c.bpm_min ?? ""}" placeholder="e.g. 134" style="width:100%;" />
        </div>
        <div>
          <label style="display:block;font-size:0.77rem;color:var(--text-muted);margin-bottom:4px;">BPM Max</label>
          <input type="number" id="sc-bpm-max" value="${c.bpm_max ?? ""}" placeholder="e.g. 142" style="width:100%;" />
        </div>
        <div>
          <label style="display:block;font-size:0.77rem;color:var(--text-muted);margin-bottom:4px;">Camelot Key(s)</label>
          <input type="text" id="sc-key" value="${esc(c.camelot_key || "")}" placeholder="e.g. 8A, 9A, 7A" style="width:100%;" />
        </div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:10px;">
        <div>
          <label style="display:block;font-size:0.77rem;color:var(--text-muted);margin-bottom:4px;">Energy Min (1–10)</label>
          <input type="number" id="sc-emin" min="1" max="10" value="${c.energy_min ?? ""}" placeholder="1" style="width:100%;" />
        </div>
        <div>
          <label style="display:block;font-size:0.77rem;color:var(--text-muted);margin-bottom:4px;">Energy Max (1–10)</label>
          <input type="number" id="sc-emax" min="1" max="10" value="${c.energy_max ?? ""}" placeholder="10" style="width:100%;" />
        </div>
        <div>
          <label style="display:block;font-size:0.77rem;color:var(--text-muted);margin-bottom:4px;">Default DJ Set Arc</label>
          <select id="sc-arc" style="width:100%;">
            <option value="auto" ${(c.set_arc || "auto") === "auto" ? "selected" : ""}>⚖️ Natural Flow</option>
            <option value="warmup" ${c.set_arc === "warmup" ? "selected" : ""}>🌅 Warm-Up</option>
            <option value="peak_time" ${c.set_arc === "peak_time" ? "selected" : ""}>🔥 Peak-Time</option>
            <option value="wave" ${c.set_arc === "wave" ? "selected" : ""}>🌊 Wave</option>
            <option value="afterhours" ${c.set_arc === "afterhours" ? "selected" : ""}>🌙 Afterhours</option>
          </select>
        </div>
      </div>

      <div style="margin-bottom:10px;">
        <label style="display:block;font-size:0.77rem;color:var(--text-muted);margin-bottom:4px;">Search Keyword (Artist / Title / Remix)</label>
        <input type="text" id="sc-search" value="${esc(c.search || "")}" placeholder="Optional (e.g. Extended, Remix, Anjuna...)" style="width:100%;" />
      </div>

      <div style="display:flex;gap:14px;flex-wrap:wrap;padding:6px 2px;">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:0.82rem;">
          <input type="checkbox" id="sc-flac" ${c.flac_only ? "checked" : ""} style="width:auto;" />
          <span>Lossless / FLAC Only</span>
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:0.82rem;">
          <input type="checkbox" id="sc-ai" ${c.ai_only ? "checked" : ""} style="width:auto;" />
          <span>AI TrackSense / DJ Cues Only</span>
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:0.82rem;">
          <input type="checkbox" id="sc-notrans" ${c.exclude_transcodes ? "checked" : ""} style="width:auto;" />
          <span>Exclude Fake-FLAC Suspects</span>
        </label>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="submitSmartCrate(${jsStr(c.id || "")})">&#128190; Save Smart Crate</button>
    `
  );
}

async function submitSmartCrate(editId = "") {
  const name = (document.getElementById("sc-name")?.value || "").trim();
  if (!name) return toast("Please enter a crate name.", "error");
  const parseNum = (id, isInt = false) => {
    const v = (document.getElementById(id)?.value || "").trim();
    if (!v) return null;
    const n = isInt ? parseInt(v, 10) : parseFloat(v);
    return Number.isFinite(n) ? n : null;
  };
  try {
    const res = await api("/api/smart-crates", {
      method: "POST",
      body: JSON.stringify({
        id: editId || null,
        name,
        icon: (document.getElementById("sc-icon")?.value || "📦").trim(),
        search: (document.getElementById("sc-search")?.value || "").trim(),
        bpm_min: parseNum("sc-bpm-min", false),
        bpm_max: parseNum("sc-bpm-max", false),
        camelot_key: (document.getElementById("sc-key")?.value || "").trim(),
        energy_min: parseNum("sc-emin", true),
        energy_max: parseNum("sc-emax", true),
        flac_only: Boolean(document.getElementById("sc-flac")?.checked),
        ai_only: Boolean(document.getElementById("sc-ai")?.checked),
        exclude_transcodes: Boolean(document.getElementById("sc-notrans")?.checked),
        set_arc: document.getElementById("sc-arc")?.value || "auto",
      }),
    });
    _smartCrates = res.crates || [];
    closeModal();
    selectSmartCrate(res.crate?.id || null);
    toast(`📦 Smart Crate "${name}" saved!`, "success");
  } catch (err) {
    toast(`Save crate failed: ${err.message}`, "error");
  }
}

async function deleteSmartCrateUI(crateId) {
  const c = _smartCrates.find((x) => x.id === crateId);
  if (!c || !confirm(`Delete Smart Crate "${c.name}"? (No audio files are touched.)`)) return;
  try {
    const res = await api(`/api/smart-crates/${encodeURIComponent(crateId)}`, { method: "DELETE" });
    _smartCrates = res.crates || [];
    if (_activeSmartCrateId === crateId) selectSmartCrate(null);
    else _renderSmartCratesBar();
    toast(`Deleted Smart Crate "${c.name}".`, "info");
  } catch (err) {
    toast(`Delete failed: ${err.message}`, "error");
  }
}

/* --- Rekordbox XML & M3U8 Export Modal --- */

function openExportDjModal(defaultScope = "visible") {
  const allTracks = (_looseReport && _looseReport.tracks) || [];
  const visibleTracks = _getFilteredLooseTracks();
  const selCount = _looseSelectedPaths.size;
  const activeCrate = _smartCrates.find((c) => c.id === _activeSmartCrateId) || null;
  const defaultName = activeCrate ? activeCrate.name : "Deckarr Collection";

  let savedMap = { from: "/music", to: "" };
  try {
    const raw = localStorage.getItem("compilarr_export_path_map");
    if (raw) savedMap = { ...savedMap, ...JSON.parse(raw) };
  } catch (_) {}

  openModal(
    "📤 Export Rekordbox XML & M3U8 Playlist",
    "Export BPM, Camelot Keys, Energy star ratings, AI Bar-1 Beatgrids, Mix-In/Mix-Out + Section Hot Cues, and Smart Crates.",
    `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px;">
        <div>
          <label style="display:block;font-size:0.78rem;color:var(--text-muted);margin-bottom:4px;">Export Format</label>
          <select id="exp-format" style="width:100%;" onchange="document.getElementById('exp-rb-opts').classList.toggle('hidden', this.value !== 'rekordbox'); document.getElementById('exp-m3u-opts').classList.toggle('hidden', this.value !== 'm3u8');">
            <option value="rekordbox">Pioneer / AlphaTheta rekordbox.xml</option>
            <option value="m3u8">UTF-8 .m3u8 Playlist (Plexamp / VLC / Car)</option>
          </select>
        </div>
        <div>
          <label style="display:block;font-size:0.78rem;color:var(--text-muted);margin-bottom:4px;">Tracks to Export</label>
          <select id="exp-scope" style="width:100%;">
            <option value="all" ${defaultScope === "all" ? "selected" : ""}>All Loose Tracks (${allTracks.length})</option>
            <option value="visible" ${defaultScope === "visible" ? "selected" : ""}>${activeCrate ? `Active Crate: ${esc(activeCrate.name)}` : "Current Filtered View"} (${visibleTracks.length})</option>
            ${selCount > 0 ? `<option value="selected" ${defaultScope === "selected" ? "selected" : ""}>Selected Checked Tracks (${selCount})</option>` : ""}
          </select>
        </div>
      </div>

      <div style="margin-bottom:12px;">
        <label style="display:block;font-size:0.78rem;color:var(--text-muted);margin-bottom:4px;">Playlist / Collection Name</label>
        <input type="text" id="exp-name" value="${esc(defaultName)}" style="width:100%;" />
      </div>

      <div id="exp-rb-opts" style="margin-bottom:12px;">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:0.82rem;">
          <input type="checkbox" id="exp-include-crates" checked style="width:auto;" />
          <span>Also include all saved <strong>Smart Crates</strong> as Rekordbox Playlists</span>
        </label>
      </div>

      <div id="exp-m3u-opts" class="hidden" style="margin-bottom:12px;">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:0.82rem;">
          <input type="checkbox" id="exp-harmonic" checked style="width:auto;" />
          <span>Sort playlist harmonically by <strong>Camelot Key + BPM</strong></span>
        </label>
      </div>

      <div class="dsp-card" style="margin-top:6px;">
        <h4>Optional Path Remapping (Docker Linux &rarr; Windows / macOS)</h4>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div>
            <label style="display:block;font-size:0.72rem;color:var(--text-muted);margin-bottom:3px;">Replace Server Prefix</label>
            <input type="text" id="exp-from" value="${esc(savedMap.from || "")}" placeholder="/music" style="width:100%;" />
          </div>
          <div>
            <label style="display:block;font-size:0.72rem;color:var(--text-muted);margin-bottom:3px;">With Local DJ Path (optional)</label>
            <input type="text" id="exp-to" value="${esc(savedMap.to || "")}" placeholder="e.g. Z:\\Music or /Volumes/Music" style="width:100%;" />
          </div>
        </div>
        <div class="muted" style="font-size:0.71rem;margin-top:5px;">
          Leave "With Local DJ Path" blank to keep container paths as-is. Saved automatically for future exports.
        </div>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" id="exp-run-btn" onclick="runExportDjDownload()">&#11015; Export &amp; Download</button>
    `
  );
}

async function runExportDjDownload() {
  const fmt = document.getElementById("exp-format")?.value || "rekordbox";
  const scope = document.getElementById("exp-scope")?.value || "visible";
  const name = (document.getElementById("exp-name")?.value || "Deckarr Collection").trim();
  const pathFrom = (document.getElementById("exp-from")?.value || "").trim();
  const pathTo = (document.getElementById("exp-to")?.value || "").trim();
  const includeCrates = Boolean(document.getElementById("exp-include-crates")?.checked);
  const harmonicSort = Boolean(document.getElementById("exp-harmonic")?.checked);

  try {
    localStorage.setItem("compilarr_export_path_map", JSON.stringify({ from: pathFrom, to: pathTo }));
  } catch (_) {}

  let filePaths = [];
  if (scope === "selected") {
    filePaths = Array.from(_looseSelectedPaths);
  } else if (scope === "visible") {
    filePaths = _getFilteredLooseTracks().map((t) => t.file_path).filter(Boolean);
  }

  const btn = document.getElementById("exp-run-btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Generating export...";
  }
  try {
    const endpoint = fmt === "m3u8" ? "/api/audio/export/m3u8" : "/api/audio/export/rekordbox";
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file_paths: filePaths,
        playlist_name: name,
        path_prefix_from: pathFrom,
        path_prefix_to: pathTo,
        include_smart_crates: includeCrates,
        harmonic_sort: harmonicSort,
      }),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(txt || `Export failed (${resp.status})`);
    }
    const blob = await resp.blob();
    const count = resp.headers.get("X-Deckarr-Track-Count") || "";
    const safeFile = name.replace(/[^A-Za-z0-9._ -]+/g, "_").trim() || "deckarr_export";
    const filename = fmt === "m3u8" ? `${safeFile}.m3u8` : `${safeFile}.xml`;
    _triggerBlobDownload(blob, filename);
    toast(`📤 Exported ${count ? `${count} tracks to ` : ""}${filename}!`, "success");
    closeModal();
  } catch (err) {
    toast(`Export error: ${err.message}`, "error");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "⬇ Export & Download";
    }
  }
}

function _getFilteredLooseTracks() {
  const q = (document.getElementById("loose-search-input")?.value || "").toLowerCase();
  const bpmMinRaw = document.getElementById("loose-bpm-min")?.value;
  const bpmMaxRaw = document.getElementById("loose-bpm-max")?.value;
  const keyFilter = (document.getElementById("loose-key-filter")?.value || "").trim().toLowerCase();
  const bpmMin = bpmMinRaw ? parseFloat(bpmMinRaw) : null;
  const bpmMax = bpmMaxRaw ? parseFloat(bpmMaxRaw) : null;
  const activeCrate = _smartCrates.find((c) => c.id === _activeSmartCrateId) || null;

  let list = [...(_looseReport?.tracks || [])];
  if (activeCrate) {
    list = list.filter((t) => _trackMatchesSmartCrate(t, activeCrate));
  }
  if (state.looseFilter === "flagged") {
    list = list.filter((t) => t.duplicate_status !== "unique");
  } else if (state.looseFilter === "transcode") {
    list = list.filter((t) => t.is_transcode === true);
  } else if (state.looseFilter !== "all") {
    list = list.filter((t) => t.duplicate_status === state.looseFilter);
  }
  if (q) {
    list = list.filter(
      (t) =>
        t.artist.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.file_name.toLowerCase().includes(q)
    );
  }
  if (bpmMin !== null) {
    list = list.filter((t) => t.bpm !== null && t.bpm !== undefined && t.bpm >= bpmMin);
  }
  if (bpmMax !== null) {
    list = list.filter((t) => t.bpm !== null && t.bpm !== undefined && t.bpm <= bpmMax);
  }
  if (keyFilter) {
    const toks = keyFilter.split(/[,;/\s]+/).map((s) => s.trim()).filter(Boolean);
    list = list.filter((t) => {
      const ck = (t.camelot_key || "").toLowerCase();
      const mk = (t.musical_key || "").toLowerCase();
      return toks.some((tok) => ck.includes(tok) || mk.includes(tok));
    });
  }
  const energyRange = document.getElementById("loose-energy-filter")?.value || "";
  if (energyRange && energyRange.includes("-")) {
    const [eMin, eMax] = energyRange.split("-").map((v) => parseInt(v, 10));
    list = list.filter((t) => {
      const e = Number(t.energy_score);
      return Number.isFinite(e) && e >= eMin && e <= eMax;
    });
  }
  return list;
}

let _aiJobTimer = null;
let _wasAiJobRunning = false;

function updateAiJobPanel(st) {
  const panel = document.getElementById("ai-job-panel");
  if (!panel) return;
  if (!st || !st.running) {
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");
  const devTag = st.model !== "fast-librosa" && st.gpu_available ? " • 🚀 GPU" : "";
  document.getElementById("ai-job-title").textContent =
    `🧠 AI Music Structure & Cues (${st.model || "allin1"}${devTag}): ${st.processed} / ${st.total} (${st.percent || 0}%)`;
  const elapsed = st.track_elapsed_sec ? ` (${st.track_elapsed_sec}s)` : "";
  const stage = st.current_stage ? ` — ${st.current_stage}` : "";
  document.getElementById("ai-job-detail").textContent =
    `Analyzed: ${st.succeeded} • Skipped: ${st.skipped} • Failed: ${st.failed}` +
    (st.current_track ? ` • Now: ${st.current_track}${stage}${elapsed}` : "");
  document.getElementById("ai-job-fill").style.width = `${st.percent || 0}%`;
}

async function pollAiStructureStatus() {
  try {
    const st = await api("/api/audio/ai-structure/status");
    updateAiJobPanel(st);
    if (st && st.running) {
      _wasAiJobRunning = true;
      ensureAiJobPolling();
    }
  } catch (_) {}
}

function ensureAiJobPolling() {
  if (_aiJobTimer) return;
  _aiJobTimer = setInterval(async () => {
    try {
      const st = await api("/api/audio/ai-structure/status");
      updateAiJobPanel(st);
      if (!st.running) {
        clearInterval(_aiJobTimer);
        _aiJobTimer = null;
        if (_wasAiJobRunning) {
          _wasAiJobRunning = false;
          if (st.failed > 0 && st.succeeded === 0) {
            toast(
              `AI Structure scan failed (${st.failed} track(s)): ${st.error || "Check container logs"}`,
              "error"
            );
          } else if (st.failed > 0) {
            toast(
              `🧠 AI Structure scan finished: ${st.succeeded} mapped, ${st.failed} failed (${st.error || "see logs"}).`,
              "info"
            );
          } else {
            toast(
              `🧠 AI Structure scan finished: ${st.succeeded} track(s) mapped with exact Intro/Outro & Bar-1 Downbeats!`,
              st.succeeded > 0 ? "success" : "info"
            );
          }
          if (state.view === "loose") {
            _looseReport = null;
            renderLooseTracks(false);
          }
        }
      }
    } catch (_) {}
  }, 2500);
}

async function cancelAiStructureScan() {
  try {
    const res = await api("/api/audio/ai-structure/cancel", { method: "POST" });
    toast(res.message || "Cancelling AI Structure scan...", "info");
  } catch (err) {
    toast(err.message, "error");
  }
}

async function openAiStructureScanModal() {
  const selected = Array.from(_looseSelectedPaths);
  const allTracks = _looseReport?.tracks || [];
  const aiDone = allTracks.filter((t) => t.ai_analyzed).length;
  const aiMissing = Math.max(0, allTracks.length - aiDone);

  let statusInfo = null;
  try {
    statusInfo = await api("/api/audio/ai-structure/status");
  } catch (_) {}

  const hasGpu = Boolean(statusInfo && statusInfo.gpu_available);
  const gpuLabel = hasGpu
    ? `${statusInfo.gpu_name || "NVIDIA CUDA GPU"}${statusInfo.vram_gb ? ` (${statusInfo.vram_gb} GB VRAM)` : ""}`
    : "";

  openModal(
    "🧠 AI Music Structure & Pro DJ Cues (allin1)",
    "Uses the local all-in-one-infer neural network to detect exact Intro, Drop, Breakdown, Outro sections & Bar-1 Downbeats.",
    `
      ${
        statusInfo && statusInfo.ai_available === false
          ? `<div class="panel" style="border-color:var(--danger);margin-bottom:12px;padding:10px 12px;">
              <strong>AI engine not installed yet in this container.</strong>
              <div class="muted" style="font-size:0.78rem;margin-top:4px;">Rebuild the Docker image with Deckarr v2.4.0+ to install <code>all-in-one-infer</code> (${esc(statusInfo.ai_error || "")}).</div>
             </div>`
          : statusInfo && statusInfo.error
            ? `<div class="panel" style="border-color:var(--warn);margin-bottom:12px;padding:10px 12px;">
                <strong>Last AI scan error:</strong>
                <div class="muted" style="font-size:0.78rem;margin-top:4px;"><code>${esc(statusInfo.error)}</code></div>
               </div>`
            : ""
      }
      ${
        hasGpu
          ? `<div class="panel" style="border-color:var(--ok, #34d399);background:rgba(52, 211, 153, 0.10);margin-bottom:12px;padding:10px 12px;">
              <strong>&#128640; NVIDIA GPU Acceleration Active:</strong> ${esc(gpuLabel)}
              <div class="muted" style="font-size:0.78rem;margin-top:3px;">Deep AI (<code>harmonix-fold0</code> &amp; <code>harmonix-all</code> + HTDemucs) automatically runs on your GPU (~10× faster than CPU!).</div>
             </div>`
          : ""
      }
      <div class="panel" style="background:var(--bg-surface-2);padding:10px 12px;margin-bottom:12px;">
        <div><strong>Progress in Loose Tracks:</strong> ${aiDone} / ${allTracks.length} AI-mapped (${aiMissing} remaining)</div>
        <div class="muted" style="font-size:0.78rem;margin-top:4px;">
          • ${hasGpu ? "With GPU acceleration, Deep AI analysis takes only ~2–5 sec per track (runs safely in the background while you listen)." : "On CPU, AI structure analysis takes ~8–20 sec per track (runs safely in the background while you listen)."}<br/>
          • <strong>Auto-DJ automatically prioritizes AI-mapped tracks</strong>, so even scanning 25–50 tracks first gives you instant club-grade DJ sets!<br/>
          • Your manual <strong>IN / OUT</strong> edits are always preserved.
        </div>
      </div>
      <div class="form-grid">
        <div class="form-field" style="grid-column:1/-1;">
          <label>Tracks to Analyze</label>
          <select id="ai-scan-scope">
            ${selected.length ? `<option value="selected" selected>Selected tracks only (${selected.length} track(s))</option>` : ""}
            <option value="25" ${!selected.length ? "selected" : ""}>Next 25 unanalyzed tracks ${hasGpu ? "(~1–2 min on GPU!)" : "(~4–7 min — fastest way to test!)"}</option>
            <option value="50">Next 50 unanalyzed tracks ${hasGpu ? "(~2–4 min on GPU)" : "(~10–15 min)"}</option>
            <option value="100">Next 100 unanalyzed tracks ${hasGpu ? "(~4–8 min on GPU)" : "(~20–30 min)"}</option>
            <option value="all">ALL ${aiMissing} unanalyzed Loose Tracks (${hasGpu ? "fast GPU batch job" : "overnight background job"})</option>
          </select>
        </div>
        <div class="form-field" style="grid-column:1/-1;">
          <label>Analysis Engine / Speed ${hasGpu ? "(NVIDIA GPU Ready)" : "on CPU"}</label>
          <select id="ai-scan-model">
            <option value="fast-librosa" ${hasGpu ? "" : "selected"}>&#9889; Ultra-Fast Librosa Beatgrid &amp; Spectral Intro/Outro (~2–4 sec/track on CPU)</option>
            <option value="harmonix-fold0" ${hasGpu ? "selected" : ""}>&#129504; Deep AI — harmonix-fold0 (${hasGpu ? "~2–5 sec/track on GPU — recommended!" : "~60–100 sec/track, HTDemucs 4-stem + single Harmonix model"})</option>
            <option value="harmonix-all">&#129504; Deep AI Max — harmonix-all (${hasGpu ? "~6–12 sec/track on GPU, HTDemucs + 8-model ensemble" : "~3–5 min/track, HTDemucs + 8-model ensemble"})</option>
          </select>
        </div>
        <div class="form-field" style="grid-column:1/-1;">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
            <input type="checkbox" id="ai-scan-force" style="width:auto;" />
            <span>Re-analyze tracks that already have AI structure data</span>
          </label>
        </div>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="startAiStructureBatchFromModal()">&#129504; Start AI Scan</button>
    `
  );
}

async function startAiStructureBatchFromModal() {
  const scope = document.getElementById("ai-scan-scope")?.value || "25";
  const force = document.getElementById("ai-scan-force")?.checked ?? false;
  const model = document.getElementById("ai-scan-model")?.value || "fast-librosa";
  const payload = { file_paths: [], force, limit: null, model };
  if (scope === "selected") {
    payload.file_paths = Array.from(_looseSelectedPaths);
  } else if (scope !== "all") {
    payload.limit = parseInt(scope, 10) || 25;
  }
  try {
    const res = await api("/api/audio/ai-structure/start", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    closeModal();
    if (!res.started) {
      toast(res.error || res.message || "Could not start AI scan", res.error ? "error" : "info");
      return;
    }
    toast(res.message, "success");
    _wasAiJobRunning = true;
    updateAiJobPanel(res);
    ensureAiJobPolling();
  } catch (err) {
    toast(err.message, "error");
  }
}

function openRekordboxImportModal() {
  openModal(
    "📥 Import Pioneer Rekordbox XML Cues",
    "Import Hot Cues, Memory Cues (Mix-In / Mix-Out) and exact BPM Beatgrids from Rekordbox (File → Export Collection in xml format).",
    `
      <div class="form-grid">
        <div class="form-field" style="grid-column:1/-1;">
          <label>Select rekordbox.xml file from your computer</label>
          <input type="file" id="rb-xml-file" accept=".xml,text/xml" />
        </div>
        <div class="muted" style="grid-column:1/-1;font-size:0.78rem;">
          Deckarr matches tracks by filename against your Loose Tracks &amp; analyzed library and imports their Mix-In / Mix-Out cues and beatgrid offsets without touching your audio files.
        </div>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" id="rb-import-btn" onclick="submitRekordboxImport()">Import Cues</button>
    `
  );
}

async function submitRekordboxImport() {
  const input = document.getElementById("rb-xml-file");
  const file = input && input.files && input.files[0];
  if (!file) return toast("Please choose a rekordbox.xml file first.", "error");
  const btn = document.getElementById("rb-import-btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Importing...";
  }
  try {
    const xmlText = await file.text();
    const res = await api("/api/audio/cues/import-rekordbox", {
      method: "POST",
      body: JSON.stringify({ xml_content: xmlText }),
    });
    closeModal();
    toast(
      `Rekordbox XML imported! Matched ${res.matched_tracks} / ${res.total_xml_tracks} tracks, updated cues on ${res.updated_cues} track(s).`,
      "success"
    );
    if (state.view === "loose") {
      _looseReport = null;
      renderLooseTracks(false);
    }
  } catch (err) {
    toast(`Rekordbox import error: ${err.message}`, "error");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Import Cues";
    }
  }
}

async function analyzeSelectedLooseTracks() {
  const targets = Array.from(_looseSelectedPaths);
  const label = targets.length
    ? `${targets.length} selected track(s)`
    : "ALL unanalyzed tracks in Loose Tracks";
  try {
    const res = await api("/api/loose-tracks/analyze/start", {
      method: "POST",
      body: JSON.stringify({ file_paths: targets }),
    });
    if (!res.ok) {
      toast(res.message || "Could not start BPM/Key/FLAC scan", "error");
      return;
    }
    toast(res.already_running ? res.message : `Started background BPM / Key / Fake-FLAC scan for ${label}!`, "info");
    _wasBpmJobRunning = true;
    updateBpmJobPanel(res.status);
    ensureBpmJobPolling();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function cancelLooseAnalysisScan() {
  try {
    const st = await api("/api/loose-tracks/analyze/cancel", { method: "POST" });
    updateBpmJobPanel(st);
  } catch (err) {
    toast(err.message, "error");
  }
}

function updateBpmJobPanel(st) {
  const panel = document.getElementById("bpm-job-panel");
  if (!panel || !st) return;
  if (!st.running) {
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");
  const pct = st.total > 0 ? Math.min(100, Math.round((st.done / st.total) * 100)) : 0;
  const fill = document.getElementById("bpm-job-fill");
  if (fill) fill.style.width = `${pct}%`;
  const det = document.getElementById("bpm-job-detail");
  if (det) {
    det.textContent =
      `${st.done} / ${st.total} (${pct}%) • +${st.analyzed} new, ${st.cached} cached` +
      (st.transcodes > 0 ? ` • ⚠ ${st.transcodes} Fake-FLAC` : "") +
      (st.current_track ? ` — ${st.current_track}` : "");
  }
}

function ensureBpmJobPolling() {
  if (_bpmJobTimer) return;
  _bpmJobTimer = setInterval(pollLooseAnalysisStatus, 1500);
}

async function pollLooseAnalysisStatus() {
  try {
    const st = await api("/api/loose-tracks/analyze/status");
    updateBpmJobPanel(st);
    if (st.running) {
      _wasBpmJobRunning = true;
      ensureBpmJobPolling();
    } else {
      if (_bpmJobTimer) {
        clearInterval(_bpmJobTimer);
        _bpmJobTimer = null;
      }
      if (_wasBpmJobRunning) {
        _wasBpmJobRunning = false;
        toast(st.message || "BPM / Key / Fake-FLAC scan finished!", st.transcodes > 0 ? "error" : "success");
        _looseReport = null;
        if (state.view === "loose") renderLooseTracks(true);
      }
    }
  } catch (_) {}
}

async function startLooseFingerprintScan(force = false) {
  try {
    const res = await api(`/api/loose-tracks/fingerprint/start?force=${force ? "true" : "false"}`, { method: "POST" });
    if (!res.ok) {
      toast(res.message || "Could not start fingerprint scan", "error");
      return;
    }
    toast(res.message || "Fingerprint scan started in background!", "info");
    _wasFpJobRunning = true;
    updateFpJobPanel(res.status);
    ensureFpJobPolling();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function cancelLooseFingerprintScan() {
  try {
    const st = await api("/api/loose-tracks/fingerprint/cancel", { method: "POST" });
    updateFpJobPanel(st);
  } catch (err) {
    toast(err.message, "error");
  }
}

function updateFpJobPanel(st) {
  const panel = document.getElementById("fp-job-panel");
  if (!panel || !st) return;
  if (!st.running) {
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");
  const pct = st.total > 0 ? Math.min(100, Math.round((st.done / st.total) * 100)) : 0;
  const fill = document.getElementById("fp-job-fill");
  if (fill) fill.style.width = `${pct}%`;
  const det = document.getElementById("fp-job-detail");
  if (det) {
    det.textContent = `${st.done} / ${st.total} (${pct}%) • +${st.computed} new, ${st.cached} cached` + (st.current_track ? ` — ${st.current_track}` : "");
  }
}

function ensureFpJobPolling() {
  if (_fpJobTimer) return;
  _fpJobTimer = setInterval(pollLooseFingerprintStatus, 1500);
}

async function pollLooseFingerprintStatus() {
  try {
    const st = await api("/api/loose-tracks/fingerprint/status");
    updateFpJobPanel(st);
    if (st.running) {
      _wasFpJobRunning = true;
      ensureFpJobPolling();
    } else {
      if (_fpJobTimer) {
        clearInterval(_fpJobTimer);
        _fpJobTimer = null;
      }
      if (_wasFpJobRunning) {
        _wasFpJobRunning = false;
        toast(st.message || "Acoustic fingerprint scan finished!", "success");
        _looseReport = null;
        if (state.view === "loose") renderLooseTracks(true);
      }
    }
  } catch (_) {}
}

function _recomputeLooseSummaryFromMemory() {
  const tracks = _looseReport.tracks || [];
  const byGroup = new Map();
  for (const t of tracks) {
    if (t.duplicate_group_id) {
      if (!byGroup.has(t.duplicate_group_id)) byGroup.set(t.duplicate_group_id, []);
      byGroup.get(t.duplicate_group_id).push(t);
    }
  }

  let duplicateGroups = 0;
  let exactDuplicates = 0;
  let qualityDuplicates = 0;
  let audioMatches = 0;
  let nameConflicts = 0;
  let reclaimableBytes = 0;

  for (const [, members] of byGroup.entries()) {
    if (members.length < 2) {
      // Only 1 survivor left -> no longer a duplicate!
      const sole = members[0];
      sole.duplicate_status = "unique";
      sole.duplicate_group_id = null;
      sole.recommended_keep = true;
      sole.diff_notes = [];
      continue;
    }
    duplicateGroups++;
    members.sort((a, b) => (b.quality_rank - a.quality_rank) || (b.bitrate_kbps - a.bitrate_kbps) || (b.duration_sec - a.duration_sec) || (b.size_bytes - a.size_bytes));
    members.forEach((m, i) => (m.recommended_keep = i === 0));
    const kind = members[0].duplicate_status;
    const extras = members.length - 1;
    if (kind === "exact") {
      exactDuplicates += extras;
      reclaimableBytes += members.slice(1).reduce((acc, m) => acc + m.size_bytes, 0);
    } else if (kind === "audio_match") {
      audioMatches += extras;
      reclaimableBytes += members.slice(1).reduce((acc, m) => acc + m.size_bytes, 0);
    } else if (kind === "name_conflict") {
      nameConflicts += extras;
      reclaimableBytes += members.slice(1).reduce((acc, m) => acc + m.size_bytes, 0);
    } else if (kind === "quality") {
      qualityDuplicates += extras;
      reclaimableBytes += members.slice(1).reduce((acc, m) => acc + m.size_bytes, 0);
    }
  }

  _looseReport.summary = {
    ...(_looseReport.summary || {}),
    total_tracks: tracks.length,
    total_size_bytes: tracks.reduce((acc, t) => acc + (t.size_bytes || 0), 0),
    duplicate_groups: duplicateGroups,
    exact_duplicates: exactDuplicates,
    quality_duplicates: qualityDuplicates,
    audio_matches: audioMatches,
    name_conflicts: nameConflicts,
    mix_variants: 0,
    fingerprinted_count: tracks.filter((t) => t.has_fingerprint).length,
    reclaimable_bytes: reclaimableBytes,
  };
}

function _updateLooseBulkButton() {
  const n = _looseSelectedPaths.size;
  const delBtn = document.getElementById("loose-bulk-delete-btn");
  const bar = document.getElementById("loose-selection-bar");
  const countEl = document.getElementById("loose-sel-count");
  if (bar) {
    bar.classList.toggle("hidden", n === 0);
  }
  if (countEl) {
    countEl.textContent = `${n} track${n === 1 ? "" : "s"} selected`;
  }
  if (delBtn) {
    delBtn.textContent = `Delete Selected (${n})`;
    delBtn.disabled = n === 0;
  }
  const cleanBtn = document.getElementById("loose-clean-btn");
  if (cleanBtn) {
    cleanBtn.innerHTML = `&#10024; Clean Names &amp; Tags (${n})`;
    cleanBtn.disabled = n === 0;
  }
}

function refreshLooseReportUI(preserveScroll = true) {
  const savedY = preserveScroll ? window.scrollY : 0;
  const s = _looseReport.summary;
  const audioMatches = s.audio_matches || 0;
  const nameConflicts = s.name_conflicts || 0;
  const fpCount = s.fingerprinted_count || 0;
  const totalFlags = s.exact_duplicates + s.quality_duplicates + audioMatches + nameConflicts;
  if (state.looseFilter === "variant") state.looseFilter = "all";

  const dupBadge = document.getElementById("badge-dupes");
  if (dupBadge) {
    if (totalFlags > 0) {
      dupBadge.textContent = totalFlags;
      dupBadge.classList.remove("hidden");
    } else {
      dupBadge.classList.add("hidden");
    }
  }

  // Clickable KPI summary cards act directly as the primary filter (with consistent left border on all 5 cards!)
  const kpi = document.getElementById("loose-kpi-grid");
  if (kpi) {
    kpi.innerHTML = `
      <div class="kpi-card info clickable ${state.looseFilter === "all" ? "active" : ""}" onclick="setLooseFilterUI('all')" title="Show all Loose Tracks">
        <div class="kpi-label">Total Loose Tracks</div>
        <div class="kpi-value">${s.total_tracks}</div>
        <div class="muted">${formatBytes(s.total_size_bytes)} &bull; ${fpCount} fingerprinted</div>
      </div>
      <div class="kpi-card exact clickable ${state.looseFilter === "exact" ? "active" : ""}" onclick="setLooseFilterUI('exact')" title="Click to filter Exact Duplicates">
        <div class="kpi-label">Exact Duplicates</div>
        <div class="kpi-value" style="color:var(--danger);">${s.exact_duplicates}</div>
        <div class="muted">Same track, length &amp; format</div>
      </div>
      <div class="kpi-card variant clickable ${state.looseFilter === "audio_match" ? "active" : ""}" onclick="setLooseFilterUI('audio_match')" title="Click to filter Audio Matches (Spelling Diff)">
        <div class="kpi-label">Audio Matches (Spelling)</div>
        <div class="kpi-value" style="color:var(--purple);">${audioMatches}</div>
        <div class="muted">Same song, slight artist/mix tag diff</div>
      </div>
      <div class="kpi-card conflict clickable ${state.looseFilter === "name_conflict" ? "active" : ""}" onclick="setLooseFilterUI('name_conflict')" title="Click to filter Name Conflicts (Check before deleting!)">
        <div class="kpi-label">&#9888; Name Conflicts</div>
        <div class="kpi-value" style="color:#fb923c;">${nameConflicts}</div>
        <div class="muted">Same audio, totally different name</div>
      </div>
      <div class="kpi-card quality clickable ${state.looseFilter === "quality" ? "active" : ""}" onclick="setLooseFilterUI('quality')" title="Click to filter Quality Differences">
        <div class="kpi-label">Quality Differences</div>
        <div class="kpi-value" style="color:var(--warn);">${s.quality_duplicates}</div>
        <div class="muted">${formatBytes(s.reclaimable_bytes)} reclaimable total</div>
      </div>
    `;
  }

  // Show a compact removable chip ONLY when a special filter (All Duplicates / Fake-FLAC) is active
  const chipEl = document.getElementById("loose-active-filter-chip");
  if (chipEl) {
    const filterNames = {
      flagged: "All Duplicates",
      transcode: "⚠ Fake-FLAC Suspects",
      exact: "Exact Duplicates",
      audio_match: "Audio Matches",
      name_conflict: "⚠ Name Conflicts",
      quality: "Quality Diffs",
    };
    if (state.looseFilter && state.looseFilter !== "all" && filterNames[state.looseFilter]) {
      chipEl.innerHTML = `<button class="btn btn-sm" onclick="setLooseFilterUI('all')" title="Clear filter" style="border-color:var(--accent);color:var(--accent);">${filterNames[state.looseFilter]} &times;</button>`;
    } else {
      chipEl.innerHTML = "";
    }
  }

  paintLooseTable(preserveScroll, savedY);
  _renderSmartCratesBar();
  _updateLooseBulkButton();
}

function startHarmonicDjMix() {
  // If user didn't select specific tracks, launch Infinite Auto-DJ across the whole library!
  if (!_looseSelectedPaths.size) {
    return startInfiniteAutoDj();
  }
  const filtered = _getFilteredLooseTracks();
  const chosen = filtered.filter((t) => _looseSelectedPaths.has(t.file_path));
  if (!chosen.length) return startInfiniteAutoDj();

  const sorted = typeof window.sortQueueHarmonically === "function" ? window.sortQueueHarmonically(chosen) : chosen;
  const queue = sorted.map((t) => ({
    file_path: t.file_path,
    artist: t.artist || "",
    title: t.title || "",
    label: `${t.artist} — ${t.title}`,
    format: t.format || "",
    bpm: t.bpm || null,
    camelot_key: t.camelot_key || "",
    musical_key: t.musical_key || "",
    energy_score: t.energy_score ?? null,
    is_transcode: t.is_transcode ?? null,
    loudness_lufs: t.loudness_lufs ?? null,
    replaygain_db: t.replaygain_db ?? null,
    beat_offset_sec: t.beat_offset_sec ?? null,
    mix_in_sec: t.mix_in_sec ?? null,
    mix_out_sec: t.mix_out_sec ?? null,
  }));

  if (window.CompilarrEngine) {
    window.CompilarrEngine.updateSettings({ mode: "automix", autoDj: true });
    updatePlayerDspPills();
  }
  const analyzedCount = queue.filter((q) => q.bpm && q.camelot_key).length;
  toast(
    `🎛 Harmonic DJ Set started (${queue.length} selected tracks, ${analyzedCount} Camelot/BPM matched — DJ Automix ON)!`,
    "success"
  );
  playQueue(queue, 0);
}

function playLooseTrackAt(idx) {
  const list = _getFilteredLooseTracks();
  const clicked = list[idx];
  if (!clicked) return;

  // When DJ Automix + Infinite Auto-DJ is active, start with THIS track and let Auto-DJ
  // pick harmonically & BPM-matched follow-up tracks instead of alphabetical order!
  const engine = window.CompilarrEngine;
  if (engine && engine.settings.mode === "automix" && engine.settings.autoDj) {
    playQueue(
      [
        {
          file_path: clicked.file_path,
          artist: clicked.artist || "",
          title: clicked.title || "",
          label: `${clicked.artist} — ${clicked.title}`,
          format: clicked.format || "",
          bpm: clicked.bpm || null,
          camelot_key: clicked.camelot_key || "",
          musical_key: clicked.musical_key || "",
          energy_score: clicked.energy_score ?? null,
          is_transcode: clicked.is_transcode ?? null,
          loudness_lufs: clicked.loudness_lufs ?? null,
          replaygain_db: clicked.replaygain_db ?? null,
          beat_offset_sec: clicked.beat_offset_sec ?? null,
          mix_in_sec: clicked.mix_in_sec ?? null,
          mix_out_sec: clicked.mix_out_sec ?? null,
        },
      ],
      0
    );
    return;
  }

  const queue = list.map((t) => ({
    file_path: t.file_path,
    artist: t.artist || "",
    title: t.title || "",
    label: `${t.artist} — ${t.title}`,
    format: t.format || "",
    bpm: t.bpm || null,
    camelot_key: t.camelot_key || "",
    musical_key: t.musical_key || "",
    energy_score: t.energy_score ?? null,
    is_transcode: t.is_transcode ?? null,
    loudness_lufs: t.loudness_lufs ?? null,
    replaygain_db: t.replaygain_db ?? null,
    beat_offset_sec: t.beat_offset_sec ?? null,
    mix_in_sec: t.mix_in_sec ?? null,
    mix_out_sec: t.mix_out_sec ?? null,
  }));
  playQueue(queue, idx);
}

function paintLooseTable(preserveScroll = false, savedY = 0) {
  const list = _getFilteredLooseTracks();
  const wrap = document.getElementById("loose-table-wrap");
  if (!wrap) return;
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state">No tracks match the selected filter.</div>`;
    return;
  }

  const allVisibleSelected = list.length > 0 && list.every((t) => _looseSelectedPaths.has(t.file_path));
  const renderedList = list.length > 400 ? list.slice(0, _looseRenderLimit) : list;
  const remainingCount = list.length - renderedList.length;

  // Pre-count visible tracks per duplicate group so group headers can show exact group size
  const groupVisibleCounts = new Map();
  for (const t of list) {
    if (t.duplicate_group_id) {
      groupVisibleCounts.set(t.duplicate_group_id, (groupVisibleCounts.get(t.duplicate_group_id) || 0) + 1);
    }
  }

  let lastGroupId = null;
  let renderedGroups = 0;

  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th style="width:32px;"><input type="checkbox" id="loose-cb-master" ${allVisibleSelected ? "checked" : ""} onchange="looseSelectVisible(this.checked)" style="width:auto;" title="Select / Deselect all visible tracks" /></th>
          <th>Status</th>
          <th>Play</th>
          <th>Artist &amp; Title</th>
          <th>BPM / Key / Energy</th>
          <th>Format &amp; Tech</th>
          <th>Length</th>
          <th>Size</th>
          <th>Differences / Report</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        ${renderedList
          .map((t, idx) => {
            const rowClass = t.duplicate_status !== "unique" ? `row-dup-${t.duplicate_status}` : "";
            const statusLabel =
              t.duplicate_status === "exact"
                ? "Exact Dup"
                : t.duplicate_status === "name_conflict"
                  ? `&#9888; Conflict ${t.audio_similarity ? `${Math.round(t.audio_similarity)}%` : ""}`
                  : t.duplicate_status === "audio_match"
                    ? `Audio ${t.audio_similarity ? `${Math.round(t.audio_similarity)}%` : "Match"}`
                    : t.duplicate_status === "quality"
                      ? "Quality Diff"
                      : "Unique";
            const groupTag = t.duplicate_group_id ? `<span class="muted" style="font-size:0.72rem;">#${t.duplicate_group_id}</span>` : "";
            const checked = _looseSelectedPaths.has(t.file_path) ? "checked" : "";
            const techParts = [
              t.bitrate_kbps ? `${t.bitrate_kbps} kbps` : "",
              t.sample_rate ? `${(t.sample_rate / 1000).toFixed(1)} kHz` : "",
              t.bit_depth ? `${t.bit_depth}-bit` : "",
            ].filter(Boolean);

            let groupDividerHtml = "";
            if (t.duplicate_group_id && t.duplicate_group_id !== lastGroupId) {
              const gCount = groupVisibleCounts.get(t.duplicate_group_id) || 2;
              const gTypeLabel =
                t.duplicate_status === "exact"
                  ? "Exact Duplicate Group"
                  : t.duplicate_status === "name_conflict"
                    ? "&#9888; Name Conflict Group — Same Audio, Different Names (Verify with Identify!)"
                    : t.duplicate_status === "audio_match"
                      ? "Acoustic Audio Match Group (Same Song, Spelling Diff)"
                      : "Quality Difference Group";
              const spacer = renderedGroups > 0 ? `<tr class="dup-group-sep-row"><td colspan="10"></td></tr>` : "";
              groupDividerHtml = `
                ${spacer}
                <tr class="dup-group-header-row hdr-${esc(t.duplicate_status)}">
                  <td colspan="10">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
                      <span>Group #${t.duplicate_group_id} &nbsp;•&nbsp; ${gTypeLabel} (${gCount} tracks)</span>
                      <span class="muted" style="font-weight:500;">${esc(t.artist)} — ${esc(t.title)}</span>
                    </div>
                  </td>
                </tr>
              `;
              renderedGroups++;
              lastGroupId = t.duplicate_group_id;
            } else if (!t.duplicate_group_id && lastGroupId !== null) {
              groupDividerHtml = `<tr class="dup-group-sep-row"><td colspan="10"></td></tr>`;
              lastGroupId = null;
            }

            return `
              ${groupDividerHtml}
              <tr class="${rowClass}">
                <td><input type="checkbox" class="loose-cb" ${checked} onchange="toggleLooseSelect(${jsStr(t.file_path)}, this.checked)" style="width:auto;" /></td>
                <td>
                  <span class="badge badge-${esc(t.duplicate_status)}">${statusLabel}</span> ${groupTag}
                  ${t.duplicate_status !== "unique" && t.recommended_keep ? `<div style="margin-top:4px;"><span class="badge badge-keep">&#9733; Keep Best</span></div>` : ""}
                </td>
                <td style="white-space:nowrap;">
                  <div style="display:flex;gap:4px;align-items:center;">
                    <button class="btn btn-sm" onclick="playLooseTrackAt(${idx})" title="Play from here">&#9654;</button>
                    <button class="btn btn-sm btn-radio-mini" onclick="startDjRadioFromLoose(${idx})" title="Start Harmonic DJ Radio from this track (auto-queues 5 matched tracks + Auto-DJ)">&#128251;</button>
                  </div>
                </td>
                <td>
                  <div style="font-weight:600;">
                    ${
                      t.artist && t.artist.toLowerCase() !== "unknown artist"
                        ? `<button type="button" class="artist-discog-link" onclick="openArtistDiscographyModal(${jsStr(t.artist)})" title="View full Discogs &amp; MusicBrainz discography for ${esc(t.artist)}">${esc(t.artist)}</button>`
                        : esc(t.artist)
                    } — ${esc(t.title)}
                  </div>
                  <div class="muted" style="font-size:0.74rem;">${esc(t.file_name)}</div>
                </td>
                <td style="white-space:nowrap;">
                  ${t.bpm ? `<span class="badge badge-downloading">${esc(t.bpm)}</span>` : `<span class="muted">—</span>`}
                  ${t.camelot_key ? ` <span class="badge badge-unmixed" title="${esc(t.musical_key || "")}">${esc(t.camelot_key)}</span>` : ""}
                  ${t.energy_score ? ` ${renderEnergyBadge(t.energy_score)}` : ""}
                  ${t.cue_source === "manual" ? ` <span title="Manual Mix-In / Mix-Out cues saved" style="font-size:0.78rem;">&#9995;</span>` : t.ai_analyzed ? ` <span title="AI Music Structure &amp; Downbeats mapped (allin1)" style="font-size:0.78rem;">&#129504;</span>` : t.cue_source === "dj_tag" ? ` <span title="Rekordbox / Serato DJ cues imported" style="font-size:0.78rem;">&#127991;</span>` : ""}
                </td>
                <td>
                  <span class="chip">${esc(t.format)}</span>
                  <div class="muted" style="font-size:0.73rem;margin-top:2px;">${esc(techParts.join(" • "))}</div>
                  ${t.is_transcode === true ? `<div style="margin-top:2px;"><span class="badge badge-failed">&#9888; Fake FLAC? (${t.cutoff_khz || 16}kHz)</span></div>` : ""}
                </td>
                <td style="font-family:monospace;">${formatDurationSec(t.duration_sec)}</td>
                <td>${formatBytes(t.size_bytes)}</td>
                <td style="font-size:0.78rem;">
                  ${(t.diff_notes || []).map((n) => `<div>${esc(n)}</div>`).join("") || `<span class="muted">—</span>`}
                </td>
                <td>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;">
                    <button class="btn btn-sm" onclick="identifyLooseTrack(${jsStr(t.file_path)}, ${jsStr(t.file_name)})" title="Identify real track via AcoustID &amp; MusicBrainz or edit tags/filename">&#128269; Identify</button>
                    <button class="btn btn-sm btn-danger" onclick="deleteLooseTrack(${jsStr(t.file_path)}, ${jsStr(t.file_name)})">Delete</button>
                  </div>
                </td>
              </tr>
            `;
          })
          .join("")}
      </tbody>
    </table>
    ${
      remainingCount > 0
        ? `<div style="display:flex;align-items:center;justify-content:center;gap:10px;padding:14px;border-top:1px solid var(--border);">
            <span class="muted">Showing ${renderedList.length} of ${list.length} tracks</span>
            <button class="btn btn-sm" onclick="_looseRenderLimit += 250; paintLooseTable(true, window.scrollY);">Show 250 More</button>
            <button class="btn btn-sm" onclick="_looseRenderLimit = 999999; paintLooseTable(true, window.scrollY);">Show All (${list.length})</button>
          </div>`
        : ""
    }
  `;

  _syncLooseMasterCheckbox(list);

  if (preserveScroll) {
    requestAnimationFrame(() => window.scrollTo(0, savedY));
  }
}

function _syncLooseMasterCheckbox(visibleList = null) {
  const master = document.getElementById("loose-cb-master");
  if (!master) return;
  const list = visibleList || _getFilteredLooseTracks();
  if (!list.length) {
    master.checked = false;
    master.indeterminate = false;
    return;
  }
  let selectedCount = 0;
  for (const t of list) {
    if (_looseSelectedPaths.has(t.file_path)) selectedCount++;
  }
  master.checked = selectedCount === list.length;
  master.indeterminate = selectedCount > 0 && selectedCount < list.length;
}

function toggleLooseSelect(filePath, isChecked) {
  if (isChecked) _looseSelectedPaths.add(filePath);
  else _looseSelectedPaths.delete(filePath);
  _syncLooseMasterCheckbox();
  _updateLooseBulkButton();
}

function looseSelectVisible(checked) {
  const list = _getFilteredLooseTracks();
  for (const t of list) {
    if (checked) _looseSelectedPaths.add(t.file_path);
    else _looseSelectedPaths.delete(t.file_path);
  }
  // Toggle checkboxes in-place without rebuilding 2,500+ DOM rows!
  document.querySelectorAll("#loose-table-wrap .loose-cb").forEach((cb) => {
    cb.checked = checked;
  });
  _syncLooseMasterCheckbox(list);
  _updateLooseBulkButton();
}

function looseSelectAutoDuplicates() {
  let added = 0;
  for (const t of _looseReport?.tracks || []) {
    if ((t.duplicate_status === "exact" || t.duplicate_status === "quality") && !t.recommended_keep) {
      _looseSelectedPaths.add(t.file_path);
      added++;
    }
  }
  paintLooseTable(true, window.scrollY);
  _updateLooseBulkButton();
  toast(`Selected ${added} exact / lower-quality duplicate(s) for review (kept all ★ Best unchecked).`, "info");
}

function _applyLooseDeletionInPlace(deletedPaths) {
  const deletedSet = new Set(deletedPaths);
  _looseReport.tracks = (_looseReport.tracks || []).filter((t) => !deletedSet.has(t.file_path));
  for (const p of deletedPaths) _looseSelectedPaths.delete(p);
  _recomputeLooseSummaryFromMemory();
  refreshLooseReportUI(true);
}

async function identifyLooseTrack(filePath, fileName) {
  openModal(
    `Identify Real Track — ${fileName}`,
    "Checks the audio via AcoustID (if key configured) and verifies official track duration on MusicBrainz.",
    `<div class="loading-state">Checking AcoustID &amp; MusicBrainz...</div>`
  );
  try {
    const res = await api("/api/loose-tracks/identify", {
      method: "POST",
      body: JSON.stringify({ file_path: filePath }),
    });

    // 1. AcoustID acoustic identification block
    let acoustHtml = "";
    if (!res.acoustid_configured) {
      acoustHtml = `
        <div class="panel" style="margin-bottom:12px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
            <div>
              <strong>AcoustID Audio Recognition (Not Configured)</strong>
              <div class="muted" style="font-size:0.8rem;margin-top:2px;">Add a free AcoustID API key in <strong>Settings &rarr; Metadata, Folders &amp; Tagging</strong> to identify the exact song directly from its audio waveform.</div>
            </div>
            <button class="btn btn-sm btn-primary" onclick="closeModal();navigate('settings',{settingsTab:'media'})">Open Settings</button>
          </div>
        </div>
      `;
    } else if (res.acoustid_error) {
      acoustHtml = `<div class="panel" style="margin-bottom:12px;border-color:var(--danger);"><strong>AcoustID Error:</strong> ${esc(res.acoustid_error)}</div>`;
    } else if (res.acoustid_matches && res.acoustid_matches.length) {
      acoustHtml = `
        <div class="panel" style="margin-bottom:12px;border-color:var(--accent);">
          <h3 style="margin-bottom:8px;">&#129516; AcoustID Acoustic Matches (What this audio actually is)</h3>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Match</th><th>Real Artist — Title</th><th>Length</th><th>Links &amp; Apply</th></tr></thead>
              <tbody>
                ${res.acoustid_matches
                  .map(
                    (m) => `
                  <tr>
                    <td><span class="badge badge-imported">${m.score_pct}%</span></td>
                    <td>
                      <div style="font-weight:600;">${esc(m.artist)} — ${esc(m.title)}</div>
                      ${m.albums && m.albums.length ? `<div class="muted" style="font-size:0.74rem;">${esc(m.albums.join(" • "))}</div>` : ""}
                    </td>
                    <td style="font-family:monospace;">${formatDurationSec(m.duration_sec)}</td>
                    <td>
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <button class="btn btn-sm btn-success" onclick="applyLooseTrackIdentityNow(${jsStr(res.file_path)}, ${jsStr(m.artist)}, ${jsStr(m.title)})" title="Write Artist &amp; Title tags (keeping BPM/Key) and rename file to Artist - Title">&#10003; Apply &amp; Rename</button>
                        ${m.mb_recording_id ? `<a class="ext-link-pill linked-mb" href="https://musicbrainz.org/recording/${encodeURIComponent(m.mb_recording_id)}" target="_blank" rel="noopener noreferrer">MB &#8599;</a>` : ""}
                      </div>
                    </td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;
    } else {
      acoustHtml = `<div class="panel" style="margin-bottom:12px;"><span class="muted">No AcoustID matches returned for this audio fingerprint yet.</span></div>`;
    }

    // 2. MusicBrainz Duration Verification block (works out of the box with no API key!)
    const mb = res.mb_check || {};
    let mbBadge = `<span class="badge badge-unmonitored">No official duration data</span>`;
    if (mb.matches_duration === true) {
      mbBadge = `<span class="badge badge-imported">&#10003; Duration Matches Official Track</span>`;
    } else if (mb.matches_duration === false) {
      mbBadge = `<span class="badge badge-failed">&#9888; Duration Mismatch — Likely Mislabeled!</span>`;
    }

    const mbRows = (mb.official_candidates || []).length
      ? `
        <div class="table-wrap" style="margin-top:8px;">
          <table>
            <thead><tr><th>Official Recording on MusicBrainz</th><th>Official Length</th><th>Diff vs Your File (${formatDurationSec(res.file_duration_sec)})</th><th>Link</th></tr></thead>
            <tbody>
              ${mb.official_candidates
                .map(
                  (c) => `
                <tr>
                  <td>${esc(c.artist)} — <strong>${esc(c.title)}</strong></td>
                  <td style="font-family:monospace;">${c.duration_sec ? formatDurationSec(c.duration_sec) : "—"}</td>
                  <td>${c.diff_sec !== null ? `<span class="badge ${c.matches_length ? "badge-imported" : "badge-failed"}">${c.matches_length ? "✓" : "⚠"} ${formatDurationSec(c.diff_sec)}</span>` : "—"}</td>
                  <td>${c.mb_recording_id ? `<a class="ext-link-pill linked-mb" href="https://musicbrainz.org/recording/${encodeURIComponent(c.mb_recording_id)}" target="_blank" rel="noopener noreferrer">MB &#8599;</a>` : "—"}</td>
                </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>`
      : `<div class="muted" style="margin-top:6px;">No MusicBrainz recordings found for "${esc(res.tagged_artist)} — ${esc(res.tagged_title)}".</div>`;

    const topAcoust = (res.acoustid_matches && res.acoustid_matches[0]) || null;
    const prefillArtist = topAcoust ? topAcoust.artist : res.tagged_artist;
    const prefillTitle = topAcoust ? topAcoust.title : res.tagged_title;

    document.getElementById("modal-body").innerHTML = `
      <div class="muted" style="margin-bottom:12px;">
        <strong>File on disk:</strong> <code>${esc(res.file_name)}</code> &nbsp;•&nbsp;
        <strong>Tagged as:</strong> ${esc(res.tagged_artist)} — ${esc(res.tagged_title)} &nbsp;•&nbsp;
        <strong>Actual Length:</strong> <code>${formatDurationSec(res.file_duration_sec)}</code>
      </div>
      ${acoustHtml}
      <div class="panel" style="margin-bottom:12px;">
        <h3 style="margin-bottom:8px;">&#9998; Custom Edit &amp; Apply Tags + Rename</h3>
        <div class="form-grid">
          <div class="form-field">
            <label>Artist</label>
            <input type="text" id="id-edit-artist" value="${esc(prefillArtist)}" />
          </div>
          <div class="form-field">
            <label>Title (incl. remix if any)</label>
            <input type="text" id="id-edit-title" value="${esc(prefillTitle)}" />
          </div>
        </div>
        <div class="form-actions">
          <button class="btn btn-sm btn-primary" onclick="applyCustomLooseIdentity(${jsStr(res.file_path)})">&#10003; Save Tags &amp; Rename File</button>
          <span class="muted" style="font-size:0.78rem;">Strips extra tags, preserves BPM, Camelot Key &amp; Fingerprint</span>
        </div>
      </div>
      <div class="panel">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px;">
          <strong>MusicBrainz Duration Check for Tagged Name</strong>
          ${mbBadge}
        </div>
        ${mb.note ? `<div class="muted" style="font-size:0.82rem;">${esc(mb.note)}</div>` : ""}
        ${mbRows}
      </div>
    `;
    document.getElementById("modal-footer").innerHTML = `<button class="btn" onclick="closeModal()">Close</button>`;
  } catch (err) {
    document.getElementById("modal-body").innerHTML = `<div class="empty-state">Identify failed: ${esc(err.message)}</div>`;
    document.getElementById("modal-footer").innerHTML = `<button class="btn" onclick="closeModal()">Close</button>`;
  }
}

async function applyCustomLooseIdentity(filePath) {
  const artist = (document.getElementById("id-edit-artist")?.value || "").trim();
  const title = (document.getElementById("id-edit-title")?.value || "").trim();
  if (!title) return toast("Title is required", "error");
  return applyLooseTrackIdentityNow(filePath, artist, title);
}

async function applyLooseTrackIdentityNow(filePath, artist, title) {
  toast(`Applying tags & renaming to "${artist} - ${title}"...`);
  try {
    const res = await api("/api/loose-tracks/apply-identity", {
      method: "POST",
      body: JSON.stringify({ file_path: filePath, artist, title }),
    });
    closeModal();
    _looseReport = null;
    toast(`Renamed & re-tagged → ${res.new_file_name}`, "success");
    renderLooseTracks(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function deleteLooseTrack(filePath, fileName) {
  if (!confirm(`Permanently delete "${fileName}" from Loose Tracks?`)) return;
  try {
    await api("/api/loose-tracks/file", {
      method: "DELETE",
      body: JSON.stringify({ file_path: filePath }),
    });
    _applyLooseDeletionInPlace([filePath]);
    toast(`Deleted "${fileName}"`, "success");
  } catch (err) {
    toast(err.message, "error");
  }
}

let _cleanPreviewPaths = [];

async function openCleanLooseTracksPreview() {
  const paths = Array.from(_looseSelectedPaths);
  if (!paths.length) return toast("Select one or more tracks first.", "error");
  openModal(
    `Clean Names & Tags Preview (${paths.length} selected)`,
    "Filenames become 'Artist - Title', [brackets] & dash-mixes → (parentheses), (Original Mix) / (Extended Mix) removed, feat. → (Featuring ...) in Title, vs./Presents normalized, and extra tags stripped (keeps Artist, Title, BPM & Camelot Key).",
    `<div class="loading-state">Scanning ${paths.length} selected track(s) for naming &amp; tag changes...</div>`
  );
  try {
    const res = await api("/api/loose-tracks/clean-preview", {
      method: "POST",
      body: JSON.stringify({ file_paths: paths }),
    });
    const changedItems = res.items || [];
    _cleanPreviewPaths = changedItems.map((i) => i.file_path);

    if (!changedItems.length) {
      document.getElementById("modal-body").innerHTML = `
        <div class="empty-state">
          &#10003; All ${res.total} selected track(s) already have clean filenames &amp; tags!
          ${res.missing_count > 0 ? `<div class="muted" style="margin-top:8px;">(${res.missing_count} stale path(s) skipped — click Rescan Loose Tracks to refresh)</div>` : ""}
        </div>
      `;
      document.getElementById("modal-footer").innerHTML = `<button class="btn" onclick="closeModal()">Close</button>`;
      return;
    }

    const rowsHtml = changedItems
      .map((i) => {
        const fnHtml = i.will_rename
          ? `<div class="muted" style="font-size:0.74rem;text-decoration:line-through;">${esc(i.old_file_name)}</div>
             <div style="font-weight:600;color:var(--accent);">${esc(i.new_file_name)}</div>`
          : `<div style="font-size:0.8rem;">${esc(i.old_file_name)} <span class="muted">(unchanged)</span></div>`;
        const tagChanged = i.old_artist !== i.new_artist || i.old_title !== i.new_title;
        const tagHtml = `
          ${tagChanged ? `<div class="muted" style="font-size:0.73rem;">${esc(i.old_artist)} — ${esc(i.old_title)}</div>` : ""}
          <div style="font-size:0.8rem;">${esc(i.new_artist)} — ${esc(i.new_title)}</div>
          ${i.has_extra_tags ? `<span class="badge badge-wanted" style="margin-top:3px;">Strip extra tags (keep BPM &amp; Key)</span>` : ""}
        `;
        return `<tr><td>${fnHtml}</td><td>${tagHtml}</td></tr>`;
      })
      .join("");

    document.getElementById("modal-body").innerHTML = `
      <div class="muted" style="margin-bottom:10px;">
        <strong>${changedItems.length}</strong> track(s) ready to clean in this batch
        ${res.already_clean_count > 0 ? ` • ${res.already_clean_count} already clean (skipped)` : ""}
        ${res.has_more ? ` • <strong>More tracks remaining</strong> — run again after this batch to continue!` : ""}.
      </div>
      <div class="table-wrap" style="max-height:420px;overflow-y:auto;">
        <table>
          <thead><tr><th>Filename (Old &rarr; New)</th><th>Tags (Artist — Title)</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
    document.getElementById("modal-footer").innerHTML = `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-success" onclick="applyCleanLooseTracksNow()">&#10024; Apply Cleanup (${changedItems.length})</button>
    `;
  } catch (err) {
    document.getElementById("modal-body").innerHTML = `<div class="empty-state">Error: ${esc(err.message)}</div>`;
    document.getElementById("modal-footer").innerHTML = `<button class="btn" onclick="closeModal()">Close</button>`;
  }
}

async function applyCleanLooseTracksNow() {
  if (!_cleanPreviewPaths.length) return closeModal();
  toast(`Cleaning ${_cleanPreviewPaths.length} track(s)...`);
  try {
    const res = await api("/api/loose-tracks/clean-apply", {
      method: "POST",
      body: JSON.stringify({ file_paths: _cleanPreviewPaths }),
    });
    closeModal();
    _looseSelectedPaths.clear();
    _looseReport = null; // Force fresh reload from updated SQLite cache so renamed paths are reflected!
    toast(`Cleaned ${res.cleaned_count} track(s) (${res.renamed_count} renamed)!`, "success");
    if (res.errors && res.errors.length) {
      toast(`Some errors: ${res.errors[0]}`, "error");
    }
    renderLooseTracks(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function deleteSelectedLooseTracks() {
  const paths = Array.from(_looseSelectedPaths);
  if (!paths.length) return;
  if (!confirm(`Permanently delete ${paths.length} selected track(s) from Loose Tracks?`)) return;
  try {
    const res = await api("/api/loose-tracks/delete-batch", {
      method: "POST",
      body: JSON.stringify({ file_paths: paths }),
    });
    _applyLooseDeletionInPlace(res.deleted_paths || []);
    toast(`Deleted ${res.deleted_count} track(s)!`, "success");
    if (res.errors && res.errors.length) {
      toast(`Some errors: ${res.errors[0]}`, "error");
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

/* --- 5b. Artist Discography Browser (Discogs + MusicBrainz) --- */

const _discogState = {
  data: null,
  category: "all",
  filterText: "",
  hideOwned: false,
  expanded: {},      // key -> boolean
  trackCache: {},    // key -> { tracks, label, catalog_number }
  loadingTracks: {}, // key -> boolean
  searchCandidates: [],
  searchCtx: null,   // { mode: "loose" | "album", artist, title, query, releaseId }
  showAlts: false,
};

function _discogItemKey(item, idx) {
  return (
    (item.discogs_master_id ? `dm:${item.discogs_master_id}` : "") ||
    (item.discogs_release_id ? `dr:${item.discogs_release_id}` : "") ||
    (item.musicbrainz_release_group_id ? `mb:${item.musicbrainz_release_group_id}` : "") ||
    `idx:${idx}`
  );
}

function openArtistDiscographyPrompt() {
  // Collect top artists from Loose Tracks so the user can jump straight in with 1 click!
  const counts = new Map();
  for (const t of _looseReport?.tracks || []) {
    const raw = (t.artist || "").trim();
    if (!raw || raw.toLowerCase() === "unknown artist" || raw.toLowerCase() === "various artists") continue;
    counts.set(raw, (counts.get(raw) || 0) + 1);
  }
  const topArtists = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 24);

  openModal(
    "🎤 Artist Discography Browser",
    "Browse any artist's full Discogs & MusicBrainz discography (Albums, Singles, EPs & Remixes) and search/download directly.",
    `
      <div class="discog-search-bar">
        <input type="text" id="discog-prompt-input" placeholder="Type any artist name (e.g. Ferry Corsten, Armin van Buuren, Gouryella)..." onkeydown="if(event.key==='Enter'){submitArtistDiscographyPrompt();}" />
        <button class="btn btn-primary" onclick="submitArtistDiscographyPrompt()">&#128269; Browse</button>
      </div>
      ${
        topArtists.length
          ? `<div style="margin-top:12px;">
              <div class="muted" style="font-size:0.78rem;margin-bottom:8px;">Top artists in your Loose Tracks (click to open):</div>
              <div class="discog-chips">
                ${topArtists
                  .map(
                    ([name, cnt]) =>
                      `<button type="button" class="discog-chip-btn" onclick="openArtistDiscographyModal(${jsStr(name)})">${esc(name)} <span class="muted">(${cnt})</span></button>`
                  )
                  .join("")}
              </div>
            </div>`
          : ""
      }
    `,
    `<button class="btn" onclick="closeModal()">Close</button>`
  );
  setTimeout(() => document.getElementById("discog-prompt-input")?.focus(), 40);
}

function submitArtistDiscographyPrompt() {
  const val = (document.getElementById("discog-prompt-input")?.value || "").trim();
  if (!val) return toast("Please enter an artist name.", "error");
  openArtistDiscographyModal(val);
}

async function openArtistDiscographyModal(artistName, opts = {}) {
  const query = (artistName || "").trim();
  if (!query) return openArtistDiscographyPrompt();

  _discogState.searchCtx = null;
  _discogState.category = opts.preserveCategory ? _discogState.category : "all";
  _discogState.filterText = "";
  _discogState.expanded = {};
  _discogState.showAlts = false;

  openModal(
    `🎤 ${query} — Discography`,
    "Fetching full Discogs & MusicBrainz discography (Albums, Singles, EPs & Remixes)...",
    `<div class="loading-state">Loading Discogs &amp; MusicBrainz discography for <strong>${esc(query)}</strong>...</div>`,
    `<button class="btn" onclick="closeModal()">Close</button>`
  );

  const qs = new URLSearchParams({ artist: query });
  if (opts.discogsArtistId) qs.set("discogs_artist_id", String(opts.discogsArtistId));
  if (opts.musicbrainzArtistId) qs.set("musicbrainz_artist_id", String(opts.musicbrainzArtistId));
  if (opts.refresh) qs.set("refresh", "true");

  try {
    const data = await api(`/api/artists/discography?${qs.toString()}`);
    _discogState.data = data;
    _renderArtistDiscographyModal();
  } catch (err) {
    document.getElementById("modal-subtitle").textContent = "Discography lookup failed";
    document.getElementById("modal-body").innerHTML = `
      <div class="empty-state">
        <div style="margin-bottom:10px;">Could not load discography for <strong>${esc(query)}</strong>: ${esc(err.message)}</div>
        <button class="btn btn-primary" onclick="openArtistDiscographyPrompt()">Try another artist</button>
      </div>`;
  }
}

function _renderArtistDiscographyModal() {
  const data = _discogState.data;
  if (!data) return;
  _discogState.searchCtx = null;

  const artist = data.artist || {};
  const counts = data.counts || {};
  const localLoose = data.local_loose_tracks || [];
  const related = data.related_artists || [];
  const aliases = artist.aliases || [];
  const alts = data.alternatives || [];

  document.getElementById("modal-title").textContent = `🎤 ${artist.name || artist.query || "Artist"} — Discography`;
  document.getElementById("modal-subtitle").textContent =
    `${counts.all || 0} releases (${counts.album || 0} Albums • ${counts.single_ep || 0} Singles/EPs • ${counts.remix || 0} Remixes) • Sources: ${(data.sources_used || []).join(" + ") || "none"}${data.cached ? " (cached)" : ""}`;

  const body = document.getElementById("modal-body");
  const footer = document.getElementById("modal-footer");

  const avatarHtml = artist.cover_url
    ? `<img class="discog-avatar" src="${esc(artist.cover_url)}" alt="${esc(artist.name)}" onerror="this.outerHTML='<div class=\\'discog-avatar\\'>&#127908;</div>'" />`
    : `<div class="discog-avatar">&#127908;</div>`;

  const extLinks = [
    artist.discogs_url
      ? `<a class="btn btn-sm" href="${esc(artist.discogs_url)}" target="_blank" rel="noopener">Discogs &#8599;</a>`
      : "",
    artist.musicbrainz_url
      ? `<a class="btn btn-sm" href="${esc(artist.musicbrainz_url)}" target="_blank" rel="noopener">MusicBrainz &#8599;</a>`
      : "",
    artist.in_library && artist.library_series_id
      ? `<button class="btn btn-sm btn-success" onclick="closeModal();navigate('series-detail', { seriesId: ${artist.library_series_id} })">&#128191; Open in Artist Albums (${artist.library_imported_albums || 0}/${artist.library_total_albums || 0})</button>`
      : "",
  ]
    .filter(Boolean)
    .join("");

  const switchChips = [];
  for (const relName of related) {
    switchChips.push(
      `<button type="button" class="discog-chip-btn" onclick="openArtistDiscographyModal(${jsStr(relName)})">&#128100; ${esc(relName)}</button>`
    );
  }
  for (const al of aliases.slice(0, 8)) {
    if (!al || !al.name) continue;
    switchChips.push(
      `<button type="button" class="discog-chip-btn" onclick="openArtistDiscographyModal(${jsStr(al.name)}, { discogsArtistId: ${al.id ? Number(al.id) : "null"} })" title="Discogs alias of ${esc(artist.name)}">&#127991; ${esc(al.name)}</button>`
    );
  }

  body.innerHTML = `
    <div class="discog-search-bar">
      <input type="text" id="discog-jump-input" value="${esc(artist.name || "")}" placeholder="Switch to another artist..." onkeydown="if(event.key==='Enter'){openArtistDiscographyModal(this.value);}" />
      <button class="btn btn-sm btn-primary" onclick="openArtistDiscographyModal(document.getElementById('discog-jump-input').value)">Go</button>
      <button class="btn btn-sm" onclick="openArtistDiscographyModal(${jsStr(artist.name || artist.query)}, { discogsArtistId: ${artist.discogs_artist_id ? Number(artist.discogs_artist_id) : "null"}, musicbrainzArtistId: ${artist.musicbrainz_artist_id ? jsStr(artist.musicbrainz_artist_id) : "null"}, refresh: true, preserveCategory: true })" title="Bypass cache and fetch fresh data from Discogs &amp; MusicBrainz">&#8635; Refresh</button>
      ${
        alts.length
          ? `<button class="btn btn-sm" onclick="_discogState.showAlts=!_discogState.showAlts;_renderArtistDiscographyModal()" title="Pick a different Discogs/MusicBrainz artist match">Wrong artist? (${alts.length})</button>`
          : ""
      }
    </div>

    <div class="discog-hero">
      ${avatarHtml}
      <div class="discog-hero-body">
        <div class="discog-hero-title-row">
          <div class="discog-hero-title">${esc(artist.name || "Unknown Artist")}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">${extLinks}</div>
        </div>
        <div class="discog-chips" style="margin-top:6px;">
          <span class="badge ${localLoose.length ? "badge-imported" : "badge-unmonitored"}">&#127925; ${localLoose.length} Loose Track${localLoose.length === 1 ? "" : "s"} owned</span>
          ${
            artist.in_library
              ? `<span class="badge badge-downloading">&#128191; ${artist.library_imported_albums || 0} Album(s) in Library</span>`
              : `<span class="badge badge-unmonitored">Not in Artist Albums yet</span>`
          }
          ${(artist.genres || []).slice(0, 5).map((g) => `<span class="chip">${esc(g)}</span>`).join("")}
        </div>
        ${artist.profile ? `<div class="discog-bio">${esc(artist.profile)}${artist.profile.length >= 415 ? "…" : ""}</div>` : ""}
        ${
          switchChips.length
            ? `<div class="discog-chips">
                <span class="muted" style="font-size:0.74rem;">Aliases &amp; Collaborators:</span>
                ${switchChips.join("")}
              </div>`
            : ""
        }
        ${
          _discogState.showAlts && alts.length
            ? `<div class="discog-alt-list">
                <span class="muted" style="font-size:0.75rem;width:100%;">Switch to another matching artist:</span>
                ${alts
                  .map(
                    (a) =>
                      `<button type="button" class="discog-chip-btn" onclick="openArtistDiscographyModal(${jsStr(a.name)}, { discogsArtistId: ${a.discogs_artist_id ? Number(a.discogs_artist_id) : "null"}, musicbrainzArtistId: ${a.musicbrainz_artist_id ? jsStr(a.musicbrainz_artist_id) : "null"} })">${esc(a.name)} <span class="muted">(${esc(a.source)}${a.description ? ` • ${esc(a.description.slice(0, 36))}` : ""})</span></button>`
                  )
                  .join("")}
              </div>`
            : ""
        }
      </div>
    </div>

    <div class="discog-controls">
      <div class="pill-group" id="discog-cat-pills">
        <button class="pill-btn ${_discogState.category === "all" ? "active" : ""}" onclick="setDiscogCategory('all')">All (${counts.all || 0})</button>
        <button class="pill-btn ${_discogState.category === "single_ep" ? "active" : ""}" onclick="setDiscogCategory('single_ep')">&#127925; Singles &amp; EPs (${counts.single_ep || 0})</button>
        <button class="pill-btn ${_discogState.category === "album" ? "active" : ""}" onclick="setDiscogCategory('album')">&#128191; Albums (${counts.album || 0})</button>
        <button class="pill-btn ${_discogState.category === "remix" ? "active" : ""}" onclick="setDiscogCategory('remix')">&#127899; Remixes (${counts.remix || 0})</button>
        ${
          (counts.compilation || 0) > 0
            ? `<button class="pill-btn ${_discogState.category === "compilation" ? "active" : ""}" onclick="setDiscogCategory('compilation')">&#128230; Compilations (${counts.compilation})</button>`
            : ""
        }
        <button class="pill-btn ${_discogState.category === "owned_loose" ? "active" : ""}" onclick="setDiscogCategory('owned_loose')">&#9989; In Loose (${localLoose.length})</button>
      </div>
      <div class="discog-filter-row">
        <input type="text" id="discog-filter-input" value="${esc(_discogState.filterText)}" placeholder="Filter by title, year, or label..." oninput="setDiscogFilter(this.value)" />
        ${
          _discogState.category !== "owned_loose"
            ? `<label style="display:flex;align-items:center;gap:6px;font-size:0.8rem;cursor:pointer;color:var(--text-muted);">
                <input type="checkbox" ${_discogState.hideOwned ? "checked" : ""} onchange="toggleDiscogHideOwned(this.checked)" style="width:auto;" />
                <span>Hide already owned</span>
              </label>`
            : ""
        }
      </div>
    </div>

    <div id="discog-list-wrap"></div>
  `;

  footer.innerHTML = `<button class="btn" onclick="closeModal()">Close</button>`;
  _paintDiscogItemsList();
}

function setDiscogCategory(cat) {
  _discogState.category = cat;
  _renderArtistDiscographyModal();
}

function setDiscogFilter(val) {
  _discogState.filterText = val || "";
  _paintDiscogItemsList();
}

function toggleDiscogHideOwned(checked) {
  _discogState.hideOwned = Boolean(checked);
  _paintDiscogItemsList();
}

function _paintDiscogItemsList() {
  const wrap = document.getElementById("discog-list-wrap");
  const data = _discogState.data;
  if (!wrap || !data) return;

  const artist = data.artist || {};
  const needle = (_discogState.filterText || "").trim().toLowerCase();

  // Special tab: show all tracks by this artist currently in the user's Loose Tracks folder
  if (_discogState.category === "owned_loose") {
    let owned = [...(data.local_loose_tracks || [])];
    if (needle) {
      owned = owned.filter(
        (t) =>
          (t.artist || "").toLowerCase().includes(needle) ||
          (t.title || "").toLowerCase().includes(needle) ||
          (t.format || "").toLowerCase().includes(needle)
      );
    }
    if (!owned.length) {
      wrap.innerHTML = `<div class="empty-state">No Loose Tracks found for <strong>${esc(artist.name)}</strong> matching this filter.</div>`;
      return;
    }
    wrap.innerHTML = `
      <div class="table-wrap">
        <table>
          <thead><tr><th>Play</th><th>Artist &amp; Title</th><th>BPM / Key</th><th>Format</th><th>Length</th></tr></thead>
          <tbody>
            ${owned
              .map(
                (t) => `
                <tr>
                  <td><button class="btn btn-sm" onclick="playDiscogOwnedTrack(${jsStr(t.file_path)}, ${jsStr(`${t.artist} — ${t.title}`)}, ${jsStr(t.format || "")}, ${t.bpm || "null"})">&#9654;</button></td>
                  <td><div style="font-weight:600;">${esc(t.artist)} — ${esc(t.title)}</div><div class="muted" style="font-size:0.74rem;">${esc(t.file_name || "")}</div></td>
                  <td>${t.bpm ? `<span class="badge badge-downloading">${esc(t.bpm)}</span>` : "—"} ${t.camelot_key ? `<span class="badge badge-unmixed">${esc(t.camelot_key)}</span>` : ""}</td>
                  <td><span class="chip">${esc(t.format || "—")}</span></td>
                  <td style="font-family:monospace;">${formatDurationSec(t.duration_sec || 0)}</td>
                </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>`;
    return;
  }

  let items = (data.items || []).map((item, idx) => ({ item, idx }));
  if (_discogState.category !== "all") {
    items = items.filter(({ item }) => item.category === _discogState.category);
  }
  if (_discogState.hideOwned) {
    items = items.filter(({ item }) => !item.in_loose_tracks && item.library_status !== "imported" && item.library_status !== "curated");
  }
  if (needle) {
    items = items.filter(({ item }) => {
      const hay = `${item.title || ""} ${item.artist || ""} ${item.year || ""} ${item.label || ""} ${item.format || ""}`.toLowerCase();
      return hay.includes(needle);
    });
  }

  if (!items.length) {
    wrap.innerHTML = `<div class="empty-state">No discography items match this filter.</div>`;
    return;
  }

  const MAX_SHOW = 200;
  const shown = items.slice(0, MAX_SHOW);

  wrap.innerHTML = `
    <div class="discog-list">
      ${shown
        .map(({ item, idx }) => {
          const key = _discogItemKey(item, idx);
          const isExpanded = Boolean(_discogState.expanded[key]);
          const isLoadingTr = Boolean(_discogState.loadingTracks[key]);
          const trData = _discogState.trackCache[key];
          const isAlbumLike = item.category === "album" || item.category === "compilation";
          const isOwned = Boolean(item.in_loose_tracks || item.library_status === "imported" || item.library_status === "curated");
          const firstMatch = (item.loose_matches || [])[0];

          const typeBadgeClass =
            item.category === "album"
              ? "badge-downloading"
              : item.category === "remix"
                ? "badge-unmixed"
                : item.category === "compilation"
                  ? "badge-curated"
                  : "badge-unmonitored";

          const coverHtml = item.cover_url
            ? `<img class="discog-cover" src="${esc(item.cover_url)}" loading="lazy" alt="" onerror="this.outerHTML='<div class=\\'discog-cover\\'>${isAlbumLike ? "&#128191;" : "&#127925;"}</div>'" />`
            : `<div class="discog-cover">${isAlbumLike ? "&#128191;" : "&#127925;"}</div>`;

          // Search query defaults for Single/EP vs Remix
          const searchArtist = item.category === "remix" ? item.artist || artist.name : artist.name;
          const searchTitle =
            item.category === "remix" && !item.title.toLowerCase().includes((artist.name || "").toLowerCase())
              ? `${item.title} ${artist.name} Remix`
              : item.title;

          let ownedBadgeHtml = "";
          if (item.library_status === "imported" || item.library_status === "curated") {
            ownedBadgeHtml += `<span class="badge badge-imported">&#10003; Album Owned${item.library_quality ? ` (${esc(item.library_quality)})` : ""}</span>`;
          } else if (item.library_status === "downloading") {
            ownedBadgeHtml += `<span class="badge badge-downloading">&#8645; Downloading</span>`;
          } else if (item.library_status === "wanted") {
            ownedBadgeHtml += `<span class="badge badge-wanted">Wanted</span>`;
          }
          if (item.in_loose_tracks && firstMatch) {
            const extraCnt = (item.loose_matches || []).length > 1 ? ` +${item.loose_matches.length - 1}` : "";
            ownedBadgeHtml += ` <span class="badge badge-imported" title="${esc(item.loose_matches.map((m) => `${m.artist} — ${m.title} [${m.format}]`).join("\n"))}">&#10003; In Loose (${esc(firstMatch.format || "Audio")}${extraCnt})</span>`;
          }

          let tracksHtml = "";
          if (isExpanded) {
            if (isLoadingTr) {
              tracksHtml = `<div class="discog-tracklist"><div class="muted" style="font-size:0.8rem;">Loading tracklist from Discogs / MusicBrainz...</div></div>`;
            } else if (trData && trData.tracks && trData.tracks.length) {
              tracksHtml = `
                <div class="discog-tracklist">
                  ${
                    trData.label || trData.catalog_number
                      ? `<div class="muted" style="font-size:0.73rem;margin-bottom:6px;">${esc([trData.label, trData.catalog_number].filter(Boolean).join(" • "))}</div>`
                      : ""
                  }
                  ${trData.tracks
                    .map((tr) => {
                      const lm = (tr.loose_matches || [])[0];
                      const trArtist = tr.artist || artist.name;
                      const trLabel = `${trArtist} — ${tr.title}`;
                      return `
                        <div class="discog-track-row">
                          <div style="min-width:0;flex:1;">
                            <span class="muted" style="font-family:monospace;margin-right:6px;">${esc(tr.number || "")}</span>
                            <span style="font-weight:500;">${esc(tr.artist && tr.artist.toLowerCase() !== (artist.name || "").toLowerCase() ? `${tr.artist} — ${tr.title}` : tr.title)}</span>
                            ${tr.duration_ms ? `<span class="muted" style="font-family:monospace;margin-left:6px;font-size:0.75rem;">${formatDurationMs(tr.duration_ms)}</span>` : ""}
                            ${
                              tr.in_loose_tracks && lm
                                ? ` <span class="badge badge-imported" style="margin-left:4px;">&#10003; ${esc(lm.format || "In Loose")}</span>`
                                : ""
                            }
                          </div>
                          <div style="display:flex;gap:5px;flex-shrink:0;">
                            ${
                              tr.in_loose_tracks && lm
                                ? `<button class="btn btn-sm" onclick="playDiscogOwnedTrack(${jsStr(lm.file_path)}, ${jsStr(trLabel)}, ${jsStr(lm.format || "")}, ${lm.bpm || "null"})" title="Play local copy">&#9654;</button>`
                                : ""
                            }
                            <button class="btn btn-sm btn-primary" onclick="openDiscogTrackSearch(${jsStr(trArtist)}, ${jsStr(tr.title)})" title="Search indexers &amp; download directly to Loose Tracks">&#128269; Track</button>
                          </div>
                        </div>`;
                    })
                    .join("")}
                </div>`;
            } else {
              tracksHtml = `<div class="discog-tracklist"><div class="muted" style="font-size:0.78rem;">No tracklist available on Discogs/MusicBrainz for this entry. Use <strong>Search</strong> directly!</div></div>`;
            }
          }

          return `
            <div class="discog-item ${isOwned ? "is-owned" : ""}">
              <div class="discog-item-main">
                ${coverHtml}
                <div class="discog-item-info">
                  <div class="discog-item-title">
                    <span>${esc(item.title)}</span>
                    <span class="badge ${typeBadgeClass}">${esc(item.release_type || item.category)}</span>
                    ${item.year ? `<span class="chip">${item.year}</span>` : ""}
                    ${ownedBadgeHtml}
                  </div>
                  <div class="discog-item-sub">
                    ${item.category === "remix" && item.artist ? `<span>Original artist: <strong>${esc(item.artist)}</strong></span><span>&bull;</span>` : ""}
                    ${item.label ? `<span>${esc(item.label)}</span>` : ""}
                    ${item.format ? `<span>&bull; ${esc(item.format)}</span>` : ""}
                    <span class="muted">(${(item.sources || []).map((s) => (s === "musicbrainz" ? "MB" : "Discogs")).join(" + ")})</span>
                  </div>
                </div>
                <div class="discog-item-actions">
                  ${
                    firstMatch
                      ? `<button class="btn btn-sm" onclick="playDiscogOwnedTrack(${jsStr(firstMatch.file_path)}, ${jsStr(`${firstMatch.artist} — ${firstMatch.title}`)}, ${jsStr(firstMatch.format || "")}, ${firstMatch.bpm || "null"})" title="Play local copy from Loose Tracks">&#9654;</button>`
                      : ""
                  }
                  <button class="btn btn-sm" onclick="toggleDiscogReleaseTracks(${idx})" title="Expand tracklist &amp; mixes">
                    ${isExpanded ? "&#9652; Tracks" : "&#9662; Tracks"}
                  </button>
                  ${
                    isAlbumLike
                      ? `
                        <button class="btn btn-sm btn-primary" onclick="addDiscogAlbumToLibrary(${idx}, true)" title="Search indexers &amp; download full album into Artist Albums">&#128269; Album</button>
                        ${
                          !item.library_release_id
                            ? `<button class="btn btn-sm" onclick="addDiscogAlbumToLibrary(${idx}, false)" title="Add album to Artist Albums as Wanted">&#10133; Add</button>`
                            : ""
                        }
                      `
                      : `<button class="btn btn-sm btn-primary" onclick="openDiscogTrackSearch(${jsStr(searchArtist)}, ${jsStr(searchTitle)})" title="Search Soulseek / Prowlarr / Usenet &amp; download to Loose Tracks">&#128269; Search</button>`
                  }
                </div>
              </div>
              ${tracksHtml}
            </div>`;
        })
        .join("")}
    </div>
    ${
      items.length > MAX_SHOW
        ? `<div class="muted" style="text-align:center;margin-top:10px;font-size:0.78rem;">Showing first ${MAX_SHOW} of ${items.length} releases — use the filter box above to narrow down.</div>`
        : ""
    }
  `;
}

function playDiscogOwnedTrack(filePath, label, format, bpm) {
  playAudioPreview(filePath, label, format || "", bpm || null);
}

async function toggleDiscogReleaseTracks(idx) {
  const data = _discogState.data;
  if (!data || !data.items || !data.items[idx]) return;
  const item = data.items[idx];
  const key = _discogItemKey(item, idx);

  if (_discogState.expanded[key]) {
    _discogState.expanded[key] = false;
    _paintDiscogItemsList();
    return;
  }

  _discogState.expanded[key] = true;
  if (_discogState.trackCache[key]) {
    _paintDiscogItemsList();
    return;
  }

  _discogState.loadingTracks[key] = true;
  _paintDiscogItemsList();

  const qs = new URLSearchParams({
    artist: item.artist || data.artist?.name || "",
    title: item.title || "",
  });
  if (item.discogs_master_id) qs.set("discogs_master_id", String(item.discogs_master_id));
  if (item.discogs_release_id) qs.set("discogs_release_id", String(item.discogs_release_id));
  if (item.musicbrainz_release_group_id) qs.set("musicbrainz_release_group_id", String(item.musicbrainz_release_group_id));

  try {
    const res = await api(`/api/artists/discography/tracks?${qs.toString()}`);
    _discogState.trackCache[key] = res;
  } catch (err) {
    toast(`Could not load tracklist: ${err.message}`, "error");
    _discogState.trackCache[key] = { tracks: [] };
  } finally {
    _discogState.loadingTracks[key] = false;
    if (!_discogState.searchCtx) _paintDiscogItemsList();
  }
}

async function openDiscogTrackSearch(artist, title, customQuery = "") {
  const cleanArtist = (artist || "").trim();
  const cleanTitle = (title || "").trim();
  const effectiveQuery = (customQuery || `${cleanArtist} ${cleanTitle}`).trim();

  _discogState.searchCtx = {
    mode: "loose",
    artist: cleanArtist,
    title: cleanTitle,
    query: effectiveQuery,
    releaseId: null,
  };
  _discogState.searchCandidates = [];

  document.getElementById("modal-title").textContent = `🔍 Search Loose Track — ${cleanArtist ? `${cleanArtist} — ` : ""}${cleanTitle}`;
  document.getElementById("modal-subtitle").textContent = "Searching Soulseek (slskd), Prowlarr, Torznab & Newznab — grabs auto-import into Loose Tracks...";
  document.getElementById("modal-body").innerHTML = `
    <div class="discog-search-bar">
      <button class="btn btn-sm" onclick="_renderArtistDiscographyModal()">&larr; Back to Discography</button>
      <input type="text" id="discog-custom-q" value="${esc(effectiveQuery)}" placeholder="Refine search query..." onkeydown="if(event.key==='Enter'){openDiscogTrackSearch(${jsStr(cleanArtist)}, ${jsStr(cleanTitle)}, this.value);}" />
      <button class="btn btn-sm btn-primary" onclick="openDiscogTrackSearch(${jsStr(cleanArtist)}, ${jsStr(cleanTitle)}, document.getElementById('discog-custom-q').value)">&#128269; Re-Search</button>
    </div>
    <div class="loading-state">Querying enabled indexers for <strong>${esc(effectiveQuery)}</strong>...</div>
  `;
  document.getElementById("modal-footer").innerHTML = `
    <button class="btn" onclick="_renderArtistDiscographyModal()">&larr; Back to Discography</button>
    <button class="btn" onclick="closeModal()">Close</button>
  `;

  try {
    const qs = new URLSearchParams({ artist: cleanArtist, title: cleanTitle, q: effectiveQuery });
    const candidates = await api(`/api/loose-tracks/search?${qs.toString()}`);
    _discogState.searchCandidates = candidates;
    document.getElementById("modal-subtitle").textContent = `Found ${candidates.length} candidate(s) — downloads will auto-import into Loose Tracks`;

    const resultsHtml = candidates.length
      ? `<div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Score</th>
                <th>Track / Release Name</th>
                <th>Indexer</th>
                <th>Quality</th>
                <th>Size</th>
                <th>Peers</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${candidates
                .map(
                  (c, i) => `
                  <tr>
                    <td>
                      <span class="badge ${c.rejected ? "badge-rejected" : "badge-imported"}" title="${esc([...(c.score_breakdown || []), ...(c.rejection_reasons || [])].join("\n"))}">
                        ${c.score}${c.rejected ? " ✕" : ""}
                      </span>
                    </td>
                    <td>
                      <div style="font-weight:600;word-break:break-word;">${esc(c.title)}</div>
                      ${
                        c.rejection_reasons && c.rejection_reasons.length
                          ? `<div style="color:var(--danger);font-size:0.75rem;">${esc(c.rejection_reasons.join(" • "))}</div>`
                          : `<div class="muted" style="font-size:0.74rem;">${esc((c.score_breakdown || []).slice(0, 3).join(" • "))}</div>`
                      }
                    </td>
                    <td>
                      <div>${esc(c.indexer_name)}</div>
                      <div class="muted">${esc(c.protocol)}</div>
                    </td>
                    <td><span class="chip">${esc(c.quality)}</span></td>
                    <td>${formatBytes(c.size_bytes)}</td>
                    <td>${c.seeders !== null && c.seeders !== undefined ? c.seeders : "—"}</td>
                    <td>
                      <button class="btn btn-sm ${c.rejected ? "" : "btn-primary"}" id="discog-grab-btn-${i}" onclick="grabDiscogLooseCandidate(${i})">Grab &#8594; Loose</button>
                    </td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>`
      : `<div class="empty-state">
          No results found for <strong>${esc(effectiveQuery)}</strong>. Try simplifying the query above (e.g. removing mix/EP suffix) or check <strong>Settings → Indexers</strong>.
        </div>`;

    document.getElementById("modal-body").innerHTML = `
      <div class="discog-search-bar">
        <button class="btn btn-sm" onclick="_renderArtistDiscographyModal()">&larr; Back to Discography</button>
        <input type="text" id="discog-custom-q" value="${esc(effectiveQuery)}" placeholder="Refine search query..." onkeydown="if(event.key==='Enter'){openDiscogTrackSearch(${jsStr(cleanArtist)}, ${jsStr(cleanTitle)}, this.value);}" />
        <button class="btn btn-sm btn-primary" onclick="openDiscogTrackSearch(${jsStr(cleanArtist)}, ${jsStr(cleanTitle)}, document.getElementById('discog-custom-q').value)">&#128269; Re-Search</button>
      </div>
      ${resultsHtml}
    `;
  } catch (err) {
    document.getElementById("modal-body").innerHTML = `
      <div class="discog-search-bar">
        <button class="btn btn-sm" onclick="_renderArtistDiscographyModal()">&larr; Back to Discography</button>
      </div>
      <div class="empty-state">Search error: ${esc(err.message)}</div>`;
  }
}

async function grabDiscogLooseCandidate(idx) {
  const ctx = _discogState.searchCtx;
  const candidate = _discogState.searchCandidates[idx];
  if (!ctx || !candidate) return;
  const btn = document.getElementById(`discog-grab-btn-${idx}`);
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Sending...";
  }
  try {
    const res = await api("/api/loose-tracks/grab", {
      method: "POST",
      body: JSON.stringify({ artist: ctx.artist, title: ctx.title, candidate }),
    });
    if (btn) {
      btn.textContent = "✓ Queued";
      btn.classList.remove("btn-primary");
      btn.classList.add("btn-success");
    }
    toast(`Sent "${res.title}" to download client → will auto-import into Loose Tracks!`, "success");
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Grab → Loose";
    }
  }
}

async function addDiscogAlbumToLibrary(idx, openSearchAfter = false) {
  const data = _discogState.data;
  if (!data || !data.items || !data.items[idx]) return;
  const item = data.items[idx];
  const artist = data.artist || {};

  try {
    const res = await api("/api/artists/discography/add-album", {
      method: "POST",
      body: JSON.stringify({
        artist: artist.name || item.artist || "",
        title: item.title,
        year: item.year || null,
        label: item.label || "",
        cover_url: item.cover_url || "",
        release_type: item.release_type || "Album",
        discogs_artist_id: artist.discogs_artist_id || null,
        musicbrainz_artist_id: artist.musicbrainz_artist_id || null,
        discogs_master_id: item.discogs_master_id || null,
        discogs_release_id: item.discogs_release_id || null,
        musicbrainz_release_group_id: item.musicbrainz_release_group_id || null,
      }),
    });

    // Update local discography state so badge immediately reflects Wanted/Library status
    item.library_release_id = res.release_id;
    item.library_status = res.status;
    artist.in_library = true;
    artist.library_series_id = res.series_id;
    if (res.created_release) {
      artist.library_total_albums = (artist.library_total_albums || 0) + 1;
    }

    if (openSearchAfter) {
      await openDiscogAlbumSearch(res.release_id, `${res.artist} — ${res.title}`);
    } else {
      toast(
        res.created_release
          ? `Added "${res.title}" to Artist Albums (${res.artist}) as Wanted!`
          : `"${res.title}" is already in Artist Albums (${res.status}).`,
        "success"
      );
      _renderArtistDiscographyModal();
      refreshSystemStatus();
    }
  } catch (err) {
    toast(`Could not add album: ${err.message}`, "error");
  }
}

async function openDiscogAlbumSearch(releaseId, displayTitle) {
  _discogState.searchCtx = { mode: "album", releaseId, title: displayTitle };
  _discogState.searchCandidates = [];

  document.getElementById("modal-title").textContent = `🔍 Search Full Album — ${displayTitle}`;
  document.getElementById("modal-subtitle").textContent = "Querying Torznab, Newznab, Prowlarr & Soulseek (slskd) for full album...";
  document.getElementById("modal-body").innerHTML = `
    <div class="discog-search-bar">
      <button class="btn btn-sm" onclick="_renderArtistDiscographyModal()">&larr; Back to Discography</button>
    </div>
    <div class="loading-state">Searching indexers for full album <strong>${esc(displayTitle)}</strong>...</div>
  `;
  document.getElementById("modal-footer").innerHTML = `
    <button class="btn" onclick="_renderArtistDiscographyModal()">&larr; Back to Discography</button>
    <button class="btn" onclick="closeModal()">Close</button>
  `;

  try {
    const candidates = await api(`/api/releases/${releaseId}/search`);
    _discogState.searchCandidates = candidates;
    document.getElementById("modal-subtitle").textContent = `Found ${candidates.length} full album candidate(s) — downloads auto-import into Artist Albums`;

    const resultsHtml = candidates.length
      ? `<div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Score</th>
                <th>Release Name</th>
                <th>Indexer</th>
                <th>Quality</th>
                <th>Size</th>
                <th>Peers</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${candidates
                .map(
                  (c, i) => `
                  <tr>
                    <td>
                      <span class="badge ${c.rejected ? "badge-rejected" : "badge-imported"}" title="${esc([...(c.score_breakdown || []), ...(c.rejection_reasons || [])].join("\n"))}">
                        ${c.score}${c.rejected ? " ✕" : ""}
                      </span>
                    </td>
                    <td>
                      <div style="font-weight:600;word-break:break-word;">${esc(c.title)}</div>
                      ${
                        c.rejection_reasons && c.rejection_reasons.length
                          ? `<div style="color:var(--danger);font-size:0.75rem;">${esc(c.rejection_reasons.join(" • "))}</div>`
                          : `<div class="muted" style="font-size:0.74rem;">${esc((c.score_breakdown || []).slice(0, 3).join(" • "))}</div>`
                      }
                    </td>
                    <td>
                      <div>${esc(c.indexer_name)}</div>
                      <div class="muted">${esc(c.protocol)}</div>
                    </td>
                    <td><span class="chip">${esc(c.quality)}</span></td>
                    <td>${formatBytes(c.size_bytes)}</td>
                    <td>${c.seeders !== null && c.seeders !== undefined ? c.seeders : "—"}</td>
                    <td>
                      <button class="btn btn-sm ${c.rejected ? "" : "btn-primary"}" id="discog-album-grab-${i}" onclick="grabDiscogAlbumCandidate(${releaseId}, ${i})">Grab Album</button>
                    </td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>`
      : `<div class="empty-state">No album results returned. Check <strong>Settings → Indexers</strong>.</div>`;

    document.getElementById("modal-body").innerHTML = `
      <div class="discog-search-bar">
        <button class="btn btn-sm" onclick="_renderArtistDiscographyModal()">&larr; Back to Discography</button>
      </div>
      ${resultsHtml}
    `;
  } catch (err) {
    document.getElementById("modal-body").innerHTML = `
      <div class="discog-search-bar">
        <button class="btn btn-sm" onclick="_renderArtistDiscographyModal()">&larr; Back to Discography</button>
      </div>
      <div class="empty-state">Album search error: ${esc(err.message)}</div>`;
  }
}

async function grabDiscogAlbumCandidate(releaseId, idx) {
  const candidate = _discogState.searchCandidates[idx];
  if (!candidate) return;
  const btn = document.getElementById(`discog-album-grab-${idx}`);
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Sending...";
  }
  try {
    const res = await api("/api/releases/grab", {
      method: "POST",
      body: JSON.stringify({ release_id: releaseId, candidate }),
    });
    if (btn) {
      btn.textContent = "✓ Queued";
      btn.classList.remove("btn-primary");
      btn.classList.add("btn-success");
    }
    // Update cached item status to downloading
    for (const item of _discogState.data?.items || []) {
      if (item.library_release_id === releaseId) item.library_status = "downloading";
    }
    toast(`Sent album "${res.title}" to download client!`, "success");
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Grab Album";
    }
  }
}

/* --- 6. Activity & Queue --- */

async function renderActivity() {
  setHeader(
    "Activity & Queue",
    "Live downloads across qBittorrent, Transmission, SABnzbd, NZBGet, and slskd.",
    `<button class="btn btn-primary" onclick="pollQueueNow()">&#8635; Poll Download Clients</button>`
  );
  const container = document.getElementById("view-container");
  container.innerHTML = `<div class="loading-state">Loading queue &amp; history...</div>`;

  try {
    const [queue, history] = await Promise.all([api("/api/queue"), api("/api/history?limit=40")]);
    container.innerHTML = `
      <div class="panel">
        <div class="panel-header"><h2>Active Download Queue (${queue.length})</h2></div>
        ${
          queue.length
            ? `<div class="table-wrap"><table>
                <thead><tr><th>Series / Release</th><th>Client &amp; Protocol</th><th>Quality</th><th>Progress</th><th>Status</th><th>Action</th></tr></thead>
                <tbody>
                  ${queue
                    .map(
                      (q) => `
                      <tr>
                        <td>
                          <div style="font-weight:600;">${esc(q.series_title)} — ${esc(q.release_title)}</div>
                          <div class="muted">${esc(q.title)}</div>
                          ${q.error_message ? `<div style="color:var(--danger);font-size:0.76rem;">${esc(q.error_message)}</div>` : ""}
                        </td>
                        <td>${esc(q.client_name || q.protocol)} <span class="chip">${esc(q.protocol)}</span></td>
                        <td><span class="chip">${esc(q.quality || "—")}</span></td>
                        <td style="min-width:130px;">
                          <div class="progress-track"><div class="progress-fill" style="width:${q.progress}%"></div></div>
                          <div class="muted" style="font-size:0.74rem;margin-top:3px;">${q.progress}%</div>
                        </td>
                        <td><span class="badge badge-${esc(q.status)}">${esc(q.status)}</span></td>
                        <td><button class="btn btn-sm btn-danger" onclick="removeQueueItem(${q.id})">Remove</button></td>
                      </tr>`
                    )
                    .join("")}
                </tbody>
              </table></div>`
            : `<div class="muted">No active downloads in queue.</div>`
        }
      </div>

      <div class="panel">
        <div class="panel-header"><h2>Recent History</h2></div>
        ${
          history.length
            ? `<div class="table-wrap"><table>
                <thead><tr><th>Event</th><th>Title</th><th>Details</th><th>Time</th></tr></thead>
                <tbody>
                  ${history
                    .map(
                      (h) => `
                      <tr>
                        <td><span class="badge badge-${h.event_type === "failed" ? "failed" : h.event_type === "imported" ? "imported" : h.event_type === "curated" ? "curated" : "downloading"}">${esc(h.event_type)}</span></td>
                        <td>${esc(h.title)}</td>
                        <td class="muted">${esc(h.details)}</td>
                        <td class="muted">${new Date(h.created_at).toLocaleString()}</td>
                      </tr>`
                    )
                    .join("")}
                </tbody>
              </table></div>`
            : `<div class="muted">No history events yet.</div>`
        }
      </div>
    `;
  } catch (err) {
    container.innerHTML = `<div class="empty-state">Error: ${esc(err.message)}</div>`;
  }
}

async function pollQueueNow() {
  toast("Polling download clients...");
  try {
    await api("/api/queue/poll", { method: "POST" });
    toast("Queue updated!", "success");
    renderActivity();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function removeQueueItem(id) {
  try {
    await api(`/api/queue/${id}`, { method: "DELETE" });
    toast("Removed from queue", "success");
    renderActivity();
  } catch (err) {
    toast(err.message, "error");
  }
}

/* --- 7. Manual Import --- */

async function renderManualImport() {
  setHeader(
    "Manual Import",
    "Scan your downloads or existing music folders, match them to your library, and import with per-disc DJ tagging."
  );
  const settings = await api("/api/settings");
  const container = document.getElementById("view-container");
  container.innerHTML = `
    <div class="panel">
      <div class="toolbar" style="margin-bottom:0;">
        <div class="input-with-btn" style="max-width:540px;flex:1;">
          <input type="text" id="import-scan-path" value="${esc(settings.downloads_folder || "/data/downloads/complete")}" />
          <button type="button" class="btn" onclick="openFolderBrowser('import-scan-path')">&#128193; Browse...</button>
        </div>
        <button class="btn btn-primary" id="import-scan-btn">Scan Folder</button>
      </div>
    </div>
    <div id="import-results"></div>
  `;

  document.getElementById("import-scan-btn").addEventListener("click", async () => {
    const folder = document.getElementById("import-scan-path").value.trim();
    const out = document.getElementById("import-results");
    out.innerHTML = `<div class="loading-state">Scanning audio folders &amp; matching against your library...</div>`;
    try {
      const items = await api(`/api/import/scan?folder=${encodeURIComponent(folder)}`);
      if (!items.length) {
        out.innerHTML = `<div class="empty-state">No audio folders found in <code>${esc(folder)}</code>.</div>`;
        return;
      }
      out.innerHTML = `
        <div class="panel">
          <div class="table-wrap">
            <table>
              <thead><tr><th>Folder</th><th>Files / Quality</th><th>Matched Entry &amp; Release</th><th>Score</th><th>Action</th></tr></thead>
              <tbody>
                ${items
                  .map(
                    (it) => `
                    <tr>
                      <td>
                        <div style="font-weight:600;">${esc(it.folder_name)}</div>
                        <div class="muted" style="font-size:0.74rem;">${esc(it.folder_path)}</div>
                      </td>
                      <td>${it.audio_file_count} files • <span class="chip">${esc(it.detected_quality)}</span> (${formatBytes(it.total_size_bytes)})</td>
                      <td>${it.matched_release_id ? `<strong>${esc(it.matched_series_title)}</strong> — ${esc(it.matched_release_title)}` : `<span class="muted">No automatic match</span>`}</td>
                      <td><span class="badge ${it.match_score >= 50 ? "badge-imported" : "badge-wanted"}">${it.match_score}</span></td>
                      <td>
                        ${
                          it.matched_release_id
                            ? `<button class="btn btn-sm btn-primary" onclick="runManualImport(${jsStr(it.folder_path)}, ${it.matched_release_id})">Import</button>`
                            : `<span class="muted">Add series/artist first</span>`
                        }
                      </td>
                    </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;
    } catch (err) {
      out.innerHTML = `<div class="empty-state">Scan error: ${esc(err.message)}</div>`;
    }
  });
}

async function runManualImport(folderPath, releaseId) {
  toast("Importing & tagging audio files...");
  try {
    const res = await api("/api/import/execute", {
      method: "POST",
      body: JSON.stringify({ folder_path: folderPath, release_id: releaseId }),
    });
    toast(`Imported ${res.imported_files} file(s) [${res.quality}] → ${res.destination}`, "success");
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
  }
}

/* --- 8. Settings (Edit + Test-Before-Save + 5-Folder Config + Profiles Editor) --- */

async function renderSettings() {
  setHeader("Settings", "Configure Prowlarr/indexers, download clients, quality profiles, 5-folder layout, and per-disc DJ tagging.");
  const container = document.getElementById("view-container");
  container.innerHTML = `
    <div class="tabs">
      <button class="tab-btn ${state.settingsTab === "indexers" ? "active" : ""}" onclick="switchSettingsTab('indexers')">Indexers &amp; Prowlarr</button>
      <button class="tab-btn ${state.settingsTab === "clients" ? "active" : ""}" onclick="switchSettingsTab('clients')">Download Clients</button>
      <button class="tab-btn ${state.settingsTab === "profiles" ? "active" : ""}" onclick="switchSettingsTab('profiles')">Quality Profiles</button>
      <button class="tab-btn ${state.settingsTab === "media" ? "active" : ""}" onclick="switchSettingsTab('media')">Metadata, Folders &amp; Tagging</button>
      <button class="tab-btn ${state.settingsTab === "plex" ? "active" : ""}" onclick="switchSettingsTab('plex')">Plex Connect</button>
      <button class="tab-btn ${state.settingsTab === "themes" ? "active" : ""}" onclick="switchSettingsTab('themes')">Themes</button>
      <button class="tab-btn ${state.settingsTab === "logs" ? "active" : ""}" onclick="switchSettingsTab('logs')">&#128203; Logs</button>
    </div>
    <div id="settings-body"><div class="loading-state">Loading settings...</div></div>
  `;

  if (state.settingsTab !== "logs" && _logsPollTimer) {
    clearInterval(_logsPollTimer);
    _logsPollTimer = null;
  }
  if (state.settingsTab === "indexers") return renderIndexersTab();
  if (state.settingsTab === "clients") return renderClientsTab();
  if (state.settingsTab === "profiles") return renderProfilesTab();
  if (state.settingsTab === "plex") return renderPlexTab();
  if (state.settingsTab === "themes") return renderThemesTab();
  if (state.settingsTab === "logs") return renderLogsTab();
  return renderMediaSettingsTab();
}

function switchSettingsTab(tab) {
  state.settingsTab = tab;
  _syncRouteHash();
  renderSettings();
}

/* Indexers Tab */

async function renderIndexersTab() {
  const [indexers, settings] = await Promise.all([api("/api/indexers"), api("/api/settings")]);
  state.indexers = indexers;
  document.getElementById("settings-body").innerHTML = `
    <div class="panel">
      <div class="panel-header"><h2>Prowlarr One-Click Sync</h2></div>
      <div class="form-grid">
        <div class="form-field">
          <label>Prowlarr URL</label>
          <input type="url" id="prowlarr-url" autocomplete="off" value="${esc(settings.prowlarr_url || "")}" placeholder="http://prowlarr:9696" />
        </div>
        <div class="form-field">
          <label>Prowlarr API Key</label>
          <input type="password" id="prowlarr-key" autocomplete="new-password" value="${esc(settings.prowlarr_api_key || "")}" placeholder="Your Prowlarr API Key" />
        </div>
      </div>
      <div class="form-actions">
        <button class="btn btn-primary" onclick="syncProwlarr()">Sync Audio Indexers from Prowlarr</button>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header"><h2>Add Indexer (Torznab / Newznab / slskd)</h2></div>
      <div class="form-grid">
        <div class="form-field"><label>Name</label><input type="text" id="idx-name" autocomplete="off" placeholder="e.g. Soulseek (slskd) or NZBgeek" /></div>
        <div class="form-field">
          <label>Protocol</label>
          <select id="idx-proto">
            <option value="torznab">Torznab (Torrent)</option>
            <option value="newznab">Newznab (Usenet)</option>
            <option value="slskd">slskd (Soulseek)</option>
          </select>
        </div>
        <div class="form-field"><label>Base URL</label><input type="url" id="idx-url" autocomplete="off" placeholder="http://slskd:5030 or https://indexer/api" /></div>
        <div class="form-field"><label>API Key</label><input type="password" id="idx-key" autocomplete="new-password" placeholder="API Key" /></div>
        <div class="form-field"><label>Audio Categories</label><input type="text" id="idx-cats" value="3000,3010,3040" /></div>
      </div>
      <div class="form-actions">
        <button class="btn" onclick="testIndexerBeforeSave()">&#9889; Test Connection</button>
        <button class="btn btn-primary" onclick="addIndexer()">+ Add Indexer</button>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header"><h2>Configured Indexers (${indexers.length})</h2></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Name</th><th>Protocol</th><th>URL</th><th>Categories</th><th>Actions</th></tr></thead>
          <tbody>
            ${
              indexers.length
                ? indexers
                    .map(
                      (i) => `
                      <tr>
                        <td><strong>${esc(i.name)}</strong></td>
                        <td><span class="chip">${esc(i.protocol)}</span></td>
                        <td class="muted">${esc(i.base_url)}</td>
                        <td class="muted">${esc(i.categories)}</td>
                        <td>
                          <button class="btn btn-sm" onclick="testIndexer(${i.id})">Test</button>
                          <button class="btn btn-sm" onclick="openEditIndexerModal(${i.id})">Edit</button>
                          <button class="btn btn-sm btn-danger" onclick="deleteIndexer(${i.id})">Delete</button>
                        </td>
                      </tr>`
                    )
                    .join("")
                : `<tr><td colspan="5" class="muted">No indexers configured yet.</td></tr>`
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function _readIndexerForm(prefix) {
  return {
    name: document.getElementById(`${prefix}-name`).value.trim() || "Indexer",
    protocol: document.getElementById(`${prefix}-proto`).value,
    base_url: document.getElementById(`${prefix}-url`).value.trim(),
    api_key: document.getElementById(`${prefix}-key`).value.trim(),
    categories: document.getElementById(`${prefix}-cats`).value.trim(),
  };
}

async function testIndexerBeforeSave() {
  const payload = _readIndexerForm("idx");
  if (!payload.base_url) return toast("Enter a Base URL first", "error");
  toast("Testing indexer connection...");
  const res = await api("/api/indexers/test-config", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  toast(res.message, res.ok ? "success" : "error");
}

async function syncProwlarr() {
  const prowlarr_url = document.getElementById("prowlarr-url").value.trim();
  const prowlarr_api_key = document.getElementById("prowlarr-key").value.trim();
  toast("Syncing indexers from Prowlarr...");
  try {
    const res = await api("/api/indexers/prowlarr-sync", {
      method: "POST",
      body: JSON.stringify({ prowlarr_url, prowlarr_api_key }),
    });
    toast(`Prowlarr synced: ${res.created} added, ${res.updated} updated, ${res.skipped} skipped.`, "success");
    renderIndexersTab();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function addIndexer() {
  try {
    await api("/api/indexers", {
      method: "POST",
      body: JSON.stringify(_readIndexerForm("idx")),
    });
    toast("Indexer added!", "success");
    renderIndexersTab();
  } catch (err) {
    toast(err.message, "error");
  }
}

function openEditIndexerModal(id) {
  const idx = state.indexers.find((i) => i.id === id);
  if (!idx) return;
  openModal(
    `Edit Indexer — ${idx.name}`,
    "Update indexer URL, API key, or categories.",
    `
      <div class="form-grid">
        <div class="form-field"><label>Name</label><input type="text" id="eidx-name" autocomplete="off" value="${esc(idx.name)}" /></div>
        <div class="form-field">
          <label>Protocol</label>
          <select id="eidx-proto">
            <option value="torznab" ${idx.protocol === "torznab" ? "selected" : ""}>Torznab (Torrent)</option>
            <option value="newznab" ${idx.protocol === "newznab" ? "selected" : ""}>Newznab (Usenet)</option>
            <option value="slskd" ${idx.protocol === "slskd" ? "selected" : ""}>slskd (Soulseek)</option>
          </select>
        </div>
        <div class="form-field"><label>Base URL</label><input type="url" id="eidx-url" autocomplete="off" value="${esc(idx.base_url)}" /></div>
        <div class="form-field"><label>API Key (leave blank to keep current)</label><input type="password" id="eidx-key" autocomplete="new-password" placeholder="••••••••" /></div>
        <div class="form-field"><label>Categories</label><input type="text" id="eidx-cats" value="${esc(idx.categories)}" /></div>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="submitEditIndexer(${id})">Save Changes</button>
    `
  );
}

async function submitEditIndexer(id) {
  try {
    await api(`/api/indexers/${id}`, {
      method: "PUT",
      body: JSON.stringify(_readIndexerForm("eidx")),
    });
    toast("Indexer updated!", "success");
    closeModal();
    renderIndexersTab();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function testIndexer(id) {
  toast("Testing indexer connection...");
  const res = await api(`/api/indexers/${id}/test`, { method: "POST" });
  toast(res.message, res.ok ? "success" : "error");
}

async function deleteIndexer(id) {
  await api(`/api/indexers/${id}`, { method: "DELETE" });
  toast("Indexer deleted", "success");
  renderIndexersTab();
}

/* Download Clients Tab */

const PROTO_MAP = {
  qbittorrent: "torrent",
  transmission: "torrent",
  sabnzbd: "usenet",
  nzbget: "usenet",
  slskd: "soulseek",
};

async function renderClientsTab() {
  const clients = await api("/api/download-clients");
  state.clients = clients;
  document.getElementById("settings-body").innerHTML = `
    <div class="panel">
      <div class="panel-header"><h2>Add Download Client</h2></div>
      <div class="form-grid">
        <div class="form-field"><label>Name</label><input type="text" id="dc-name" autocomplete="off" placeholder="e.g. SABnzbd / qBittorrent / slskd" /></div>
        <div class="form-field">
          <label>Client Type</label>
          <select id="dc-type">
            <option value="qbittorrent">qBittorrent (Torrent)</option>
            <option value="transmission">Transmission (Torrent)</option>
            <option value="sabnzbd">SABnzbd (Usenet)</option>
            <option value="nzbget">NZBGet (Usenet)</option>
            <option value="slskd">slskd (Soulseek)</option>
          </select>
        </div>
        <div class="form-field"><label>Base URL</label><input type="url" id="dc-url" autocomplete="off" placeholder="http://qbittorrent:8080 or http://sabnzbd:8080" /></div>
        <div class="form-field"><label>Username (optional for qBit/Trans/NZBGet)</label><input type="text" id="dc-user" autocomplete="off" /></div>
        <div class="form-field"><label>Password</label><input type="password" id="dc-pass" autocomplete="new-password" /></div>
        <div class="form-field"><label>API Key (SABnzbd / slskd / qBit v5.2+)</label><input type="password" id="dc-key" autocomplete="new-password" placeholder="e.g. qbt_... or SABnzbd key" /></div>
        <div class="form-field"><label>Category</label><input type="text" id="dc-cat" value="music" /></div>
        <div class="form-field"><label>Remote Path (leave blank if same /data mount)</label><input type="text" id="dc-remote" autocomplete="off" /></div>
        <div class="form-field"><label>Local Path (leave blank if same /data mount)</label><input type="text" id="dc-local" autocomplete="off" /></div>
      </div>
      <div class="form-actions">
        <button class="btn" onclick="testDownloadClientBeforeSave()">&#9889; Test Connection</button>
        <button class="btn btn-primary" onclick="addDownloadClient()">+ Add Download Client</button>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header"><h2>Configured Download Clients (${clients.length})</h2></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Name</th><th>Client</th><th>Protocol</th><th>URL</th><th>Category</th><th>Actions</th></tr></thead>
          <tbody>
            ${
              clients.length
                ? clients
                    .map(
                      (c) => `
                      <tr>
                        <td><strong>${esc(c.name)}</strong></td>
                        <td><span class="chip">${esc(c.client_type)}</span></td>
                        <td><span class="chip">${esc(c.protocol)}</span></td>
                        <td class="muted">${esc(c.base_url)}</td>
                        <td class="muted">${esc(c.category)}</td>
                        <td>
                          <button class="btn btn-sm" onclick="testDownloadClient(${c.id})">Test</button>
                          <button class="btn btn-sm" onclick="openEditClientModal(${c.id})">Edit</button>
                          <button class="btn btn-sm btn-danger" onclick="deleteDownloadClient(${c.id})">Delete</button>
                        </td>
                      </tr>`
                    )
                    .join("")
                : `<tr><td colspan="6" class="muted">No download clients configured yet.</td></tr>`
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function _readClientForm(prefix) {
  const clientType = document.getElementById(`${prefix}-type`).value;
  return {
    name: document.getElementById(`${prefix}-name`).value.trim() || clientType,
    client_type: clientType,
    protocol: PROTO_MAP[clientType],
    base_url: document.getElementById(`${prefix}-url`).value.trim(),
    username: document.getElementById(`${prefix}-user`).value.trim(),
    password: document.getElementById(`${prefix}-pass`).value,
    api_key: document.getElementById(`${prefix}-key`).value.trim(),
    category: document.getElementById(`${prefix}-cat`).value.trim() || "compilarr",
    remote_path: document.getElementById(`${prefix}-remote`).value.trim(),
    local_path: document.getElementById(`${prefix}-local`).value.trim(),
  };
}

async function testDownloadClientBeforeSave() {
  const payload = _readClientForm("dc");
  if (!payload.base_url) return toast("Enter a Base URL first", "error");
  toast("Testing download client connection...");
  const res = await api("/api/download-clients/test-config", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  toast(res.message, res.ok ? "success" : "error");
}

async function addDownloadClient() {
  try {
    await api("/api/download-clients", {
      method: "POST",
      body: JSON.stringify(_readClientForm("dc")),
    });
    toast("Download client added!", "success");
    renderClientsTab();
  } catch (err) {
    toast(err.message, "error");
  }
}

function openEditClientModal(id) {
  const c = state.clients.find((x) => x.id === id);
  if (!c) return;
  openModal(
    `Edit Download Client — ${c.name}`,
    "Update connection details. Leave Password/API Key blank to keep existing values.",
    `
      <div class="form-grid">
        <div class="form-field"><label>Name</label><input type="text" id="edc-name" autocomplete="off" value="${esc(c.name)}" /></div>
        <div class="form-field">
          <label>Client Type</label>
          <select id="edc-type">
            <option value="qbittorrent" ${c.client_type === "qbittorrent" ? "selected" : ""}>qBittorrent (Torrent)</option>
            <option value="transmission" ${c.client_type === "transmission" ? "selected" : ""}>Transmission (Torrent)</option>
            <option value="sabnzbd" ${c.client_type === "sabnzbd" ? "selected" : ""}>SABnzbd (Usenet)</option>
            <option value="nzbget" ${c.client_type === "nzbget" ? "selected" : ""}>NZBGet (Usenet)</option>
            <option value="slskd" ${c.client_type === "slskd" ? "selected" : ""}>slskd (Soulseek)</option>
          </select>
        </div>
        <div class="form-field"><label>Base URL</label><input type="url" id="edc-url" autocomplete="off" value="${esc(c.base_url)}" /></div>
        <div class="form-field"><label>Username</label><input type="text" id="edc-user" autocomplete="off" value="${esc(c.username)}" /></div>
        <div class="form-field">
          <label>New Password ${c.has_password ? "(saved)" : ""}</label>
          <input type="password" id="edc-pass" autocomplete="new-password" placeholder="Leave blank to keep current" />
          ${c.has_password ? `<label style="display:flex;gap:6px;align-items:center;margin-top:4px;font-weight:400;"><input type="checkbox" id="edc-clear-pass" style="width:auto;" /> Clear saved password</label>` : ""}
        </div>
        <div class="form-field">
          <label>New API Key ${c.has_api_key ? "(saved)" : ""}</label>
          <input type="password" id="edc-key" autocomplete="new-password" placeholder="Leave blank to keep current" />
          ${c.has_api_key ? `<label style="display:flex;gap:6px;align-items:center;margin-top:4px;font-weight:400;"><input type="checkbox" id="edc-clear-key" style="width:auto;" /> Clear saved API key</label>` : ""}
        </div>
        <div class="form-field"><label>Category</label><input type="text" id="edc-cat" value="${esc(c.category)}" /></div>
        <div class="form-field"><label>Remote Path</label><input type="text" id="edc-remote" autocomplete="off" value="${esc(c.remote_path)}" /></div>
        <div class="form-field"><label>Local Path</label><input type="text" id="edc-local" autocomplete="off" value="${esc(c.local_path)}" /></div>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="submitEditClient(${id})">Save Changes</button>
    `
  );
}

async function submitEditClient(id) {
  const payload = _readClientForm("edc");
  payload.clear_password = document.getElementById("edc-clear-pass")?.checked || false;
  payload.clear_api_key = document.getElementById("edc-clear-key")?.checked || false;
  try {
    await api(`/api/download-clients/${id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    toast("Download client updated!", "success");
    closeModal();
    renderClientsTab();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function testDownloadClient(id) {
  toast("Testing download client...");
  const res = await api(`/api/download-clients/${id}/test`, { method: "POST" });
  toast(res.message, res.ok ? "success" : "error");
}

async function deleteDownloadClient(id) {
  await api(`/api/download-clients/${id}`, { method: "DELETE" });
  toast("Download client deleted", "success");
  renderClientsTab();
}

/* Quality Profiles Tab (Create + Edit + Delete) */

async function renderProfilesTab() {
  const profiles = await api("/api/quality-profiles");
  state.profiles = profiles;
  document.getElementById("settings-body").innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <h2>Quality Profiles (${profiles.length})</h2>
        <button class="btn btn-primary btn-sm" onclick="openProfileModal(null)">+ Add Quality Profile</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Name</th><th>Cutoff</th><th>Allowed Qualities</th><th>Preferred</th><th>Rejected</th><th>Min Score</th><th>Actions</th></tr></thead>
          <tbody>
            ${profiles
              .map(
                (p) => `
                <tr>
                  <td><strong>${esc(p.name)}</strong></td>
                  <td><span class="chip">${esc(p.cutoff)}</span></td>
                  <td class="muted">${esc(p.allowed_qualities.join(", "))}</td>
                  <td class="muted">${esc(p.preferred_words.join(", ") || "—")}</td>
                  <td class="muted">${esc(p.rejected_words.join(", ") || "—")}</td>
                  <td>${p.min_score}</td>
                  <td>
                    <button class="btn btn-sm" onclick="openProfileModal(${p.id})">Edit</button>
                    <button class="btn btn-sm btn-danger" onclick="deleteProfile(${p.id})">Delete</button>
                  </td>
                </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function openProfileModal(profileId) {
  const p = profileId ? state.profiles.find((x) => x.id === profileId) : null;
  const allowedSet = new Set(p ? p.allowed_qualities : ["FLAC 24bit", "FLAC", "MP3 320"]);
  openModal(
    p ? `Edit Profile — ${p.name}` : "Add Quality Profile",
    "Configure allowed audio formats, preferred bonus keywords, and rejected keywords.",
    `
      <div class="form-grid">
        <div class="form-field"><label>Profile Name *</label><input type="text" id="qp-name" value="${esc(p?.name || "")}" placeholder="e.g. Trance FLAC Only" /></div>
        <div class="form-field">
          <label>Cutoff Quality</label>
          <select id="qp-cutoff">
            ${ALL_QUALITIES.map((q) => `<option value="${q}" ${(p?.cutoff || "FLAC") === q ? "selected" : ""}>${q}</option>`).join("")}
          </select>
        </div>
        <div class="form-field"><label>Minimum Score</label><input type="number" id="qp-score" value="${p?.min_score ?? 40}" /></div>
      </div>
      <div style="margin-top:14px;">
        <label style="font-size:0.78rem;font-weight:600;color:var(--text-muted);display:block;margin-bottom:8px;">Allowed Qualities</label>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          ${ALL_QUALITIES.map(
            (q) => `<label style="display:flex;align-items:center;gap:6px;font-size:0.84rem;cursor:pointer;">
              <input type="checkbox" class="qp-qual-cb" value="${q}" ${allowedSet.has(q) ? "checked" : ""} style="width:auto;" /> ${q}
            </label>`
          ).join("")}
        </div>
      </div>
      <div class="form-grid" style="margin-top:14px;">
        <div class="form-field"><label>Preferred Words (comma-separated, +4 pts each)</label><input type="text" id="qp-pref" value="${esc((p?.preferred_words || ["FLAC", "WEB", "CD"]).join(", "))}" /></div>
        <div class="form-field"><label>Rejected Words (comma-separated)</label><input type="text" id="qp-rej" value="${esc((p?.rejected_words || ["Transcode", "128kbps"]).join(", "))}" /></div>
      </div>
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="saveProfile(${profileId || "null"})">${p ? "Save Changes" : "Create Profile"}</button>
    `
  );
}

async function saveProfile(profileId) {
  const name = document.getElementById("qp-name").value.trim();
  if (!name) return toast("Profile name is required", "error");
  const allowed = [];
  document.querySelectorAll(".qp-qual-cb:checked").forEach((cb) => allowed.push(cb.value));
  const splitWords = (id) =>
    document
      .getElementById(id)
      .value.split(",")
      .map((w) => w.trim())
      .filter(Boolean);

  const payload = {
    name,
    cutoff: document.getElementById("qp-cutoff").value,
    allowed_qualities: allowed,
    preferred_words: splitWords("qp-pref"),
    rejected_words: splitWords("qp-rej"),
    min_score: parseInt(document.getElementById("qp-score").value, 10) || 40,
  };

  try {
    if (profileId) {
      await api(`/api/quality-profiles/${profileId}`, { method: "PUT", body: JSON.stringify(payload) });
      toast("Quality profile updated!", "success");
    } else {
      await api("/api/quality-profiles", { method: "POST", body: JSON.stringify(payload) });
      toast("Quality profile created!", "success");
    }
    closeModal();
    renderProfilesTab();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function deleteProfile(id) {
  if (!confirm("Delete this quality profile?")) return;
  try {
    await api(`/api/quality-profiles/${id}`, { method: "DELETE" });
    toast("Profile deleted", "success");
    renderProfilesTab();
  } catch (err) {
    toast(err.message, "error");
  }
}

/* Plex Connect Tab */

async function renderPlexTab() {
  const s = await api("/api/settings");
  document.getElementById("settings-body").innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <h2>Plex Media Server Auto-Sync</h2>
          <p class="muted">Automatically trigger a Plex music library scan whenever Deckarr imports an album, embeds cover art, updates tags, or curates Loose Tracks.</p>
        </div>
      </div>
      <div class="form-grid">
        <div class="form-field">
          <label>Plex Server URL (internal Docker URL recommended)</label>
          <input type="url" id="plex-url" autocomplete="off" value="${esc(s.plex_url || "http://plex:32400")}" placeholder="http://plex:32400" />
        </div>
        <div class="form-field">
          <label>X-Plex-Token</label>
          <input type="password" id="plex-token" autocomplete="new-password" value="${esc(s.plex_token || "")}" placeholder="Paste your X-Plex-Token" />
        </div>
        <div class="form-field">
          <label>Target Plex Music Library</label>
          <select id="plex-section">
            <option value="${esc(s.plex_library_section_id || "")}">${s.plex_library_section_id ? `Section #${esc(s.plex_library_section_id)} (click Test to refresh list)` : "— Click Test & Load Libraries —"}</option>
          </select>
        </div>
        <div class="form-field">
          <label>Automatic Sync After Changes</label>
          <select id="plex-auto">
            <option value="true" ${s.plex_auto_sync === "true" ? "selected" : ""}>Enabled (auto-refresh Plex)</option>
            <option value="false" ${s.plex_auto_sync !== "true" ? "selected" : ""}>Disabled</option>
          </select>
        </div>
      </div>
      <div class="form-actions">
        <button class="btn" onclick="testAndLoadPlexLibraries()">&#9889; Test &amp; Load Music Libraries</button>
        <button class="btn btn-primary" onclick="savePlexSettings()">Save Plex Settings</button>
        <button class="btn btn-success" onclick="triggerPlexScanNow()">&#8635; Scan Plex Library Now</button>
      </div>
      <div class="muted" style="margin-top:12px;">
        Tip: Je vindt je <code>X-Plex-Token</code> snel in Plex Web: open een nummer/album → klik op <code>⋯</code> → <strong>Get Info</strong> → <strong>View XML</strong> — de token staat achteraan de URL (<code>X-Plex-Token=...</code>).
      </div>
    </div>
  `;
}

async function testAndLoadPlexLibraries() {
  const plex_url = document.getElementById("plex-url").value.trim();
  const plex_token = document.getElementById("plex-token").value.trim();
  if (!plex_url || !plex_token) return toast("Enter Plex URL and X-Plex-Token first", "error");
  toast("Connecting to Plex Media Server...");
  try {
    const res = await api("/api/plex/test", {
      method: "POST",
      body: JSON.stringify({ plex_url, plex_token }),
    });
    if (!res.ok) return toast(res.message || "Plex connection failed", "error");
    toast(res.message, "success");
    const sel = document.getElementById("plex-section");
    const currentVal = sel.value;
    if (res.libraries && res.libraries.length) {
      sel.innerHTML = res.libraries
        .map(
          (lib) =>
            `<option value="${esc(lib.id)}" ${lib.id === currentVal ? "selected" : ""}>${esc(lib.title)} (#${esc(lib.id)} • ${esc((lib.locations || []).join(", "))})</option>`
        )
        .join("");
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

async function savePlexSettings() {
  try {
    await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        plex_url: document.getElementById("plex-url").value.trim(),
        plex_token: document.getElementById("plex-token").value.trim(),
        plex_library_section_id: document.getElementById("plex-section").value.trim(),
        plex_auto_sync: document.getElementById("plex-auto").value,
      }),
    });
    toast("Plex Connect settings saved!", "success");
  } catch (err) {
    toast(err.message, "error");
  }
}

async function triggerPlexScanNow() {
  toast("Triggering Plex library refresh...");
  const res = await api("/api/plex/refresh", { method: "POST" });
  toast(res.message, res.ok ? "success" : "error");
}

/* Metadata, 5-Folder Layout & Per-Disc Tagging Tab */

async function renderMediaSettingsTab() {
  const s = await api("/api/settings");
  const folderSpecs = [
    { id: "set-root", key: "root_folder", title: "Base Music Root Folder", desc: "Default base folder (e.g. /allmusic/Trance)", val: s.root_folder || "/allmusic" },
    { id: "set-downloads", key: "downloads_folder", title: "Downloads Folder", desc: "Completed downloads from SABnzbd / qBittorrent / slskd", val: s.downloads_folder || "/data/downloads/complete" },
    { id: "set-f-artist", key: "folder_artist_albums", title: "Artist Albums Folder", desc: "Full path OR subfolder under Base Root", val: s.folder_artist_albums || "Artist Albums" },
    { id: "set-f-mixed", key: "folder_series_mixed", title: "Series (Mixed) Folder", desc: "Continuous DJ-mix editions of Mix Series", val: s.folder_series_mixed || "Series (Mixed)" },
    { id: "set-f-unmixed", key: "folder_series_unmixed", title: "Series (Unmixed) Folder", desc: "Unmixed / extended track editions of Mix Series", val: s.folder_series_unmixed || "Series (Unmixed)" },
    { id: "set-f-comp", key: "folder_compilations", title: "Compilations Folder", desc: "Standard compilations (Trancemaster, World of Trance, etc.)", val: s.folder_compilations || "Compilations" },
    { id: "set-f-loose", key: "folder_loose_tracks", title: "Loose Tracks Folder", desc: "Favorite curated tracks + Duplicate Report target", val: s.folder_loose_tracks || "Loose Tracks" },
  ];

  document.getElementById("settings-body").innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <h2>5-Folder Library Layout &amp; Server Folder Picker</h2>
          <p class="muted">Click <strong>Browse...</strong> to pick your real TrueNAS/Docker folders directly, or pick your Base Root once and auto-fill all 5 folders.</p>
        </div>
      </div>
      <div class="folder-rows">
        ${folderSpecs
          .map(
            (f) => `
            <div class="folder-row">
              <div class="folder-row-label">
                <strong>${esc(f.title)}</strong>
                <span>${esc(f.desc)}</span>
              </div>
              <div>
                <div class="input-with-btn">
                  <input type="text" id="${f.id}" value="${esc(f.val)}" autocomplete="off" onchange="validateFolderPathsUI()" />
                  <button type="button" class="btn" onclick="openFolderBrowser('${f.id}', validateFolderPathsUI)">&#128193; Browse...</button>
                </div>
                <div class="path-status muted" id="status-${f.key}">Checking path...</div>
              </div>
            </div>`
          )
          .join("")}
      </div>
      <div class="form-actions">
        <button type="button" class="btn" onclick="fillFiveFoldersFromRoot()">Auto-Fill 5 Full Paths From Base Root</button>
        <button type="button" class="btn btn-success" onclick="createMissingLibraryFolders()">+ Create Missing Folders on Disk</button>
        <button type="button" class="btn btn-primary" onclick="scanExistingLibraryNow('all')">&#128269; Scan Existing Library on Disk</button>
        <button type="button" class="btn" onclick="validateFolderPathsUI()">&#8635; Re-check Paths</button>
      </div>
      <div class="form-grid" style="margin-top:16px;">
        <div class="form-field">
          <label>Series / Compilation Folder Template</label>
          <input type="text" id="set-tpl" value="${esc(s.folder_template || "{Series}/{Volume} - {Title} ({Year})")}" />
        </div>
        <div class="form-field">
          <label>Artist Album Folder Template</label>
          <input type="text" id="set-artist-tpl" value="${esc(s.artist_folder_template || "{Artist}/{Year} - {Title}")}" />
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header"><h2>Metadata, Editions &amp; Plex / Plexamp Tagging</h2></div>
      <div class="form-grid">
        <div class="form-field">
          <label>Discogs Personal Access Token</label>
          <input type="password" id="set-discogs" autocomplete="new-password" value="${esc(s.discogs_token || "")}" placeholder="Paste Discogs token" />
        </div>
        <div class="form-field">
          <label>AcoustID API Key (free — <a href="https://acoustid.org/new-application" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">get key &#8599;</a>)</label>
          <input type="password" id="set-acoustid" autocomplete="new-password" value="${esc(s.acoustid_api_key || "")}" placeholder="Optional: enables 1-click acoustic song identification" />
        </div>
        <div class="form-field">
          <label>Last.fm API Key (free — <a href="https://www.last.fm/api/account/create" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">get key &#8599;</a>)</label>
          <input type="password" id="set-lastfm" autocomplete="new-password" value="${esc(s.lastfm_api_key || "")}" placeholder="Optional: boosts Auto-DJ with Last.fm similar tracks" />
        </div>
        <div class="form-field">
          <label>Default Mix Series Edition Mode</label>
          <select id="set-edmode">
            <option value="mixed" ${(s.default_series_edition_mode || "mixed") === "mixed" ? "selected" : ""}>Mixed Only</option>
            <option value="unmixed" ${s.default_series_edition_mode === "unmixed" ? "selected" : ""}>Unmixed Only</option>
            <option value="both" ${s.default_series_edition_mode === "both" ? "selected" : ""}>Both (Smart — Unmixed only where it exists)</option>
            <option value="both_force" ${s.default_series_edition_mode === "both_force" ? "selected" : ""}>Both (Force Mixed + Unmixed for every volume)</option>
            <option value="any" ${s.default_series_edition_mode === "any" ? "selected" : ""}>Any Single Edition</option>
          </select>
        </div>
        <div class="form-field">
          <label>Plex / Plexamp Album Artist Tagging Mode</label>
          <select id="set-plex">
            <option value="mixer_per_disc" ${(s.plex_album_artist_mode || "mixer_per_disc") === "mixer_per_disc" ? "selected" : ""}>DJ / Mixer (per disc for multi-DJ albums)</option>
            <option value="mixer" ${s.plex_album_artist_mode === "mixer" ? "selected" : ""}>DJ / Mixer (single album artist)</option>
            <option value="series_name" ${s.plex_album_artist_mode === "series_name" ? "selected" : ""}>Series Name</option>
            <option value="various_artists" ${s.plex_album_artist_mode === "various_artists" ? "selected" : ""}>Various Artists</option>
          </select>
        </div>
        <div class="form-field">
          <label>Append (Mixed) / (Unmixed) to Album Tag</label>
          <select id="set-append-ed">
            <option value="true" ${s.append_edition_to_album_tag !== "false" ? "selected" : ""}>Yes (keeps Mixed &amp; Unmixed separate in Plexamp)</option>
            <option value="false" ${s.append_edition_to_album_tag === "false" ? "selected" : ""}>No</option>
          </select>
        </div>
        <div class="form-field">
          <label>File Import Mode</label>
          <select id="set-mode">
            <option value="move" ${(s.import_mode || "move") === "move" ? "selected" : ""}>Move (best for Usenet / non-seeding)</option>
            <option value="copy" ${s.import_mode === "copy" ? "selected" : ""}>Copy (safe for seeding + allows tagging)</option>
            <option value="hardlink" ${s.import_mode === "hardlink" ? "selected" : ""}>Hardlink (saves disk space; skips tag edits)</option>
          </select>
        </div>
        <div class="form-field">
          <label>Write Audio Tags (mutagen)</label>
          <select id="set-tags">
            <option value="true" ${s.write_tags !== "false" ? "selected" : ""}>Enabled (FLAC / MP3 / M4A)</option>
            <option value="false" ${s.write_tags === "false" ? "selected" : ""}>Disabled</option>
          </select>
        </div>
        <div class="form-field">
          <label>Remove Completed Downloads (SABnzbd / qBittorrent)</label>
          <select id="set-remove-completed">
            <option value="true" ${s.remove_completed_downloads !== "false" ? "selected" : ""}>Enabled (auto-remove after verified import)</option>
            <option value="false" ${s.remove_completed_downloads === "false" ? "selected" : ""}>Disabled (keep in client history / seeding)</option>
          </select>
        </div>
        <div class="form-field">
          <label>Failed / Incomplete Download Auto-Retry</label>
          <select id="set-auto-retry">
            <option value="true" ${s.auto_retry_failed_downloads !== "false" ? "selected" : ""}>Enabled (blocklist &amp; search SABnzbd + qBittorrent)</option>
            <option value="false" ${s.auto_retry_failed_downloads === "false" ? "selected" : ""}>Disabled (mark as Wanted only)</option>
          </select>
        </div>
      </div>
      <div class="form-actions">
        <button class="btn btn-primary" onclick="saveMediaSettings()">Save Settings</button>
      </div>
    </div>
  `;

  validateFolderPathsUI();
}

function _readFolderPayload() {
  return {
    root_folder: document.getElementById("set-root")?.value.trim() || "/allmusic",
    downloads_folder: document.getElementById("set-downloads")?.value.trim() || "/data/downloads/complete",
    folder_artist_albums: document.getElementById("set-f-artist")?.value.trim() || "Artist Albums",
    folder_series_mixed: document.getElementById("set-f-mixed")?.value.trim() || "Series (Mixed)",
    folder_series_unmixed: document.getElementById("set-f-unmixed")?.value.trim() || "Series (Unmixed)",
    folder_compilations: document.getElementById("set-f-comp")?.value.trim() || "Compilations",
    folder_loose_tracks: document.getElementById("set-f-loose")?.value.trim() || "Loose Tracks",
  };
}

function fillFiveFoldersFromRoot() {
  const base = (document.getElementById("set-root").value.trim() || "/allmusic").replace(/\/+$/, "");
  document.getElementById("set-f-artist").value = `${base}/Artist Albums`;
  document.getElementById("set-f-mixed").value = `${base}/Series (Mixed)`;
  document.getElementById("set-f-unmixed").value = `${base}/Series (Unmixed)`;
  document.getElementById("set-f-comp").value = `${base}/Compilations`;
  document.getElementById("set-f-loose").value = `${base}/Loose Tracks`;
  validateFolderPathsUI();
  toast(`Filled all 5 folder paths under ${base}`, "success");
}

async function validateFolderPathsUI() {
  try {
    const statuses = await api("/api/fs/validate", {
      method: "POST",
      body: JSON.stringify(_readFolderPayload()),
    });
    for (const [key, st] of Object.entries(statuses)) {
      const el = document.getElementById(`status-${key}`);
      if (!el) continue;
      if (st.exists && st.writable) {
        el.className = "path-status ok";
        el.innerHTML = `&#10003; Exists &amp; writable (${formatBytes(st.free_bytes)} free) — <code>${esc(st.resolved_path)}</code>`;
      } else if (!st.exists && !st.error) {
        el.className = "path-status warn";
        el.innerHTML = `&#9888; Not created yet (writable parent) — <code>${esc(st.resolved_path)}</code>`;
      } else {
        el.className = "path-status err";
        el.innerHTML = `&#10005; ${esc(st.error || "Not accessible")} — <code>${esc(st.resolved_path)}</code>`;
      }
    }
  } catch (err) {
    console.error("Path validation error:", err);
  }
}

async function createMissingLibraryFolders() {
  try {
    const res = await api("/api/fs/init-folders", {
      method: "POST",
      body: JSON.stringify(_readFolderPayload()),
    });
    if (res.created.length) {
      toast(`Created ${res.created.length} folder(s)!`, "success");
    } else if (res.ok) {
      toast("All 5 library folders already exist!", "info");
    }
    if (res.errors && res.errors.length) {
      toast(`Errors: ${res.errors.join("; ")}`, "error");
    }
    validateFolderPathsUI();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function saveMediaSettings() {
  try {
    await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        discogs_token: document.getElementById("set-discogs").value.trim(),
        acoustid_api_key: (document.getElementById("set-acoustid")?.value || "").trim(),
        lastfm_api_key: (document.getElementById("set-lastfm")?.value || "").trim(),
        root_folder: document.getElementById("set-root").value.trim(),
        downloads_folder: document.getElementById("set-downloads").value.trim(),
        folder_artist_albums: document.getElementById("set-f-artist").value.trim() || "Artist Albums",
        folder_series_mixed: document.getElementById("set-f-mixed").value.trim() || "Series (Mixed)",
        folder_series_unmixed: document.getElementById("set-f-unmixed").value.trim() || "Series (Unmixed)",
        folder_compilations: document.getElementById("set-f-comp").value.trim() || "Compilations",
        folder_loose_tracks: document.getElementById("set-f-loose").value.trim() || "Loose Tracks",
        folder_template: document.getElementById("set-tpl").value.trim(),
        artist_folder_template: document.getElementById("set-artist-tpl").value.trim(),
        default_series_edition_mode: document.getElementById("set-edmode").value,
        plex_album_artist_mode: document.getElementById("set-plex").value,
        append_edition_to_album_tag: document.getElementById("set-append-ed").value,
        import_mode: document.getElementById("set-mode").value,
        write_tags: document.getElementById("set-tags").value,
        remove_completed_downloads: document.getElementById("set-remove-completed")?.value || "true",
        auto_retry_failed_downloads: document.getElementById("set-auto-retry")?.value || "true",
      }),
    });
    toast("Settings saved!", "success");
    validateFolderPathsUI();
  } catch (err) {
    toast(err.message, "error");
  }
}

/* --- Themes --- */

const COMPILARR_THEMES = [
  {
    id: "asot",
    name: "A State of Trance",
    desc: "Deep night navy with iconic electric ASOT cyan & neon blue glow.",
    preview: ["#090e1a", "#121c30", "#00d4ff", "#3b82f6"],
  },
  {
    id: "isos",
    name: "In Search of Sunrise",
    desc: "Warm Ibiza dusk violet with glowing sunrise orange & amber gold.",
    preview: ["#140e1a", "#23182e", "#ff7b1c", "#fbbf24"],
  },
  {
    id: "magik",
    name: "Magik",
    desc: "Classic Tiësto / Black Hole deep royal purple with mystic violet & moonlight blue.",
    preview: ["#0c0817", "#19122e", "#a855f7", "#38bdf8"],
  },
  {
    id: "itwt",
    name: "In Trance We Trust",
    desc: "Black Hole classic celestial navy with pure sky blue & golden accents.",
    preview: ["#09111f", "#14223b", "#38bdf8", "#facc15"],
  },
  {
    id: "sensation_white",
    name: "Sensation White",
    desc: "Crisp ArenA daylight white & ice silver with royal blue contrast.",
    preview: ["#f1f5f9", "#ffffff", "#2563eb", "#0891b2"],
  },
  {
    id: "sensation_black",
    name: "Sensation Black",
    desc: "Pure #000000 OLED pitch black with razor-sharp crimson red & fire orange.",
    preview: ["#000000", "#0e0a0c", "#ef4444", "#f97316"],
  },
  {
    id: "trance_energy",
    name: "Trance Energy",
    desc: "Jaarbeurs Utrecht dark graphite with high-voltage neon lime & laser cyan.",
    preview: ["#0b0f10", "#161f22", "#c4f000", "#22d3ee"],
  },
  {
    id: "innercity",
    name: "Innercity",
    desc: "RAI Amsterdam midnight slate with neon turquoise & electric amber lasers.",
    preview: ["#0b1117", "#16212d", "#14b8a6", "#fb923c"],
  },
  {
    id: "club_life",
    name: "Club Life",
    desc: "Sleek modern club anthracite with neon magenta & electric indigo.",
    preview: ["#101016", "#1d1d29", "#ec4899", "#6366f1"],
  },
  {
    id: "space_age",
    name: "Space Age",
    desc: "Cosmic deep-space navy with chrome silver & emerald laser accents.",
    preview: ["#070d14", "#101d2b", "#10b981", "#38bdf8"],
  },
  {
    id: "anjuna",
    name: "Anjuna Deep",
    desc: "Deep ocean indigo with Anjuna neon magenta & cyan glow.",
    preview: ["#090918", "#141430", "#f472b6", "#22d3ee"],
  },
  {
    id: "plexamp",
    name: "Plexamp Gold",
    desc: "Warm charcoal & matte black inspired by Plexamp with amber gold.",
    preview: ["#111215", "#1b1e24", "#e5a00d", "#f59e0b"],
  },
  {
    id: "global_underground",
    name: "Global Underground",
    desc: "Industrial dark concrete graphite with iconic GU signal red & warm amber.",
    preview: ["#141517", "#222529", "#f43f5e", "#fb923c"],
  },
  {
    id: "pure_trance",
    name: "Pure Trance",
    desc: "Calm deep-sea slate with clear aquamarine & pearl accents for long sessions.",
    preview: ["#1b2430", "#273445", "#5eead4", "#7dd3fc"],
  },
  {
    id: "gatecrasher",
    name: "Gatecrasher",
    desc: "Legendary Sheffield club pitch-dark charcoal with vivid club orange & silver.",
    preview: ["#09090b", "#17171c", "#ff5e00", "#e2e8f0"],
  },
  {
    id: "trancemaster",
    name: "Trancemaster",
    desc: "Classic 90s/00s German Trance steel blue with ice blue & neon amber.",
    preview: ["#0d131f", "#182438", "#60a5fa", "#fbbf24"],
  },
];

const _LEGACY_THEME_MAP = {
  midnight: "asot",
  light: "sensation_white",
  oled: "sensation_black",
  nord: "pure_trance",
};

function getActiveTheme() {
  try {
    const raw = localStorage.getItem("compilarr_theme") || document.documentElement.getAttribute("data-theme") || "asot";
    return _LEGACY_THEME_MAP[raw] || raw;
  } catch (_) {
    return "asot";
  }
}

function applyTheme(themeId, silent = false) {
  const mapped = _LEGACY_THEME_MAP[themeId] || themeId;
  const valid = COMPILARR_THEMES.find((t) => t.id === mapped) || COMPILARR_THEMES[0];
  document.documentElement.setAttribute("data-theme", valid.id);
  try {
    localStorage.setItem("compilarr_theme", valid.id);
  } catch (_) {}
  if (state.view === "settings" && state.settingsTab === "themes") {
    renderThemesTab();
  }
  drawWaveform();
  if (!silent) toast(`Theme: ${valid.name}`, "info");
}

function renderSidebarThemeSwitcher() {
  // Themes are now managed cleanly in Settings -> Themes to keep the sidebar uncluttered.
}

function renderThemesTab() {
  const active = getActiveTheme();
  document.getElementById("settings-body").innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <h2>Trance &amp; Audiophile Color Themes (${COMPILARR_THEMES.length})</h2>
        <span class="muted">Inspired by legendary Trance series &amp; events — saved automatically per browser</span>
      </div>
      <div class="theme-cards-grid">
        ${COMPILARR_THEMES.map(
          (t) => `
          <button type="button" class="theme-card ${t.id === active ? "active" : ""}" onclick="applyTheme('${t.id}')">
            <div class="theme-preview-strip">
              ${t.preview.map((c) => `<span style="background:${c};"></span>`).join("")}
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
              <strong>${esc(t.name)}</strong>
              ${t.id === active ? `<span class="badge badge-imported">Active</span>` : ""}
            </div>
            <div class="muted" style="font-size:0.78rem;line-height:1.35;">${esc(t.desc)}</div>
          </button>`
        ).join("")}
      </div>
    </div>
  `;
}

let _logsPollTimer = null;
let _logsAutoRefresh = true;
let _logsLevelFilter = "";
let _logsQuery = "";
let _lastLogsData = [];

async function renderLogsTab() {
  const body = document.getElementById("settings-body");
  if (!body) return;
  body.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <h2>System &amp; AI Activity Logs</h2>
          <p class="muted" id="logs-file-path">Live application, AI Structure, Metadata &amp; Download logs (also saved to /config/deckarr.log).</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <label style="display:flex;align-items:center;gap:6px;font-size:0.8rem;cursor:pointer;">
            <input type="checkbox" id="logs-auto-cb" ${_logsAutoRefresh ? "checked" : ""} onchange="toggleLogsAutoRefresh(this.checked)" style="width:auto;" />
            <span>Live Auto-Refresh (3s)</span>
          </label>
          <button class="btn btn-sm" onclick="loadSystemLogs()">&#8635; Refresh</button>
          <button class="btn btn-sm" onclick="copySystemLogs()">&#128203; Copy</button>
          <a class="btn btn-sm" href="/api/system/logs/download" download="deckarr.log">&#11015; Download .log</a>
          <button class="btn btn-sm btn-danger" onclick="clearSystemLogsUI()">Clear</button>
        </div>
      </div>

      <div class="toolbar" style="margin-bottom:10px;">
        <div class="pill-group">
          <button class="pill-btn ${_logsLevelFilter === "" ? "active" : ""}" onclick="setLogsLevel('')">All</button>
          <button class="pill-btn ${_logsLevelFilter === "INFO" ? "active" : ""}" onclick="setLogsLevel('INFO')">Info</button>
          <button class="pill-btn ${_logsLevelFilter === "WARNING" ? "active" : ""}" onclick="setLogsLevel('WARNING')">Warnings+</button>
          <button class="pill-btn ${_logsLevelFilter === "ERROR" ? "active" : ""}" onclick="setLogsLevel('ERROR')">Errors</button>
        </div>
        <input type="text" id="logs-search-input" value="${esc(_logsQuery)}" placeholder="Filter logs (e.g. AI, demucs, discogs, error)..." style="max-width:320px;" oninput="_logsQuery=this.value; loadSystemLogs();" />
      </div>

      <div id="logs-output" style="background:var(--bg-body);border:1px solid var(--border);border-radius:8px;padding:10px 12px;max-height:540px;overflow-y:auto;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:0.76rem;line-height:1.5;">
        <span class="muted">Loading logs...</span>
      </div>
    </div>
  `;

  await loadSystemLogs();
  if (_logsAutoRefresh) {
    if (_logsPollTimer) clearInterval(_logsPollTimer);
    _logsPollTimer = setInterval(() => {
      if (state.view === "settings" && state.settingsTab === "logs" && _logsAutoRefresh) {
        loadSystemLogs(true);
      } else {
        clearInterval(_logsPollTimer);
        _logsPollTimer = null;
      }
    }, 3000);
  }
}

function setLogsLevel(lvl) {
  _logsLevelFilter = lvl;
  renderLogsTab();
}

function toggleLogsAutoRefresh(on) {
  _logsAutoRefresh = Boolean(on);
  if (_logsAutoRefresh) renderLogsTab();
  else if (_logsPollTimer) {
    clearInterval(_logsPollTimer);
    _logsPollTimer = null;
  }
}

async function loadSystemLogs(silent = false) {
  const out = document.getElementById("logs-output");
  if (!out) return;
  try {
    const qs = new URLSearchParams({ limit: "400" });
    if (_logsLevelFilter) qs.set("level", _logsLevelFilter);
    if (_logsQuery.trim()) qs.set("q", _logsQuery.trim());
    const data = await api(`/api/system/logs?${qs.toString()}`);
    _lastLogsData = data.logs || [];
    const fpEl = document.getElementById("logs-file-path");
    if (fpEl && data.log_file) {
      fpEl.textContent = `Live application, AI Structure & metadata logs • File: ${data.log_file} (${_lastLogsData.length} lines shown, newest first)`;
    }
    if (!_lastLogsData.length) {
      out.innerHTML = `<span class="muted">No log entries match your current filter.</span>`;
      return;
    }
    const levelColor = {
      ERROR: "var(--danger)",
      CRITICAL: "var(--danger)",
      WARNING: "var(--warn)",
      INFO: "var(--accent)",
      DEBUG: "var(--text-muted)",
    };
    out.innerHTML = _lastLogsData
      .map(
        (r) => `
        <div style="border-bottom:1px solid rgba(255,255,255,0.04);padding:3px 0;white-space:pre-wrap;word-break:break-word;">
          <span class="muted">${esc(r.ts)}</span>
          <strong style="color:${levelColor[r.level] || "var(--text-main)"};margin:0 6px;">[${esc(r.level)}]</strong>
          <span style="color:var(--purple);margin-right:6px;">${esc(r.logger)}</span>
          <span>${esc(r.message)}</span>
        </div>`
      )
      .join("");
  } catch (err) {
    if (!silent) out.innerHTML = `<span style="color:var(--danger);">Failed to load logs: ${esc(err.message)}</span>`;
  }
}

function copySystemLogs() {
  const txt = _lastLogsData.map((r) => `${r.ts} [${r.level}] ${r.logger}: ${r.message}`).join("\n");
  navigator.clipboard?.writeText(txt).then(
    () => toast("Copied logs to clipboard!", "success"),
    () => toast("Could not copy automatically — use Download .log instead.", "info")
  );
}

async function clearSystemLogsUI() {
  if (!confirm("Clear Deckarr log history?")) return;
  try {
    await api("/api/system/logs/clear", { method: "POST" });
    toast("Logs cleared.", "success");
    loadSystemLogs();
  } catch (err) {
    toast(err.message, "error");
  }
}

function toggleSidebar(forceCollapsed = null) {
  const root = document.documentElement;
  const collapsed = forceCollapsed === null ? !root.classList.contains("sidebar-collapsed") : Boolean(forceCollapsed);
  root.classList.toggle("sidebar-collapsed", collapsed);
  try {
    localStorage.setItem("compilarr_sidebar_collapsed", collapsed ? "1" : "0");
  } catch (_) {}
  // Redraw waveform canvas after CSS grid transition so it immediately uses the extra width
  setTimeout(() => {
    try {
      drawWaveform();
    } catch (_) {}
  }, 220);
}

document.addEventListener("keydown", (e) => {
  const tag = (e.target && e.target.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (e.key === "[" && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    toggleSidebar();
  }
});

/* ============================================================================
   DJ Sets & Radio Shows Downloader (yt-dlp + Auto .cue), Set Tracklist Remake
   & Electronic Charts / Discover
   ============================================================================ */

const _djSetsState = {
  tab: "sets", // sets | subs | inspect
  data: null,
  pollTimer: null,
  inspectResult: null,
  inspectRawText: "",
  inspectTitle: "",
  inspectSetId: null,
};

const _chartsState = {
  genre: "trance",
  filter: "all", // all | missing | owned
  data: null,
  loading: false,
};

function _clearDjSetsPoll() {
  if (_djSetsState.pollTimer) {
    clearTimeout(_djSetsState.pollTimer);
    _djSetsState.pollTimer = null;
  }
}

function _fmtDurationHms(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${m < 10 ? "0" : ""}${m}:${r < 10 ? "0" : ""}${r}`;
  return `${m}:${r < 10 ? "0" : ""}${r}`;
}

function _platformLabel(plat) {
  const p = String(plat || "").toLowerCase();
  if (p === "soundcloud") return "☁️ SoundCloud";
  if (p === "mixcloud") return "🎧 Mixcloud";
  if (p === "youtube") return "▶ YouTube";
  return "🌐 Web Audio";
}

async function openQuickLooseSearchModal(artist, title, customQuery = "") {
  const cleanArtist = (artist || "").trim();
  const cleanTitle = (title || "").trim();
  const effectiveQuery = (customQuery || `${cleanArtist} ${cleanTitle}`).trim();

  _discogState.searchCtx = {
    mode: "loose",
    artist: cleanArtist,
    title: cleanTitle,
    query: effectiveQuery,
    releaseId: null,
  };
  _discogState.searchCandidates = [];

  openModal(
    `🔍 Grab to Loose Tracks — ${cleanArtist ? `${cleanArtist} — ` : ""}${cleanTitle}`,
    "Searching Soulseek (slskd), Prowlarr, Torznab & Newznab — grabs auto-import into Loose Tracks...",
    `
      <div class="discog-search-bar">
        <input type="text" id="quick-loose-q" value="${esc(effectiveQuery)}" placeholder="Refine search query..." onkeydown="if(event.key==='Enter'){openQuickLooseSearchModal(${jsStr(cleanArtist)}, ${jsStr(cleanTitle)}, this.value);}" />
        <button class="btn btn-sm btn-primary" onclick="openQuickLooseSearchModal(${jsStr(cleanArtist)}, ${jsStr(cleanTitle)}, document.getElementById('quick-loose-q').value)">&#128269; Re-Search</button>
      </div>
      <div class="loading-state">Querying enabled indexers for <strong>${esc(effectiveQuery)}</strong>...</div>
    `,
    `<button class="btn" onclick="closeModal()">Close</button>`
  );

  try {
    const qs = new URLSearchParams({ artist: cleanArtist, title: cleanTitle, q: effectiveQuery });
    const candidates = await api(`/api/loose-tracks/search?${qs.toString()}`);
    _discogState.searchCandidates = candidates;
    document.getElementById("modal-subtitle").textContent = `Found ${candidates.length} candidate(s) — downloads will auto-import into Loose Tracks`;

    const resultsHtml = candidates.length
      ? `<div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Score</th>
                <th>Track / Release Name</th>
                <th>Indexer</th>
                <th>Quality</th>
                <th>Size</th>
                <th>Peers</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${candidates
                .map(
                  (c, i) => `
                  <tr>
                    <td>
                      <span class="badge ${c.rejected ? "badge-rejected" : "badge-imported"}" title="${esc([...(c.score_breakdown || []), ...(c.rejection_reasons || [])].join("\n"))}">
                        ${c.score}${c.rejected ? " ✕" : ""}
                      </span>
                    </td>
                    <td>
                      <div style="font-weight:600;word-break:break-word;">${esc(c.title)}</div>
                      ${
                        c.rejection_reasons && c.rejection_reasons.length
                          ? `<div style="color:var(--danger);font-size:0.75rem;">${esc(c.rejection_reasons.join(" • "))}</div>`
                          : `<div class="muted" style="font-size:0.74rem;">${esc((c.score_breakdown || []).slice(0, 3).join(" • "))}</div>`
                      }
                    </td>
                    <td>
                      <div>${esc(c.indexer_name)}</div>
                      <div class="muted">${esc(c.protocol)}</div>
                    </td>
                    <td><span class="chip">${esc(c.quality)}</span></td>
                    <td>${formatBytes(c.size_bytes)}</td>
                    <td>${c.seeders !== null && c.seeders !== undefined ? c.seeders : "—"}</td>
                    <td>
                      <button class="btn btn-sm ${c.rejected ? "" : "btn-primary"}" id="discog-grab-btn-${i}" onclick="grabDiscogLooseCandidate(${i})">Grab &#8594; Loose</button>
                    </td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>`
      : `<div class="empty-state">No results found for <strong>${esc(effectiveQuery)}</strong>. Try simplifying the query above or check <strong>Settings → Indexers</strong>.</div>`;

    document.getElementById("modal-body").innerHTML = `
      <div class="discog-search-bar">
        <input type="text" id="quick-loose-q" value="${esc(effectiveQuery)}" placeholder="Refine search query..." onkeydown="if(event.key==='Enter'){openQuickLooseSearchModal(${jsStr(cleanArtist)}, ${jsStr(cleanTitle)}, this.value);}" />
        <button class="btn btn-sm btn-primary" onclick="openQuickLooseSearchModal(${jsStr(cleanArtist)}, ${jsStr(cleanTitle)}, document.getElementById('quick-loose-q').value)">&#128269; Re-Search</button>
      </div>
      ${resultsHtml}
    `;
  } catch (err) {
    document.getElementById("modal-body").innerHTML = `<div class="empty-state">Search error: ${esc(err.message)}</div>`;
  }
}

function playSingleLocalTrack(localTrack) {
  if (!localTrack || !localTrack.file_path) return;
  playerState.queue = [{ ...localTrack, is_mixed_album: false }];
  playerState.index = 0;
  _loadCurrentQueueTrack();
}

function playDjSetLocal(setId) {
  const sets = _djSetsState.data?.sets || [];
  const item = sets.find((s) => s.id === setId);
  if (!item || !item.local_audio_path) {
    return toast("Audio file not available on disk yet.", "error");
  }
  const cueChapters = (item.tracks || [])
    .filter((t) => typeof t.start_sec === "number")
    .map((t, i) => ({
      number: String(t.number || i + 1),
      artist: t.artist || item.uploader || "Various Artists",
      title: t.title || `Track ${i + 1}`,
      start_sec: Number(t.start_sec) || 0,
      audio_file_path: item.local_audio_path,
    }));

  playerState.queue = [
    {
      file_path: item.local_audio_path,
      artist: item.uploader || "DJ Set",
      title: item.title,
      album: `${item.uploader || "DJ Sets"} (${_platformLabel(item.platform)})`,
      label: `${item.uploader ? `${item.uploader} — ` : ""}${item.title}`,
      format: (item.audio_format || "MP3").toUpperCase(),
      cover_url: item.cover_url || "",
      is_mixed_album: true,
      cueChapters,
    },
  ];
  playerState.index = 0;
  _loadCurrentQueueTrack();
  toast(`▶ Playing DJ Set: ${item.title}${cueChapters.length ? ` (${cueChapters.length} chapters)` : ""}`, "success");
}

async function playLocalFlacRemake() {
  const res = _djSetsState.inspectResult;
  const q = (res && Array.isArray(res.remake_queue)) ? res.remake_queue : [];
  if (!q.length) {
    return toast("No matched local tracks in Loose Tracks to build a remake yet.", "info");
  }
  if (window.CompilarrEngine && typeof window.CompilarrEngine.setConfig === "function") {
    window.CompilarrEngine.setConfig({ mode: "automix" });
    updatePlayerModePill();
  }
  playerState.queue = q.map((t) => ({ ...t, is_mixed_album: false }));
  playerState.index = 0;
  await _loadCurrentQueueTrack();
  toast(`🎧 Local FLAC Remake started (${q.length} tracks in set order with DJ Automix)!`, "success");
}

async function autoGrabMissingFromInspect() {
  const res = _djSetsState.inspectResult;
  const missing = (res?.tracks || []).filter((t) => t.ownership === "missing" && !t.is_id).slice(0, 10);
  if (!missing.length) return toast("No missing tracks to grab!", "info");
  toast(`⚡ Auto-searching Soulseek/Prowlarr for ${missing.length} missing track(s)...`, "info");
  try {
    const out = await api("/api/dj-sets/grab-missing", {
      method: "POST",
      body: JSON.stringify({
        tracks: missing.map((t) => ({ artist: t.artist, title: t.title })),
      }),
    });
    toast(
      `⚡ Queued ${out.grabbed_count}/${out.requested} missing track(s) → auto-importing into Loose Tracks!`,
      out.grabbed_count > 0 ? "success" : "info"
    );
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function renderDjSetsView(keepTab = true) {
  _clearDjSetsPoll();
  if (!keepTab) _djSetsState.tab = "sets";

  setHeader(
    "DJ Sets & Radio Shows",
    "Download SoundCloud, Mixcloud & YouTube DJ sets with Auto-.cue chapters, follow weekly radio shows, inspect set tracklists & play Local FLAC Remakes.",
    `<button class="btn btn-sm" onclick="renderDjSetsView(true)">&#8635; Refresh</button>`
  );

  const container = document.getElementById("view-container");
  if (!_djSetsState.data) {
    container.innerHTML = `<div class="loading-state">Loading DJ Sets &amp; Radio subscriptions...</div>`;
  }

  try {
    _djSetsState.data = await api("/api/dj-sets");
    const badge = document.getElementById("badge-djsets");
    if (badge) {
      const cnt = (_djSetsState.data.sets || []).length;
      badge.textContent = String(cnt);
      badge.classList.toggle("hidden", cnt === 0);
    }
  } catch (err) {
    container.innerHTML = `<div class="empty-state">Failed loading DJ Sets: ${esc(err.message)}</div>`;
    return;
  }

  _paintDjSetsView();

  // Auto-poll while any download is active
  const hasActive = (_djSetsState.data.sets || []).some((s) => s.status === "queued" || s.status === "downloading");
  if (hasActive && state.view === "dj-sets") {
    _djSetsState.pollTimer = setTimeout(() => {
      if (state.view === "dj-sets") renderDjSetsView(true);
    }, 2500);
  }
}

function setDjSetsTab(tab) {
  _djSetsState.tab = tab;
  _paintDjSetsView();
}

function _paintDjSetsView() {
  const container = document.getElementById("view-container");
  const d = _djSetsState.data || { sets: [], subscriptions: [], presets: [], dj_sets_folder: "" };
  const tab = _djSetsState.tab;

  const tabsHtml = `
    <div class="djset-tabs">
      <button class="djset-tab ${tab === "sets" ? "active" : ""}" onclick="setDjSetsTab('sets')">&#128225; Sets &amp; Downloader (${d.sets.length})</button>
      <button class="djset-tab ${tab === "subs" ? "active" : ""}" onclick="setDjSetsTab('subs')">&#128251; Followed Radio Shows (${d.subscriptions.length})</button>
      <button class="djset-tab ${tab === "inspect" ? "active" : ""}" onclick="setDjSetsTab('inspect')">&#128203; Set Tracklist Inspector &amp; FLAC Remake</button>
    </div>
  `;

  if (tab === "sets") {
    const setsHtml = d.sets.length
      ? `<div class="djset-grid">
          ${d.sets
            .map((s) => {
              const statusBadge =
                s.status === "downloaded"
                  ? `<span class="badge badge-imported">&#10003; Ready</span>`
                  : s.status === "downloading"
                    ? `<span class="badge badge-downloading">&#8595; ${Math.round(s.progress || 0)}%</span>`
                    : s.status === "queued"
                      ? `<span class="badge badge-wanted">Queued</span>`
                      : `<span class="badge badge-rejected">Failed</span>`;
              const cover = s.cover_url
                ? `<img src="${esc(s.cover_url)}" alt="" loading="lazy" onerror="this.style.display='none'" />`
                : `&#127911;`;
              return `
                <div class="djset-card">
                  <div class="djset-card-top">
                    <div class="djset-cover">${cover}</div>
                    <div class="djset-meta">
                      <div class="djset-title" title="${esc(s.title)}">${esc(s.title)}</div>
                      <div class="djset-sub">${esc(s.uploader || "Unknown DJ")}${s.upload_date ? ` • ${esc(s.upload_date)}` : ""}${s.duration_sec ? ` • ${_fmtDurationHms(s.duration_sec)}` : ""}</div>
                      <div class="djset-badges">
                        ${statusBadge}
                        <span class="chip">${_platformLabel(s.platform)}</span>
                        <span class="chip">${esc((s.audio_format || "mp3").toUpperCase())}</span>
                        ${s.track_count > 0 ? `<span class="chip">${s.track_count} tracks${s.cue_exists ? " • .cue ✓" : ""}</span>` : ""}
                        ${s.trained_brain ? `<span class="chip" title="Added to DJ Transition Brain">&#129504; Brain</span>` : ""}
                      </div>
                    </div>
                  </div>
                  ${
                    s.status === "downloading" || s.status === "queued"
                      ? `<div class="djset-progress-wrap"><div class="djset-progress-fill" style="width:${Math.max(4, Math.min(100, s.progress || 4))}%"></div></div>`
                      : ""
                  }
                  ${s.error_message ? `<div style="color:var(--danger);font-size:0.76rem;word-break:break-word;">${esc(s.error_message)}</div>` : ""}
                  <div class="djset-actions">
                    ${s.audio_exists ? `<button class="btn btn-sm btn-primary" onclick="playDjSetLocal(${s.id})">&#9654; Play Set</button>` : ""}
                    ${s.status === "failed" ? `<button class="btn btn-sm btn-primary" onclick="retryDjSet(${s.id})">&#8635; Retry</button>` : ""}
                    <button class="btn btn-sm" onclick="inspectDownloadedSet(${s.id})" title="Check which tracks you own &amp; build Local FLAC Remake">&#128203; Inspect &amp; Remake</button>
                    <button class="btn btn-sm" onclick="openEditDjSetTracklistModal(${s.id})" title="Paste tracklist to generate .cue chapters &amp; train DJ Brain">&#9998; Tracklist</button>
                    <button class="btn btn-sm" onclick="confirmDeleteDjSet(${s.id})" title="Delete DJ Set">&#128465;</button>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>`
      : `<div class="empty-state">No DJ Sets downloaded yet. Paste any SoundCloud, Mixcloud, or YouTube DJ set URL above to download it with cover art and automatic .cue chapters!</div>`;

    container.innerHTML = `
      ${tabsHtml}
      <div class="card">
        <h3 style="margin-top:0;">&#11015; Download DJ Set / Radio Episode (yt-dlp + Auto .cue)</h3>
        <div class="muted" style="font-size:0.82rem;margin-bottom:10px;">
          Paste a SoundCloud, Mixcloud, or YouTube URL. Deckarr extracts cover art, embeds metadata, parses description timestamps/chapters into a clickable <code>.cue</code> sheet, and trains your DJ Transition Brain. Folder: <code>${esc(d.dj_sets_folder)}</code>
        </div>
        <div class="djset-dl-form">
          <input type="url" id="djset-url-input" placeholder="https://soundcloud.com/... or https://www.mixcloud.com/... or https://youtube.com/watch?v=..." />
          <select id="djset-fmt-select">
            <option value="mp3">MP3 320 kbps</option>
            <option value="m4a">M4A (AAC)</option>
            <option value="flac">FLAC Lossless</option>
            <option value="opus">Opus</option>
          </select>
          <button class="btn btn-primary" onclick="submitDjSetDownload()">&#11015; Download Set</button>
        </div>
        <details style="margin-top:10px;">
          <summary style="cursor:pointer;font-size:0.8rem;color:var(--text-muted);">Optional: paste tracklist / timestamps now (1001Tracklists, YouTube, SoundCloud)</summary>
          <textarea id="djset-manual-tl" rows="4" style="width:100%;margin-top:8px;" placeholder="00:00 Armin van Buuren - Shivers&#10;05:40 Above & Beyond - Sun & Moon&#10;11:15 Gareth Emery - Concrete Angel"></textarea>
        </details>
      </div>
      ${setsHtml}
    `;
    return;
  }

  if (tab === "subs") {
    const subsHtml = d.subscriptions.length
      ? `<div class="table-wrap">
          <table>
            <thead>
              <tr><th>Show / Artist</th><th>Platform</th><th>Format</th><th>Max Ep.</th><th>Episodes</th><th>Last Checked</th><th>Actions</th></tr>
            </thead>
            <tbody>
              ${d.subscriptions
                .map(
                  (sub) => `
                <tr>
                  <td>
                    <div style="font-weight:700;">${esc(sub.name)}</div>
                    <div class="muted" style="font-size:0.75rem;word-break:break-all;">${esc(sub.source_url)}</div>
                    ${sub.last_error ? `<div style="color:var(--danger);font-size:0.74rem;">${esc(sub.last_error)}</div>` : ""}
                  </td>
                  <td><span class="chip">${_platformLabel(sub.platform)}</span></td>
                  <td><span class="chip">${esc((sub.audio_format || "mp3").toUpperCase())}</span></td>
                  <td>${sub.max_episodes}</td>
                  <td>${sub.item_count}</td>
                  <td class="muted">${sub.last_checked_at ? new Date(sub.last_checked_at).toLocaleString() : "Never"}</td>
                  <td style="white-space:nowrap;">
                    <button class="btn btn-sm btn-primary" onclick="checkDjSubNow(${sub.id})">&#8635; Check Now</button>
                    <button class="btn btn-sm" onclick="removeDjSub(${sub.id})">Unfollow</button>
                  </td>
                </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>`
      : `<div class="empty-state">Not following any DJ feeds or radio shows yet. Follow a popular show below or add any SoundCloud / Mixcloud / YouTube channel URL.</div>`;

    container.innerHTML = `
      ${tabsHtml}
      <div class="card">
        <h3 style="margin-top:0;">&#10133; Follow Artist or Weekly Radio Show</h3>
        <div style="display:grid;grid-template-columns:1fr 1.6fr 120px 90px auto;gap:8px;align-items:center;">
          <input type="text" id="djsub-name" placeholder="Show / Artist name (e.g. ASOT)" />
          <input type="url" id="djsub-url" placeholder="https://soundcloud.com/artist/tracks or YouTube channel" />
          <select id="djsub-fmt">
            <option value="mp3">MP3 320</option>
            <option value="m4a">M4A</option>
            <option value="flac">FLAC</option>
            <option value="opus">Opus</option>
          </select>
          <input type="number" id="djsub-max" min="1" max="15" value="3" title="Max latest episodes per check" />
          <button class="btn btn-primary" onclick="submitDjSubscription()">+ Follow</button>
        </div>

        <div style="margin-top:14px;">
          <div class="muted" style="font-size:0.78rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;">Popular Radio Show Presets (1-Click Follow)</div>
          <div class="preset-grid">
            ${(d.presets || [])
              .map(
                (p, i) => `
              <div class="preset-card">
                <div style="min-width:0;">
                  <div style="font-weight:700;font-size:0.83rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(p.name)}">${esc(p.name)}</div>
                  <div class="muted" style="font-size:0.72rem;">${esc(p.genre)} • ${_platformLabel(p.platform)}</div>
                </div>
                <button class="btn btn-sm btn-primary" onclick="followRadioPreset(${i})">+ Follow</button>
              </div>`
              )
              .join("")}
          </div>
        </div>
      </div>

      <div class="card">
        <h3 style="margin-top:0;">Active Subscriptions (auto-checked every 6 hours)</h3>
        ${subsHtml}
      </div>
    `;
    return;
  }

  // Tab 3: Set Tracklist Inspector & Local FLAC Remake
  const res = _djSetsState.inspectResult;
  const resultHtml = res
    ? `
      <div class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px;">
          <div>
            <h3 style="margin:0;">${esc(res.set_title)}</h3>
            <div class="muted" style="font-size:0.82rem;margin-top:3px;">
              <strong>${res.owned_pct}%</strong> owned —
              <span style="color:#34d399;">${res.in_loose_count} in Loose Tracks</span> •
              <span style="color:#38bdf8;">${res.in_album_count} in Albums</span> •
              <span style="color:#fbbf24;">${res.missing_count} missing</span>
              ${res.id_count ? ` • ${res.id_count} IDs` : ""}
            </div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${
              res.remake_queue && res.remake_queue.length
                ? `<button class="btn btn-primary" onclick="playLocalFlacRemake()">&#127911; Play Local FLAC Remake (${res.remake_queue.length} tracks)</button>`
                : ""
            }
            ${
              res.missing_count > 0
                ? `<button class="btn" onclick="autoGrabMissingFromInspect()">&#9889; Auto-Grab Missing (Top 10)</button>`
                : ""
            }
          </div>
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th style="width:42px;">#</th>
                <th style="width:64px;">Time</th>
                <th>Track</th>
                <th>Local Status</th>
                <th>Audio / BPM / Key</th>
                <th style="width:170px;">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${(res.tracks || [])
                .map((tr, i) => {
                  const lt = tr.local_track;
                  const alb = tr.album_match;
                  let badge = `<span class="own-badge missing">Missing</span>`;
                  let info = `<span class="muted">—</span>`;
                  let acts = `<button class="btn btn-sm btn-primary" onclick="openQuickLooseSearchModal(${jsStr(tr.artist)}, ${jsStr(tr.title)})">&#128269; Grab &#8594; Loose</button>`;
                  if (tr.ownership === "loose" && lt) {
                    badge = `<span class="own-badge loose">&#10003; In Loose</span>`;
                    info = `${lt.format ? `<span class="chip">${esc(lt.format)}</span> ` : ""}${lt.bpm ? `<span class="chip">${Math.round(lt.bpm)} BPM</span> ` : ""}${lt.camelot_key ? `<span class="chip">${esc(lt.camelot_key)}</span>` : ""}`;
                    acts = `<button class="btn btn-sm btn-primary" onclick="playInspectLocalTrack(${i})">&#9654; Play</button> <button class="btn btn-sm" onclick="openArtistDiscographyModal(${jsStr(tr.artist)})" title="Artist Discography">&#127908;</button>`;
                  } else if (tr.ownership === "album" && alb) {
                    badge = `<span class="own-badge album">&#10003; Owned Album</span>`;
                    info = `<span class="muted" style="font-size:0.78rem;">${esc(alb.album_title)}</span>`;
                    acts = `<button class="btn btn-sm" onclick="openQuickLooseSearchModal(${jsStr(tr.artist)}, ${jsStr(tr.title)})">&#128269; Grab Loose</button>`;
                  } else if (tr.ownership === "id") {
                    badge = `<span class="own-badge id">ID</span>`;
                    acts = `<span class="muted">—</span>`;
                  }
                  return `
                    <tr>
                      <td class="muted">${tr.number}</td>
                      <td class="muted" style="font-family:monospace;">${typeof tr.start_sec === "number" ? _fmtDurationHms(tr.start_sec) : "—"}</td>
                      <td><strong>${esc(tr.artist)}</strong> — ${esc(tr.title)}</td>
                      <td>${badge}</td>
                      <td>${info}</td>
                      <td style="white-space:nowrap;">${acts}</td>
                    </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      </div>
    `
    : "";

  container.innerHTML = `
    ${tabsHtml}
    <div class="card">
      <h3 style="margin-top:0;">&#128203; Inspect Any DJ Set Tracklist &amp; Grab Missing Tracks</h3>
      <div class="muted" style="font-size:0.82rem;margin-bottom:10px;">
        Paste a tracklist from 1001Tracklists, SoundCloud, or YouTube (with or without timestamps) to instantly see which tracks you own locally, grab missing tracks straight into <strong>Loose Tracks</strong>, or launch a <strong>Local FLAC Remake</strong> in Auto-DJ mode!
      </div>
      <div style="display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap;align-items:center;">
        <input type="text" id="inspect-set-title" style="flex:1;min-width:220px;" value="${esc(_djSetsState.inspectTitle || "")}" placeholder="Set title (e.g. A State of Trance 1200)" />
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:0.8rem;cursor:pointer;">
          <input type="checkbox" id="inspect-train-brain" checked /> Train DJ Transition Brain
        </label>
        <button class="btn btn-primary" onclick="submitTracklistInspect()">&#128269; Inspect Tracklist</button>
      </div>
      <textarea id="inspect-raw-tl" rows="6" style="width:100%;" placeholder="00:00 Armin van Buuren - Shivers&#10;05:10 Ferry Corsten - Punk&#10;10:45 Tiesto - Adagio for Strings">${esc(_djSetsState.inspectRawText || "")}</textarea>
    </div>
    ${resultHtml}
  `;
}

function playInspectLocalTrack(idx) {
  const tr = _djSetsState.inspectResult?.tracks?.[idx];
  if (tr && tr.local_track) playSingleLocalTrack(tr.local_track);
}

async function submitDjSetDownload() {
  const url = (document.getElementById("djset-url-input")?.value || "").trim();
  const audio_format = document.getElementById("djset-fmt-select")?.value || "mp3";
  const manual_tracklist = document.getElementById("djset-manual-tl")?.value || "";
  if (!url) return toast("Paste a SoundCloud, Mixcloud, or YouTube URL first.", "error");
  try {
    await api("/api/dj-sets/download", {
      method: "POST",
      body: JSON.stringify({ url, audio_format, manual_tracklist }),
    });
    toast("⬇ DJ Set queued for download via yt-dlp!", "success");
    renderDjSetsView(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function retryDjSet(setId) {
  try {
    await api(`/api/dj-sets/${setId}/retry`, { method: "POST" });
    toast("Retrying DJ Set download...", "info");
    renderDjSetsView(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function inspectDownloadedSet(setId) {
  try {
    const res = await api(`/api/dj-sets/${setId}/inspect`);
    _djSetsState.inspectResult = res;
    _djSetsState.inspectTitle = res.set_title || "";
    _djSetsState.inspectSetId = setId;
    _djSetsState.inspectRawText = (res.tracks || [])
      .map((t) => `${typeof t.start_sec === "number" ? `[${_fmtDurationHms(t.start_sec)}] ` : ""}${t.artist} - ${t.title}`)
      .join("\n");
    _djSetsState.tab = "inspect";
    _paintDjSetsView();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function submitTracklistInspect() {
  const set_title = (document.getElementById("inspect-set-title")?.value || "Pasted DJ Set").trim();
  const raw_tracklist = (document.getElementById("inspect-raw-tl")?.value || "").trim();
  const train_brain = Boolean(document.getElementById("inspect-train-brain")?.checked);
  if (!raw_tracklist) return toast("Paste a tracklist first.", "error");
  _djSetsState.inspectTitle = set_title;
  _djSetsState.inspectRawText = raw_tracklist;
  try {
    const res = await api("/api/dj-sets/inspect-tracklist", {
      method: "POST",
      body: JSON.stringify({ set_title, raw_tracklist, train_brain }),
    });
    _djSetsState.inspectResult = res;
    if (res.brain_result) {
      toast(`🧠 Tracklist inspected (${res.owned_pct}% owned) & Transition Brain updated!`, "success");
    }
    _paintDjSetsView();
  } catch (err) {
    toast(err.message, "error");
  }
}

function openEditDjSetTracklistModal(setId) {
  const item = (_djSetsState.data?.sets || []).find((s) => s.id === setId);
  if (!item) return;
  const prefill = (item.tracks || [])
    .map((t) => `${typeof t.start_sec === "number" ? `${_fmtDurationHms(t.start_sec)} ` : ""}${t.artist} - ${t.title}`)
    .join("\n");
  openModal(
    `✏ Tracklist & Auto-.cue — ${item.title}`,
    "Paste timestamps or a 1001Tracklists tracklist. Deckarr regenerates the .cue chapter sheet and trains the DJ Transition Brain.",
    `<textarea id="modal-djset-tl" rows="12" style="width:100%;" placeholder="00:00 Artist - Title&#10;05:30 Artist 2 - Title 2">${esc(prefill)}</textarea>`,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="saveModalDjSetTracklist(${setId})">Save Tracklist &amp; Generate .cue</button>
    `
  );
}

async function saveModalDjSetTracklist(setId) {
  const raw_tracklist = (document.getElementById("modal-djset-tl")?.value || "").trim();
  if (!raw_tracklist) return toast("Tracklist cannot be empty.", "error");
  try {
    const res = await api(`/api/dj-sets/${setId}/tracklist`, {
      method: "POST",
      body: JSON.stringify({ raw_tracklist }),
    });
    closeModal();
    toast(`Saved ${res.tracks_parsed} tracks${res.cue_written ? " + updated .cue chapters" : ""}!`, "success");
    renderDjSetsView(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

function confirmDeleteDjSet(setId) {
  const item = (_djSetsState.data?.sets || []).find((s) => s.id === setId);
  if (!item) return;
  openModal(
    "Delete DJ Set",
    item.title,
    `
      <p>Remove <strong>${esc(item.title)}</strong> from Deckarr's DJ Sets list?</p>
      ${
        item.audio_exists
          ? `<label style="display:flex;align-items:center;gap:8px;margin-top:10px;color:var(--danger);cursor:pointer;">
               <input type="checkbox" id="chk-delete-djset-files" />
               Also permanently delete the downloaded audio, cover &amp; .cue files from disk
             </label>`
          : ""
      }
    `,
    `
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-danger" onclick="executeDeleteDjSet(${setId})">Delete</button>
    `
  );
}

async function executeDeleteDjSet(setId) {
  const delFiles = Boolean(document.getElementById("chk-delete-djset-files")?.checked);
  try {
    await api(`/api/dj-sets/${setId}?delete_files=${delFiles ? "true" : "false"}`, { method: "DELETE" });
    closeModal();
    toast(delFiles ? "DJ Set and disk files deleted." : "DJ Set removed from list (files kept on disk).", "success");
    renderDjSetsView(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function submitDjSubscription() {
  const name = (document.getElementById("djsub-name")?.value || "").trim();
  const source_url = (document.getElementById("djsub-url")?.value || "").trim();
  const audio_format = document.getElementById("djsub-fmt")?.value || "mp3";
  const max_episodes = parseInt(document.getElementById("djsub-max")?.value || "3", 10) || 3;
  if (!name || !source_url) return toast("Fill in both name and feed URL.", "error");
  try {
    const res = await api("/api/dj-sets/subscriptions", {
      method: "POST",
      body: JSON.stringify({ name, source_url, audio_format, max_episodes, auto_download: true, check_now: true }),
    });
    const q = res.check?.queued_new || 0;
    toast(`Following '${name}'${q > 0 ? ` — queued ${q} latest episode(s)!` : "!"}`, "success");
    renderDjSetsView(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function followRadioPreset(idx) {
  const p = _djSetsState.data?.presets?.[idx];
  if (!p) return;
  try {
    const res = await api("/api/dj-sets/subscriptions", {
      method: "POST",
      body: JSON.stringify({
        name: p.name,
        source_url: p.source_url,
        audio_format: p.audio_format || "mp3",
        max_episodes: 3,
        auto_download: true,
        check_now: true,
      }),
    });
    const q = res.check?.queued_new || 0;
    toast(`Following ${p.name}${q > 0 ? ` — queued ${q} new episode(s)!` : "!"}`, "success");
    renderDjSetsView(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function checkDjSubNow(subId) {
  toast("Checking feed for new episodes...", "info");
  try {
    const res = await api(`/api/dj-sets/subscriptions/${subId}/check`, { method: "POST" });
    toast(`Checked feed: ${res.discovered} found, ${res.queued_new} new queued.`, res.queued_new > 0 ? "success" : "info");
    renderDjSetsView(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function removeDjSub(subId) {
  try {
    await api(`/api/dj-sets/subscriptions/${subId}`, { method: "DELETE" });
    toast("Subscription removed (downloaded sets kept).", "info");
    renderDjSetsView(true);
  } catch (err) {
    toast(err.message, "error");
  }
}

/* --- Electronic Charts & Discover --- */

async function renderElectronicChartsView(forceRefresh = false) {
  _clearDjSetsPoll();
  setHeader(
    "Electronic Charts & Discover",
    "Genre-focused electronic charts with live local ownership checks and 1-click Loose Tracks downloads.",
    `<button class="btn btn-sm" onclick="renderElectronicChartsView(true)">&#8635; Refresh Charts</button>`
  );

  const container = document.getElementById("view-container");
  _chartsState.loading = true;
  container.innerHTML = `<div class="loading-state">Loading electronic charts &amp; checking local ownership...</div>`;

  try {
    const qs = new URLSearchParams({
      genre: _chartsState.genre,
      refresh: forceRefresh ? "true" : "false",
    });
    _chartsState.data = await api(`/api/charts?${qs.toString()}`);
  } catch (err) {
    container.innerHTML = `<div class="empty-state">Failed loading charts: ${esc(err.message)}</div>`;
    return;
  } finally {
    _chartsState.loading = false;
  }

  _paintElectronicCharts();
}

function selectChartGenre(genreId) {
  _chartsState.genre = genreId;
  renderElectronicChartsView(false);
}

function setChartOwnershipFilter(f) {
  _chartsState.filter = f;
  _paintElectronicCharts();
}

function playChartLocalTrack(rank) {
  const tr = (_chartsState.data?.tracks || []).find((t) => t.rank === rank);
  if (tr && tr.local_track) playSingleLocalTrack(tr.local_track);
}

async function autoGrabTopMissingCharts() {
  const missing = (_chartsState.data?.tracks || []).filter((t) => t.ownership === "missing").slice(0, 5);
  if (!missing.length) return toast("You already own all visible chart tracks!", "info");
  toast(`⚡ Auto-searching Soulseek/Prowlarr for top ${missing.length} missing chart tracks...`, "info");
  try {
    const out = await api("/api/dj-sets/grab-missing", {
      method: "POST",
      body: JSON.stringify({
        tracks: missing.map((t) => ({ artist: t.artist, title: t.title })),
      }),
    });
    toast(`⚡ Queued ${out.grabbed_count}/${out.requested} chart tracks → Loose Tracks!`, out.grabbed_count > 0 ? "success" : "info");
    refreshSystemStatus();
  } catch (err) {
    toast(err.message, "error");
  }
}

function _paintElectronicCharts() {
  const container = document.getElementById("view-container");
  const d = _chartsState.data;
  if (!d) return;

  const filtered = (d.tracks || []).filter((t) => {
    if (_chartsState.filter === "missing") return t.ownership === "missing";
    if (_chartsState.filter === "owned") return t.ownership === "loose" || t.ownership === "album";
    return true;
  });

  const genreBtns = (d.genres || [])
    .map(
      (g) => `
      <button class="djset-tab ${g.id === d.genre.id ? "active" : ""}" onclick="selectChartGenre(${jsStr(g.id)})">
        ${esc(g.icon)} ${esc(g.name)}
      </button>`
    )
    .join("");

  container.innerHTML = `
    <div class="chart-genre-bar">${genreBtns}</div>
    <div class="card">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px;">
        <div>
          <h3 style="margin:0;">${esc(d.genre.icon)} ${esc(d.genre.name)} — Top ${d.total}</h3>
          <div class="muted" style="font-size:0.82rem;margin-top:2px;">
            ${esc(d.genre.subtitle)} •
            <span style="color:#34d399;">${d.owned_count} owned</span> •
            <span style="color:#fbbf24;">${d.missing_count} missing</span>
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <button class="btn btn-sm ${_chartsState.filter === "all" ? "btn-primary" : ""}" onclick="setChartOwnershipFilter('all')">All (${d.total})</button>
          <button class="btn btn-sm ${_chartsState.filter === "missing" ? "btn-primary" : ""}" onclick="setChartOwnershipFilter('missing')">Missing (${d.missing_count})</button>
          <button class="btn btn-sm ${_chartsState.filter === "owned" ? "btn-primary" : ""}" onclick="setChartOwnershipFilter('owned')">Owned (${d.owned_count})</button>
          ${d.missing_count > 0 ? `<button class="btn btn-sm" onclick="autoGrabTopMissingCharts()">&#9889; Auto-Grab Top 5 Missing</button>` : ""}
        </div>
      </div>

      ${
        filtered.length
          ? `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th style="width:42px;">#</th>
                    <th>Track</th>
                    <th>Release / Label</th>
                    <th>Source</th>
                    <th>Library Status</th>
                    <th style="width:185px;">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${filtered
                    .map((t) => {
                      const lt = t.local_track;
                      const alb = t.album_match;
                      const cover = t.cover_url
                        ? `<img class="chart-cover" src="${esc(t.cover_url)}" alt="" loading="lazy" onerror="this.style.display='none'" />`
                        : `<div class="chart-cover" style="display:flex;align-items:center;justify-content:center;">&#127925;</div>`;
                      let badge = `<span class="own-badge missing">Missing</span>`;
                      let acts = `<button class="btn btn-sm btn-primary" onclick="openQuickLooseSearchModal(${jsStr(t.artist)}, ${jsStr(t.title)})">&#128269; Grab &#8594; Loose</button> <button class="btn btn-sm" onclick="openArtistDiscographyModal(${jsStr(t.artist)})" title="Browse Artist Discography">&#127908;</button>`;
                      if (t.ownership === "loose" && lt) {
                        badge = `<span class="own-badge loose">&#10003; In Loose${lt.format ? ` (${esc(lt.format)})` : ""}</span>`;
                        acts = `<button class="btn btn-sm btn-primary" onclick="playChartLocalTrack(${t.rank})">&#9654; Play</button> <button class="btn btn-sm" onclick="openArtistDiscographyModal(${jsStr(t.artist)})" title="Browse Artist Discography">&#127908;</button>`;
                      } else if (t.ownership === "album" && alb) {
                        badge = `<span class="own-badge album">&#10003; In Album</span>`;
                        acts = `<button class="btn btn-sm" onclick="openQuickLooseSearchModal(${jsStr(t.artist)}, ${jsStr(t.title)})">&#128269; Grab Loose</button> <button class="btn btn-sm" onclick="openArtistDiscographyModal(${jsStr(t.artist)})">&#127908;</button>`;
                      }
                      return `
                        <tr>
                          <td class="muted" style="font-weight:700;">#${t.rank}</td>
                          <td>
                            <div style="display:flex;align-items:center;gap:10px;">
                              ${cover}
                              <div>
                                <div style="font-weight:700;">${esc(t.title)}</div>
                                <div class="muted" style="font-size:0.79rem;"><a href="#" onclick="event.preventDefault();openArtistDiscographyModal(${jsStr(t.artist)})" style="color:var(--accent);text-decoration:none;">${esc(t.artist)}</a></div>
                              </div>
                            </div>
                          </td>
                          <td class="muted">${esc(t.album || "—")}${t.year ? ` (${t.year})` : ""}</td>
                          <td><span class="chip">${esc(t.source)}</span></td>
                          <td>${badge}</td>
                          <td style="white-space:nowrap;">${acts}</td>
                        </tr>`;
                    })
                    .join("")}
                </tbody>
              </table>
            </div>`
          : `<div class="empty-state">No tracks match this filter.</div>`
      }
    </div>
  `;
}

/* ============================================================================
   Local Party Sessions & Phone Remote Host (Radio / Jukebox / Session)
   + Fullscreen Interactive Player Skins & Club Visualizers Adapter
   ============================================================================ */

const _partyHost = {
  code: "",
  hostToken: "",
  mode: "jukebox",
  shareUrl: "",
  qrUrl: "",
  guestCount: 0,
  ws: null,
  pushTimer: null,
};

function _buildWebHostSessionState() {
  const tr = playerState.queue[playerState.index] || null;
  const audio = _getAudioEl();
  const upNext = playerState.queue.slice(playerState.index + 1, playerState.index + 16).map((t, off) => ({
    label: t.label || `${t.artist || ""} — ${t.title || ""}`,
    bpm: t.bpm || null,
    camelot_key: t.camelot_key || "",
    match_reason: t.match_reason || "",
    queue_index: playerState.index + 1 + off,
  }));
  const coverUrl = tr
    ? (tr.cover_url || (tr.file_path ? `/api/audio/artwork?path=${encodeURIComponent(tr.file_path)}` : ""))
    : "";
  return {
    playing: Boolean(audio && !audio.paused && audio.src),
    position_sec: audio ? Number(audio.currentTime) || 0 : 0,
    duration_sec: audio && Number.isFinite(audio.duration) ? audio.duration : 0,
    title: tr ? (tr.title || tr.label || "") : "Geen track actief",
    artist: tr ? (tr.artist || "") : "",
    label: tr ? (tr.label || "") : "",
    cover_url: coverUrl,
    bpm: playerState.bpm || tr?.bpm || null,
    camelot_key: playerState.camelotKey || tr?.camelot_key || "",
    energy_score: playerState.energyScore ?? tr?.energy_score ?? null,
    volume: window.CompilarrEngine ? window.CompilarrEngine.settings.volume : (audio ? audio.volume : 0.9),
    transition_status: document.getElementById("player-mix-status")?.textContent || "",
    up_next: upNext,
  };
}

function _pushPartyHostStateNow() {
  if (!_partyHost.ws || _partyHost.ws.readyState !== WebSocket.OPEN) return;
  try {
    _partyHost.ws.send(JSON.stringify({ kind: "state_update", state: _buildWebHostSessionState() }));
  } catch (_) {}
}

function _updatePartyPillBadge() {
  const btn = document.getElementById("player-party-btn");
  if (!btn) return;
  if (_partyHost.code) {
    btn.classList.add("active");
    btn.innerHTML = `&#128225; ${_partyHost.code} (${_partyHost.guestCount})`;
  } else {
    btn.classList.remove("active");
    btn.innerHTML = `&#128225; Party`;
  }
}

function _connectWebPartyHostWs() {
  if (!_partyHost.code || !_partyHost.hostToken) return;
  if (_partyHost.ws) {
    try { _partyHost.ws.close(); } catch (_) {}
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws/sessions/${_partyHost.code}?role=host&token=${encodeURIComponent(_partyHost.hostToken)}`);
  _partyHost.ws = ws;

  ws.onopen = () => {
    _pushPartyHostStateNow();
    if (_partyHost.pushTimer) clearInterval(_partyHost.pushTimer);
    _partyHost.pushTimer = setInterval(_pushPartyHostStateNow, 1000);
  };
  ws.onmessage = async (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.kind === "session_state" && msg.session) {
        _partyHost.guestCount = msg.session.guest_count || 0;
        _partyHost.mode = msg.session.mode || _partyHost.mode;
        _updatePartyPillBadge();
        const cntEl = document.getElementById("party-guest-count");
        if (cntEl) cntEl.textContent = String(_partyHost.guestCount);
      } else if (msg.kind === "host_command") {
        await _handleWebPartyCommand(msg);
      }
    } catch (_) {}
  };
  ws.onclose = () => {
    if (_partyHost.pushTimer) {
      clearInterval(_partyHost.pushTimer);
      _partyHost.pushTimer = null;
    }
    if (_partyHost.code) {
      setTimeout(_connectWebPartyHostWs, 2500);
    }
  };
}

async function _handleWebPartyCommand(msg) {
  const cmd = msg.command;
  const audio = _getAudioEl();
  if (cmd === "jukebox_add" && msg.track && msg.track.file_path) {
    const slot = Math.max(0, Number(msg.fair_slot) || 0);
    const insertAt = Math.min(playerState.queue.length, Math.max(0, playerState.index + 1 + slot));
    if (!playerState.queue.length || playerState.index < 0) {
      playerState.queue = [msg.track];
      playerState.index = 0;
      await _loadCurrentQueueTrack();
    } else {
      playerState.queue.splice(insertAt, 0, msg.track);
      if (insertAt === playerState.index + 1 && window.CompilarrEngine) {
        window.CompilarrEngine.invalidateStandbyPreload?.();
      }
      updatePlayerQueueButton();
      if (playerState.queueDrawerOpen) renderQueueDrawer();
    }
    toast(`🎉 ${msg.guest_name || "Guest"} requested: ${msg.track.label}`, "success");
    if (_partyHost.ws && _partyHost.ws.readyState === WebSocket.OPEN && msg.request_id) {
      _partyHost.ws.send(JSON.stringify({ kind: "request_dispatched", request_id: msg.request_id }));
    }
    _pushPartyHostStateNow();
    return;
  }

  if (cmd === "toggle") document.getElementById("player-play-btn")?.click();
  else if (cmd === "play" && audio && audio.paused) document.getElementById("player-play-btn")?.click();
  else if (cmd === "pause" && audio && !audio.paused) document.getElementById("player-play-btn")?.click();
  else if (cmd === "next") document.getElementById("player-next-btn")?.click();
  else if (cmd === "prev") document.getElementById("player-prev-btn")?.click();
  else if (cmd === "mix_now") triggerDjMixNow();
  else if (cmd === "seek" && typeof msg.value === "number" && audio) {
    audio.currentTime = Math.max(0, Math.min(audio.duration || 0, msg.value));
  } else if (cmd === "volume" && typeof msg.value === "number") {
    const sl = document.getElementById("player-volume");
    if (sl) {
      sl.value = String(Math.max(0, Math.min(1, msg.value)));
      sl.dispatchEvent(new Event("input"));
    }
  } else if (cmd === "play_queue_idx" && typeof msg.value === "number") {
    if (msg.value >= 0 && msg.value < playerState.queue.length) {
      playerState.index = msg.value;
      await _loadCurrentQueueTrack();
    }
  }
  setTimeout(_pushPartyHostStateNow, 150);
}

async function startWebPartySession(mode = "jukebox") {
  try {
    const res = await api("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ host_name: "Deckarr Web Player", mode }),
    });
    _partyHost.code = res.code;
    _partyHost.hostToken = res.host_token;
    _partyHost.mode = res.mode;
    _partyHost.shareUrl = res.share_url;
    _partyHost.qrUrl = res.qr_url;
    _partyHost.guestCount = 0;
    _updatePartyPillBadge();
    _connectWebPartyHostWs();
    toast(`📡 Party Session ${res.code} started (${res.mode})!`, "success");
    openPartySessionModal();
  } catch (err) {
    toast(`Could not start session: ${err.message}`, "error");
  }
}

async function setWebPartyMode(mode) {
  if (!_partyHost.code) return;
  try {
    await api(`/api/sessions/${_partyHost.code}/mode`, {
      method: "PUT",
      body: JSON.stringify({ host_token: _partyHost.hostToken, mode }),
    });
    _partyHost.mode = mode;
    toast(`Session mode switched to ${mode.toUpperCase()}`, "success");
    openPartySessionModal();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function endWebPartySession() {
  if (!_partyHost.code) return;
  const code = _partyHost.code;
  const tok = _partyHost.hostToken;
  _partyHost.code = "";
  _partyHost.hostToken = "";
  if (_partyHost.pushTimer) clearInterval(_partyHost.pushTimer);
  if (_partyHost.ws) {
    try { _partyHost.ws.close(); } catch (_) {}
    _partyHost.ws = null;
  }
  _updatePartyPillBadge();
  await api(`/api/sessions/${code}?host_token=${encodeURIComponent(tok)}`, { method: "DELETE" }).catch(() => {});
  closeModal();
  toast("Party Session ended.", "info");
}

function openPartySessionModal() {
  if (!_partyHost.code) {
    openModal(
      "📡 Local Party Session & Phone Remote",
      "Share your live Deckarr playback over LAN via QR code — Radio, Fair Jukebox, or full Phone Remote.",
      `
        <div class="preset-grid">
          <div class="preset-card" style="flex-direction:column;align-items:stretch;">
            <div>
              <strong>&#128251; Radio Mode</strong>
              <div class="muted" style="font-size:0.78rem;margin-top:3px;">Guests see Now Playing &amp; Up Next on their phone or TV (read-only).</div>
            </div>
            <button class="btn btn-primary btn-sm" onclick="startWebPartySession('radio')">Start Radio</button>
          </div>
          <div class="preset-card" style="flex-direction:column;align-items:stretch;">
            <div>
              <strong>&#127925; Jukebox Mode</strong>
              <div class="muted" style="font-size:0.78rem;margin-top:3px;">Guests search &amp; request tracks in fair round-robin turns — Auto-DJ mixes them!</div>
            </div>
            <button class="btn btn-primary btn-sm" onclick="startWebPartySession('jukebox')">Start Jukebox</button>
          </div>
          <div class="preset-card" style="flex-direction:column;align-items:stretch;">
            <div>
              <strong>&#128241; Session / Remote</strong>
              <div class="muted" style="font-size:0.78rem;margin-top:3px;">Full playback, Mix Now, seek, volume &amp; queue control from your phone.</div>
            </div>
            <button class="btn btn-primary btn-sm" onclick="startWebPartySession('session')">Start Phone Remote</button>
          </div>
        </div>
      `,
      `<button class="btn" onclick="closeModal()">Close</button>`
    );
    return;
  }

  openModal(
    `📡 Active Session — Room ${_partyHost.code}`,
    `Scan with any phone on your Wi-Fi • Connected guests: ${_partyHost.guestCount}`,
    `
      <div style="display:flex;gap:18px;align-items:center;flex-wrap:wrap;justify-content:center;">
        <img src="${esc(_partyHost.qrUrl)}" alt="Session QR" style="width:190px;height:190px;border-radius:12px;background:#fff;padding:6px;" />
        <div style="flex:1;min-width:220px;display:flex;flex-direction:column;gap:10px;">
          <div>
            <div class="muted" style="font-size:0.76rem;">Share URL</div>
            <div style="display:flex;gap:6px;margin-top:4px;">
              <input type="text" readonly value="${esc(_partyHost.shareUrl)}" style="flex:1;" onclick="this.select()" />
              <button class="btn btn-sm" onclick="navigator.clipboard?.writeText(${jsStr(_partyHost.shareUrl)});toast('Link copied!','success')">Copy</button>
            </div>
          </div>
          <div>
            <div class="muted" style="font-size:0.76rem;margin-bottom:5px;">Guest Permissions (Live Switch)</div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-sm ${_partyHost.mode === "radio" ? "btn-primary" : ""}" onclick="setWebPartyMode('radio')">&#128251; Radio</button>
              <button class="btn btn-sm ${_partyHost.mode === "jukebox" ? "btn-primary" : ""}" onclick="setWebPartyMode('jukebox')">&#127925; Jukebox</button>
              <button class="btn btn-sm ${_partyHost.mode === "session" ? "btn-primary" : ""}" onclick="setWebPartyMode('session')">&#128241; Session Remote</button>
            </div>
          </div>
          <div class="muted" style="font-size:0.8rem;">Connected guests: <strong id="party-guest-count">${_partyHost.guestCount}</strong></div>
        </div>
      </div>
    `,
    `
      <button class="btn btn-danger" onclick="endWebPartySession()">End Session</button>
      <button class="btn" onclick="closeModal()">Keep Running in Background</button>
    `
  );
}

// Initialize Fullscreen Interactive Player Skins & Club Visualizers on Web UI
let _webVisFreqBuf = null;
let _webVisTimeBuf = null;
if (window.DeckarrVisualizer) {
  window.DeckarrVisualizer.init({
    toast,
    getNowPlaying() {
      const tr = playerState.queue[playerState.index] || null;
      const audio = _getAudioEl();
      const coverUrl = tr
        ? (tr.cover_url || (tr.file_path ? `/api/audio/artwork?path=${encodeURIComponent(tr.file_path)}` : ""))
        : "";
      return {
        title: tr ? (tr.title || tr.label || "") : "Geen track actief",
        artist: tr ? (tr.artist || "") : "",
        coverUrl,
        bpm: playerState.bpm || tr?.bpm || null,
        camelotKey: playerState.camelotKey || tr?.camelot_key || "",
        energyScore: playerState.energyScore ?? tr?.energy_score ?? null,
        playing: Boolean(audio && !audio.paused && audio.src),
        positionSec: audio ? Number(audio.currentTime) || 0 : 0,
        durationSec: audio && Number.isFinite(audio.duration) ? audio.duration : 0,
      };
    },
    getAudioData() {
      const an = window.CompilarrEngine?.analyser;
      if (!an) return {};
      if (!_webVisFreqBuf || _webVisFreqBuf.length !== an.frequencyBinCount) {
        _webVisFreqBuf = new Uint8Array(an.frequencyBinCount);
        _webVisTimeBuf = new Uint8Array(an.fftSize);
      }
      an.getByteFrequencyData(_webVisFreqBuf);
      an.getByteTimeDomainData(_webVisTimeBuf);
      let sumSq = 0;
      for (let i = 0; i < _webVisTimeBuf.length; i++) {
        const v = (_webVisTimeBuf[i] - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.min(1, Math.sqrt(sumSq / _webVisTimeBuf.length) * 2.5);
      let bass = 0;
      for (let i = 0; i < 8; i++) bass += _webVisFreqBuf[i] / 255;
      bass /= 8;
      return { levelL: rms, levelR: Math.min(1, rms * 0.97 + bass * 0.05), bass, bins: _webVisFreqBuf };
    },
    togglePlay() {
      document.getElementById("player-play-btn")?.click();
    },
    seek(sec) {
      const audio = _getAudioEl();
      if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.max(0, Math.min(audio.duration, sec));
      }
    },
    next() {
      document.getElementById("player-next-btn")?.click();
    },
    prev() {
      document.getElementById("player-prev-btn")?.click();
    },
    mixNow() {
      triggerDjMixNow();
    },
  });
}

/* --- Boot --- */

document.getElementById("nav-menu").addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-item");
  if (!btn) return;
  navigate(btn.dataset.view);
});

document.getElementById("modal-close").addEventListener("click", closeModal);
document.getElementById("modal-backdrop").addEventListener("click", (e) => {
  if (e.target.id === "modal-backdrop") closeModal();
});

document.getElementById("audio-bar-close").addEventListener("click", () => {
  if (window.CompilarrEngine) {
    window.CompilarrEngine.stopAll();
  } else {
    const player = document.getElementById("audio-player");
    player.pause();
    player.src = "";
  }
  toggleDspDrawer(false);
  toggleQueueDrawer(false);
  updateDualDeckTransitionUI(null);
  document.getElementById("audio-bar").classList.add("hidden");
  _syncMediaSessionPlaybackState();
});

window.addEventListener("hashchange", () => {
  if (_suppressHashChange) return;
  const route = _parseRouteFromHash();
  navigate(route.view, { ...route.opts, skipHashSync: true });
});

renderSidebarThemeSwitcher();
initWaveformPlayerEvents();
const _initialRoute = _parseRouteFromHash();
navigate(_initialRoute.view, _initialRoute.opts);
api("/api/releases/tracklists/job")
  .then((st) => {
    if (st && st.running) {
      _wasTracklistJobRunning = true;
      updateTracklistJobBanner(st);
      ensureTracklistJobPolling();
    }
  })
  .catch(() => {});
