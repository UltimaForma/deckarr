/* Deckarr Desktop Player — Frontend Controller talking to Native Rust WASAPI Audio Engine & TrueNAS Deckarr Server */

(function () {
  const tauri = window.__TAURI__;
  const invoke = tauri && tauri.core ? tauri.core.invoke : null;
  const listen = tauri && tauri.event ? tauri.event.listen : null;

  const EQ_LABELS = ["32", "64", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
  const EQ_PRESETS = {
    flat: { name: "Flat (Reference)", preamp: 0, gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    trance: { name: "Trance Clarity", preamp: -3.0, gains: [2.5, 3.0, 1.5, 0, -0.5, 0.5, 1.5, 2.5, 3.0, 2.0] },
    club: { name: "Club Sub-Bass", preamp: -4.5, gains: [4.5, 4.0, 2.0, 0.5, -1.0, 0, 1.0, 1.5, 2.0, 1.0] },
    vinyl: { name: "Warm Vinyl", preamp: -2.5, gains: [1.5, 2.5, 2.0, 1.0, 0.5, 0, -0.5, -1.0, -1.5, -2.5] },
    vocal: { name: "Vocal Lift", preamp: -2.5, gains: [0, 0.5, 0, -1.0, 1.0, 2.5, 3.0, 2.0, 1.0, 0.5] },
    night: { name: "Late Night", preamp: -3.0, gains: [3.0, 2.0, 0, -1.5, -1.5, -0.5, 0.5, 1.5, 2.5, 2.0] },
  };

  const THEMES = [
    { id: "asot", name: "A State of Trance", sub: "Deep Navy + Cyan" },
    { id: "isos", name: "In Search of Sunrise", sub: "Ibiza Purple + Gold" },
    { id: "magik", name: "Magik (Black Hole)", sub: "Royal Violet + Sky" },
    { id: "anjuna", name: "Anjunadeep", sub: "Deep Ocean Teal" },
    { id: "plexamp", name: "Plexamp Gold", sub: "Dark Charcoal + Amber" },
    { id: "oled", name: "Pure OLED", sub: "True Black + Cyan" },
  ];

  const LS_SERVER = "deckarr_desktop_server_url";
  const LS_THEME = "deckarr_desktop_theme";
  const LS_AUDIO = "deckarr_desktop_audio_settings";
  const LS_SET_ARC = "deckarr_desktop_set_arc";

  const appState = {
    serverUrl: (localStorage.getItem(LS_SERVER) || "").replace(/\/+$/, ""),
    serverConnected: false,
    serverVersion: "",
    activeView: "artist",
    selectedSeriesId: null,
    seriesList: [],
    looseTracks: [],
    djSets: [],
    looseLoaded: false,
    looseLoading: false,
    looseError: "",
    searchQuery: "",
    looseBpmMin: "",
    looseBpmMax: "",
    looseKey: "",
    looseEnergy: "",
    smartCrates: [],
    smartCratesLoaded: false,
    activeSmartCrateId: null,
    setArc: localStorage.getItem(LS_SET_ARC) || "auto",
    devices: [],
    midiDevices: [],
    midiStatus: null,
    midiProfiles: [],
    midiBrowseIdx: 0,
    cacheOverview: null,
    offlineSearch: "",
    offlineFilter: "all",
    pinPollTimer: null,
    partyHost: { code: "", hostToken: "", mode: "session", shareUrl: "", qrUrl: "", guestCount: 0, ws: null, pushTimer: null },
    audioSettings: null,
    engineSnap: null,
    queue: [],
    queueIndex: -1,
    activeAnalysis: null,
    djSuggestions: [],
    djSuggestionsSeedKey: "",
    djSuggestionsLoading: false,
    djSuggestAnchor: "current",
    hoverRatio: null,
    requestSeq: 0,
    lastMediaPush: 0,
  };

  function energyClass(score) {
    const n = Number(score);
    if (!Number.isFinite(n) || n <= 0) return "";
    if (n <= 3) return "e-low";
    if (n <= 5) return "e-warm";
    if (n <= 7) return "e-mid";
    if (n <= 9) return "e-high";
    return "e-max";
  }

  function renderEnergyBadge(score) {
    const n = Number(score);
    if (!Number.isFinite(n) || n < 1 || n > 10) return "";
    return `<span class="badge ${energyClass(n)}" title="Energy ${n}/10">&#9889; E${n}</span>`;
  }

  function setDesktopSetArc(arc) {
    appState.setArc = arc || "auto";
    try { localStorage.setItem(LS_SET_ARC, appState.setArc); } catch (_) {}
    appState.djSuggestionsSeedKey = "";
    if (appState.activeView === "queue") {
      renderCurrentView();
      refreshDesktopDjSuggestions(false);
    }
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? "0" : ""}${r}`;
  }

  function toast(msg, kind = "info") {
    const host = document.getElementById("toast-container");
    if (!host) return;
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function serverAbsUrl(path) {
    if (!path) return "";
    if (/^https?:\/\//i.test(path)) return path;
    if (!appState.serverUrl) return path;
    return `${appState.serverUrl}${path.startsWith("/") ? "" : "/"}${path}`;
  }

  async function api(path, opts = {}) {
    if (!appState.serverUrl) throw new Error("Geen Deckarr-server geconfigureerd");
    const url = serverAbsUrl(path);
    const method = (opts.method || "GET").toUpperCase();
    const body = opts.body ? (typeof opts.body === "string" ? JSON.parse(opts.body) : opts.body) : null;

    if (invoke) {
      return await invoke("api_request", { req: { url, method, body } });
    }
    const resp = await fetch(url, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  }

  function loadSavedAudioSettings() {
    try {
      const raw = localStorage.getItem(LS_AUDIO);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function saveAudioSettingsLocal(s) {
    try {
      localStorage.setItem(LS_AUDIO, JSON.stringify(s));
    } catch (_) {}
  }

  async function syncAudioSettings(patch) {
    if (!appState.audioSettings) return;
    const next = { ...appState.audioSettings, ...patch };
    appState.audioSettings = next;
    saveAudioSettingsLocal(next);
    updateModePill();
    if (invoke) {
      try {
        const out = await invoke("update_audio_settings", { settings: next });
        if (out && out.warning) toast(out.warning, "info");
      } catch (err) {
        toast(`Audio-instelling fout: ${err}`, "error");
      }
    }
  }

  function updateModePill() {
    const pill = document.getElementById("btn-mode-pill");
    const s = appState.audioSettings;
    if (!pill || !s) return;
    const map = {
      direct: "Direct",
      gapless: "Gapless",
      crossfade: `Crossfade ${Math.round(s.crossfade_sec || 8)}s`,
      automix: "🎛 DJ Automix",
    };
    pill.textContent = map[s.mode] || "Gapless";
  }

  async function refreshDevices() {
    if (!invoke) return;
    try {
      appState.devices = await invoke("list_audio_devices");
    } catch (err) {
      console.warn("list_audio_devices failed:", err);
    }
  }

  async function refreshMidiState() {
    if (!invoke) return;
    try {
      const [devs, status, profiles] = await Promise.all([
        invoke("list_midi_devices").catch(() => []),
        invoke("get_midi_status").catch(() => null),
        invoke("list_midi_profiles").catch(() => []),
      ]);
      appState.midiDevices = Array.isArray(devs) ? devs : [];
      appState.midiStatus = status;
      appState.midiProfiles = Array.isArray(profiles) ? profiles : [];
      if (window.DeckarrDJ && status) window.DeckarrDJ.setMidiStatus(status);
    } catch (_) {}
  }

  async function loadTrackIntoDeck(deckIdx, rawTrack) {
    if (!rawTrack || !rawTrack.file_path || !invoke) return;
    const track = rawTrack.label ? rawTrack : mapLooseToQueueItem(rawTrack);
    if (window.DeckarrDJ && !window.DeckarrDJ.isOpen()) {
      window.DeckarrDJ.setOpen(true);
    }
    const streamUrl = serverAbsUrl(`/api/audio/preview?path=${encodeURIComponent(track.file_path)}`);
    const meta = buildTrackMeta(track, -1);

    if (window.DeckarrDJ) {
      window.DeckarrDJ.setDeckAnalysis(deckIdx, track, {
        peaks: makePlaceholderWave(480),
        segments: [],
        downbeats: track.downbeats || [],
        mix_in_sec: track.mix_in_sec ?? null,
        mix_out_sec: track.mix_out_sec ?? null,
        bpm: track.bpm ?? null,
        camelot_key: track.camelot_key || "",
        is_mixed_album: Boolean(track.is_mixed_album),
      });
    }

    try {
      await invoke("dj_load_deck", { deckIdx, url: streamUrl, meta });
      toast(`Deck ${deckIdx === 0 ? "A" : "B"} geladen: ${track.label || track.title}`, "success");
    } catch (err) {
      toast(`Kon Deck ${deckIdx === 0 ? "A" : "B"} niet laden: ${err}`, "error");
      return;
    }

    fetchOrLoadCachedAnalysis(track.file_path, deckIdx)
      .then((data) => {
        if (!data) return;
        Object.assign(track, {
          bpm: data.bpm ?? track.bpm,
          camelot_key: data.camelot_key || track.camelot_key,
          musical_key: data.musical_key || track.musical_key,
          energy_score: data.energy_score ?? track.energy_score ?? null,
          loudness_lufs: data.loudness_lufs ?? track.loudness_lufs,
          replaygain_db: data.replaygain_db ?? track.replaygain_db,
          true_peak_db: data.true_peak_db ?? track.true_peak_db,
          beat_offset_sec: data.beat_offset_sec ?? track.beat_offset_sec,
          mix_in_sec: data.mix_in_sec ?? track.mix_in_sec,
          mix_out_sec: data.mix_out_sec ?? track.mix_out_sec,
          downbeats: Array.isArray(data.downbeats) ? data.downbeats : [],
          segments: Array.isArray(data.segments) ? data.segments : [],
        });
        if (window.DeckarrDJ) window.DeckarrDJ.setDeckAnalysis(deckIdx, track, data);
        invoke("dj_update_deck_meta", { deckIdx, meta: buildTrackMeta(track, -1) }).catch(() => {});
        refreshCacheOverview(true);
      })
      .catch(() => {});
  }

  // === Server Connection & Library Loading ===
  async function connectServer(urlInput, silent = false) {
    const cleaned = (urlInput || "").trim().replace(/\/+$/, "");
    if (!cleaned) {
      appState.serverConnected = false;
      updateServerStatusUI();
      renderCurrentView();
      return false;
    }
    const normalized = /^https?:\/\//i.test(cleaned) ? cleaned : `http://${cleaned}`;
    appState.serverUrl = normalized;
    try {
      const health = await api("/health");
      appState.serverConnected = true;
      appState.serverVersion = health.version || "";
      localStorage.setItem(LS_SERVER, normalized);
      updateServerStatusUI();
      if (!silent) toast(`Verbonden met Deckarr v${appState.serverVersion}`, "success");
      await loadLibraryOverview();
      return true;
    } catch (err) {
      appState.serverConnected = false;
      appState.serverVersion = "";
      updateServerStatusUI();
      if (!silent) toast(`Kan niet verbinden met ${normalized}: ${err}`, "error");
      renderCurrentView();
      return false;
    }
  }

  function formatBytesShort(bytes) {
    const b = Number(bytes) || 0;
    if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
    if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
    if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
    return `${b} B`;
  }

  async function refreshCacheOverview(silent = true) {
    if (!invoke) return null;
    try {
      const ov = await invoke("get_cache_overview");
      appState.cacheOverview = ov;
      const b = document.getElementById("badge-offline");
      if (b) b.textContent = String(ov.total_tracks || 0);
      updateServerStatusUI();

      if (appState.pinPollTimer) {
        clearTimeout(appState.pinPollTimer);
        appState.pinPollTimer = null;
      }
      if (ov.pin_job && ov.pin_job.running) {
        appState.pinPollTimer = setTimeout(() => {
          refreshCacheOverview(true).then(() => {
            if (appState.activeView === "offline") renderCurrentView();
          });
        }, 1200);
      }
      if (!silent && appState.activeView === "offline") renderCurrentView();
      return ov;
    } catch (_) {
      return null;
    }
  }

  async function pinCollectionOffline(collectionId, kind, name, rawTracks) {
    if (!invoke) return;
    const valid = (rawTracks || []).filter((t) => t && t.file_path).slice(0, 200);
    if (!valid.length) return toast("Geen tracks gevonden om offline op te slaan.", "info");
    const specs = valid.map((t) => ({
      url: serverAbsUrl(`/api/audio/preview?path=${encodeURIComponent(t.file_path)}`),
      analysis_url: serverAbsUrl(`/api/audio/analyze?path=${encodeURIComponent(t.file_path)}`),
      meta: buildTrackMeta(t, -1),
    }));
    try {
      await invoke("start_pin_collection", { collectionId, kind, name, tracks: specs });
      toast(`📌 Offline download gestart: ${name} (${specs.length} track${specs.length === 1 ? "" : "s"})`, "success");
      await refreshCacheOverview(false);
    } catch (err) {
      toast(`Offline pin fout: ${err}`, "error");
    }
  }

  async function fetchOrLoadCachedAnalysis(filePath, deckIdx = 0) {
    const offlineMode = Boolean(appState.cacheOverview?.settings?.offline_mode);
    if (!offlineMode && appState.serverConnected) {
      try {
        const data = await api(`/api/audio/analyze?path=${encodeURIComponent(filePath)}`);
        if (data) {
          if (invoke) invoke("save_cached_analysis", { filePath, analysis: data }).catch(() => {});
          return data;
        }
      } catch (_) {}
    }
    if (invoke) {
      try {
        const cached = await invoke("get_cached_analysis", { filePath });
        if (cached && typeof cached === "object") return cached;
      } catch (_) {}
      // Client-side Rust waveform peaks fallback when completely offline without server analysis!
      try {
        await new Promise((r) => setTimeout(r, 350));
        const peaks = await invoke("get_deck_peaks", { deckIdx });
        if (Array.isArray(peaks) && peaks.length >= 64) {
          return { peaks, segments: [], downbeats: [] };
        }
      } catch (_) {}
    }
    return null;
  }

  function updateServerStatusUI() {
    const dot = document.getElementById("server-dot");
    const txt = document.getElementById("server-status-text");
    if (!dot || !txt) return;
    if (appState.cacheOverview?.settings?.offline_mode) {
      dot.className = "dot online";
      dot.style.background = "var(--warn)";
      txt.textContent = `Offline Mode (${appState.cacheOverview.total_tracks || 0})`;
      txt.title = "Lokale Offline Bibliotheek actief";
      return;
    }
    dot.style.background = "";
    if (appState.serverConnected) {
      dot.className = "dot online";
      txt.textContent = `Deckarr v${appState.serverVersion || "?"}`;
      txt.title = appState.serverUrl;
    } else {
      dot.className = "dot offline";
      txt.textContent = appState.serverUrl ? "Server offline" : "Niet verbonden";
    }
  }

  async function loadLibraryOverview() {
    try {
      const series = await api("/api/series");
      appState.seriesList = Array.isArray(series) ? series : [];
      const artists = appState.seriesList.filter((s) => s.entry_kind === "artist" && s.imported_releases > 0);
      const mixed = appState.seriesList.filter((s) => s.entry_kind === "series" && s.mixed_imported > 0);
      const unmixed = appState.seriesList.filter((s) => s.entry_kind === "series" && s.unmixed_imported > 0);
      const comps = appState.seriesList.filter((s) => s.entry_kind === "compilation" && s.imported_releases > 0);

      document.getElementById("badge-artist").textContent = String(artists.length);
      document.getElementById("badge-mixed").textContent = String(mixed.length);
      document.getElementById("badge-unmixed").textContent = String(unmixed.length);
      document.getElementById("badge-comp").textContent = String(comps.length);
    } catch (err) {
      toast(`Kon bibliotheek niet laden: ${err}`, "error");
    }

    // Fetch loose tracks & DJ sets in background
    loadLooseTracks(true);
    loadDesktopDjSets();

    renderCurrentView();
  }

  async function loadDesktopDjSets() {
    try {
      const res = await api("/api/dj-sets");
      appState.djSets = (res && Array.isArray(res.sets)) ? res.sets : [];
      const b = document.getElementById("badge-djsets");
      if (b) b.textContent = String(appState.djSets.filter((s) => s.audio_exists).length);
      if (appState.activeView === "djsets") renderCurrentView();
    } catch (_) {}
  }

  async function loadLooseTracks(force = false) {
    if (appState.looseLoading) return;
    if (appState.looseLoaded && !force) return;
    appState.looseLoading = true;
    appState.looseError = "";
    if (appState.activeView === "loose") renderCurrentView();
    try {
      const rep = await api("/api/loose-tracks/report");
      appState.looseTracks = (rep && rep.tracks) || [];
      appState.looseLoaded = true;
      appState.looseError = "";
      document.getElementById("badge-loose").textContent = String(appState.looseTracks.length);
    } catch (err) {
      appState.looseError = String(err || "Kon Loose Tracks niet ophalen.");
    } finally {
      appState.looseLoading = false;
      if (appState.activeView === "loose") renderCurrentView();
    }
  }

  // === Native Audio Engine Playback & Queue ===
  function buildTrackMeta(track, qIndex) {
    return {
      file_path: track.file_path || "",
      label: track.label || track.title || track.file_path || "",
      artist: track.artist || "",
      title: track.title || "",
      album: track.album || "",
      cover_url: track.cover_url ? serverAbsUrl(track.cover_url) : "",
      format: track.format || "",
      bpm: typeof track.bpm === "number" ? track.bpm : null,
      camelot_key: track.camelot_key || null,
      musical_key: track.musical_key || null,
      loudness_lufs: typeof track.loudness_lufs === "number" ? track.loudness_lufs : null,
      replaygain_db: typeof track.replaygain_db === "number" ? track.replaygain_db : null,
      true_peak_db: typeof track.true_peak_db === "number" ? track.true_peak_db : null,
      beat_offset_sec: typeof track.beat_offset_sec === "number" ? track.beat_offset_sec : null,
      mix_in_sec: typeof track.mix_in_sec === "number" ? track.mix_in_sec : null,
      mix_out_sec: typeof track.mix_out_sec === "number" ? track.mix_out_sec : null,
      is_mixed_album: Boolean(track.is_mixed_album),
      downbeats: Array.isArray(track.downbeats) ? track.downbeats : [],
      segments: Array.isArray(track.segments) ? track.segments : [],
      queue_index: qIndex,
      match_reason: track.match_reason || null,
    };
  }

  function makePlaceholderWave(n = 480) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(0.18 + 0.14 * Math.abs(Math.sin(i * 0.22)));
    return out;
  }

  function updateQueueBadges() {
    const badge = document.getElementById("badge-queue");
    const pill = document.getElementById("btn-queue-pill");
    const upcoming = appState.queueIndex >= 0 ? Math.max(0, appState.queue.length - 1 - appState.queueIndex) : appState.queue.length;
    if (badge) badge.textContent = String(upcoming || appState.queue.length);
    if (pill) {
      pill.innerHTML = upcoming > 0 ? `&#128220; Up Next (${upcoming})` : `&#128220; Up Next`;
      pill.classList.toggle("active", appState.activeView === "queue");
    }
  }

  async function playQueue(tracks, startIdx = 0) {
    const valid = (tracks || []).filter((t) => t && t.file_path);
    if (!valid.length) return;
    appState.queue = valid;
    appState.queueIndex = Math.max(0, Math.min(startIdx, valid.length - 1));
    appState.djSuggestionsSeedKey = "";
    updateQueueBadges();
    await loadQueueIndex(appState.queueIndex);
  }

  async function loadQueueIndex(idx) {
    const track = appState.queue[idx];
    if (!track) return;
    appState.queueIndex = idx;
    const seq = ++appState.requestSeq;

    appState.activeAnalysis = {
      peaks: makePlaceholderWave(480),
      segments: [],
      downbeats: track.downbeats || [],
      mix_in_sec: track.mix_in_sec ?? null,
      mix_out_sec: track.mix_out_sec ?? null,
      bpm: track.bpm ?? null,
      camelot_key: track.camelot_key || "",
      is_mixed_album: Boolean(track.is_mixed_album),
    };
    updatePlayerHeaderUI(track);
    drawWaveform();

    const streamUrl = serverAbsUrl(`/api/audio/preview?path=${encodeURIComponent(track.file_path)}`);
    const meta = buildTrackMeta(track, idx);

    if (invoke) {
      try {
        await invoke("load_track", {
          url: streamUrl,
          startSec: Number(track.start_sec) || 0,
          meta,
        });
      } catch (err) {
        toast(`Kan track niet afspelen: ${err}`, "error");
      }
    }

    pushWindowsMediaControls(track, true, false);
    if (appState.activeView === "queue" || appState.activeView === "loose") renderCurrentView();

    // Fetch full waveform peaks + AI segments + downbeats + ReplayGain (with Offline Cache & Rust fallback!)
    try {
      const activeDeck = appState.engineSnap?.active_deck ?? 0;
      const data = await fetchOrLoadCachedAnalysis(track.file_path, activeDeck);
      if (!data || seq !== appState.requestSeq) return;
      appState.activeAnalysis = {
        ...data,
        is_mixed_album: Boolean(track.is_mixed_album),
      };
      Object.assign(track, {
        bpm: data.bpm ?? track.bpm,
        camelot_key: data.camelot_key || track.camelot_key,
        musical_key: data.musical_key || track.musical_key,
        energy_score: data.energy_score ?? track.energy_score ?? null,
        loudness_lufs: data.loudness_lufs ?? track.loudness_lufs,
        replaygain_db: data.replaygain_db ?? track.replaygain_db,
        true_peak_db: data.true_peak_db ?? track.true_peak_db,
        beat_offset_sec: data.beat_offset_sec ?? track.beat_offset_sec,
        mix_in_sec: data.mix_in_sec ?? track.mix_in_sec,
        mix_out_sec: data.mix_out_sec ?? track.mix_out_sec,
        downbeats: Array.isArray(data.downbeats) ? data.downbeats : [],
        segments: Array.isArray(data.segments) ? data.segments : [],
      });
      if (invoke) {
        await invoke("update_active_meta", { meta: buildTrackMeta(track, idx) });
      }
      if (window.DeckarrDJ) {
        window.DeckarrDJ.setDeckAnalysis(activeDeck, track, appState.activeAnalysis);
      }
      updatePlayerHeaderUI(track);
      drawWaveform();
      refreshCacheOverview(true);
      if (appState.activeView === "queue") {
        refreshDesktopDjSuggestions(false);
      }
    } catch (_) {}
  }

  function getDesktopSuggestionAnchor() {
    if (appState.djSuggestAnchor === "tail" && appState.queue.length > 0) {
      return appState.queue[appState.queue.length - 1] || appState.queue[appState.queueIndex] || null;
    }
    return appState.queue[appState.queueIndex] || null;
  }

  async function refreshDesktopDjSuggestions(shuffleVariety = false) {
    if (!appState.serverConnected) return;
    const anchor = getDesktopSuggestionAnchor();
    const isCur = anchor && anchor === appState.queue[appState.queueIndex];
    const anchorBpm = isCur ? (appState.activeAnalysis?.bpm || anchor?.bpm || null) : (anchor?.bpm || null);
    const anchorKey = isCur ? (appState.activeAnalysis?.camelot_key || anchor?.camelot_key || null) : (anchor?.camelot_key || null);
    const anchorEnergy = isCur ? (appState.activeAnalysis?.energy_score ?? anchor?.energy_score ?? null) : (anchor?.energy_score ?? null);
    const suggestStep = appState.djSuggestAnchor === "tail" ? Math.max(0, appState.queue.length) : Math.max(0, appState.queueIndex + 1);
    const seedKey = `${anchor?.file_path || ""}|${anchorBpm || ""}|${anchorKey || ""}|${anchorEnergy ?? ""}|${appState.setArc}|${appState.djSuggestAnchor}|${appState.queue.length}`;
    if (!shuffleVariety && seedKey === appState.djSuggestionsSeedKey && appState.djSuggestions.length > 0) {
      return;
    }

    appState.djSuggestionsLoading = true;
    if (appState.activeView === "queue") renderCurrentView();

    const excludeSet = new Set(appState.queue.map((t) => t && t.file_path).filter(Boolean));
    if (shuffleVariety) {
      for (const prev of appState.djSuggestions || []) {
        if (prev && prev.file_path) excludeSet.add(prev.file_path);
      }
    }
    const artistGuess =
      anchor?.artist ||
      (anchor?.label && anchor.label.includes(" — ") ? anchor.label.split(" — ")[0] : "");

    try {
      const res = await api("/api/audio/automix/suggest", {
        method: "POST",
        body: {
          current_path: anchor?.file_path || null,
          current_bpm: anchorBpm,
          current_camelot: anchorKey,
          current_energy: anchorEnergy,
          last_artist: artistGuess || null,
          exclude_paths: Array.from(excludeSet).slice(-350),
          limit: 5,
          shuffle_variety: Boolean(shuffleVariety),
          set_arc: appState.setArc || "auto",
          set_step: suggestStep,
        },
      });
      appState.djSuggestions = (res && Array.isArray(res.suggestions)) ? res.suggestions : [];
      appState.djSuggestionsSeedKey = seedKey;
    } catch (err) {
      console.warn("Desktop DJ suggestions failed:", err);
      appState.djSuggestions = [];
    } finally {
      appState.djSuggestionsLoading = false;
      if (appState.activeView === "queue") renderCurrentView();
    }
  }

  async function startDjRadioFromTrack(seedTrack, keepPlayingCurrent = false) {
    if (!seedTrack || !seedTrack.file_path) return;
    if (!appState.serverConnected) {
      toast("Verbind eerst met je Deckarr-server.", "error");
      return;
    }
    const artistGuess =
      seedTrack.artist ||
      (seedTrack.label && seedTrack.label.includes(" — ") ? seedTrack.label.split(" — ")[0] : "");
    toast(`📻 DJ Radio samenstellen vanaf ${seedTrack.label || seedTrack.title || "track"}...`, "info");
    try {
      const res = await api("/api/audio/automix/pick", {
        method: "POST",
        body: {
          current_path: seedTrack.file_path,
          current_bpm: seedTrack.bpm || null,
          current_camelot: seedTrack.camelot_key || null,
          current_energy: seedTrack.energy_score ?? null,
          last_artist: artistGuess || null,
          played_paths: [seedTrack.file_path],
          count: 5,
          set_arc: appState.setArc || "auto",
          set_step: keepPlayingCurrent ? Math.max(0, appState.queueIndex + 1) : 1,
        },
      });
      const followUps = (res && res.tracks) || [];
      await syncAudioSettings({ mode: "automix", auto_dj: true });

      if (keepPlayingCurrent && appState.queueIndex >= 0 && appState.queue[appState.queueIndex]?.file_path === seedTrack.file_path) {
        appState.queue = [...appState.queue.slice(0, appState.queueIndex + 1), ...followUps];
        appState.djSuggestionsSeedKey = "";
        updateQueueBadges();
        if (followUps.length) preloadNextTrackForEngine(appState.queueIndex);
        if (appState.activeView === "queue") {
          renderCurrentView();
          refreshDesktopDjSuggestions(false);
        }
        toast(`📻 DJ Radio actief! ${followUps.length} harmonische matches toegevoegd.`, "success");
        return;
      }

      const radioSeed = { ...seedTrack, is_mixed_album: false, match_reason: "📻 DJ Radio Seed" };
      toast(`📻 DJ Radio gestart vanaf ${radioSeed.label} (+${followUps.length} matches)`, "success");
      await playQueue([radioSeed, ...followUps], 0);
    } catch (err) {
      toast(`DJ Radio fout: ${err}`, "error");
    }
  }

  async function fetchAutoDjNextTrack() {
    const cur = appState.queue[appState.queueIndex] || null;
    const played = appState.queue.map((t) => t && t.file_path).filter(Boolean).slice(-250);
    const artistGuess = cur?.artist || (cur?.label && cur.label.includes(" — ") ? cur.label.split(" — ")[0] : "");
    try {
      const res = await api("/api/audio/automix/pick", {
        method: "POST",
        body: {
          current_path: cur?.file_path || null,
          current_bpm: appState.activeAnalysis?.bpm || cur?.bpm || null,
          current_camelot: appState.activeAnalysis?.camelot_key || cur?.camelot_key || null,
          current_energy: appState.activeAnalysis?.energy_score ?? cur?.energy_score ?? null,
          last_artist: artistGuess || null,
          played_paths: played,
          count: 1,
          set_arc: appState.setArc || "auto",
          set_step: Math.max(0, appState.queue.length),
        },
      });
      if (res && Array.isArray(res.tracks) && res.tracks.length > 0) {
        return res.tracks[0];
      }
    } catch (err) {
      console.warn("Auto-DJ pick failed:", err);
    }
    return null;
  }

  async function preloadNextTrackForEngine(currentQueueIdx) {
    let nextIdx = currentQueueIdx + 1;
    if (nextIdx >= appState.queue.length) {
      if (appState.audioSettings && (appState.audioSettings.auto_dj || appState.audioSettings.mode === "automix")) {
        const picked = await fetchAutoDjNextTrack();
        if (picked) {
          appState.queue.push(picked);
          updateQueueBadges();
          nextIdx = appState.queue.length - 1;
        }
      }
    }
    const nextTrack = appState.queue[nextIdx];
    if (!nextTrack || !invoke) return;

    // 1. Immediately start downloading & decoding the audio stream into Deck B RAM (zero delay for gapless!)
    const url = serverAbsUrl(`/api/audio/preview?path=${encodeURIComponent(nextTrack.file_path)}`);
    await invoke("preload_standby_track", {
      url,
      meta: buildTrackMeta(nextTrack, nextIdx),
    });

    // 2. Fetch waveform peaks, AI downbeats, Mix-IN/OUT cues & ReplayGain in parallel and hot-patch Deck B!
    api(`/api/audio/analyze?path=${encodeURIComponent(nextTrack.file_path)}`)
      .then((data) => {
        if (!data) return;
        Object.assign(nextTrack, {
          bpm: data.bpm ?? nextTrack.bpm,
          camelot_key: data.camelot_key || nextTrack.camelot_key,
          musical_key: data.musical_key || nextTrack.musical_key,
          loudness_lufs: data.loudness_lufs ?? nextTrack.loudness_lufs,
          replaygain_db: data.replaygain_db ?? nextTrack.replaygain_db,
          true_peak_db: data.true_peak_db ?? nextTrack.true_peak_db,
          beat_offset_sec: data.beat_offset_sec ?? nextTrack.beat_offset_sec,
          mix_in_sec: data.mix_in_sec ?? nextTrack.mix_in_sec,
          mix_out_sec: data.mix_out_sec ?? nextTrack.mix_out_sec,
          downbeats: Array.isArray(data.downbeats) ? data.downbeats : [],
          segments: Array.isArray(data.segments) ? data.segments : [],
          _cachedAnalysis: data,
        });
        invoke("update_standby_meta", { meta: buildTrackMeta(nextTrack, nextIdx) }).catch(() => {});
        // If this track was already promoted to active while analyze was running, refresh waveform immediately
        if (appState.queueIndex === nextIdx) {
          appState.activeAnalysis = { ...data, is_mixed_album: Boolean(nextTrack.is_mixed_album) };
          updatePlayerHeaderUI(nextTrack);
          drawWaveform();
        }
      })
      .catch(() => {});
  }

  async function startInfiniteAutoDj() {
    if (!appState.serverConnected) {
      toast("Verbind eerst met je Deckarr-server.", "error");
      switchView("server");
      return;
    }
    const btn = document.getElementById("btn-start-autodj");
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span>&#127911; Set samenstellen...</span>`;
    try {
      const res = await api("/api/audio/automix/pick", {
        method: "POST",
        body: { played_paths: [], count: 6, set_arc: appState.setArc || "auto", set_step: 0 },
      });
      const tracks = (res && res.tracks) || [];
      if (!tracks.length) {
        toast("Geen Loose Tracks gevonden op de server.", "error");
        return;
      }
      await syncAudioSettings({ mode: "automix", auto_dj: true });
      const op = tracks[0];
      toast(`🎧 Native Auto DJ gestart! Opener: ${op.label}`, "success");
      await playQueue(tracks, 0);
    } catch (err) {
      toast(`Auto DJ fout: ${err}`, "error");
    } finally {
      btn.disabled = false;
      btn.innerHTML = orig;
    }
  }

  async function nextTrack() {
    if (appState.queueIndex < appState.queue.length - 1) {
      await loadQueueIndex(appState.queueIndex + 1);
    } else if (appState.audioSettings && (appState.audioSettings.auto_dj || appState.audioSettings.mode === "automix")) {
      const picked = await fetchAutoDjNextTrack();
      if (picked) {
        appState.queue.push(picked);
        document.getElementById("badge-queue").textContent = String(appState.queue.length);
        await loadQueueIndex(appState.queue.length - 1);
      }
    }
  }

  async function prevTrack() {
    const snap = appState.engineSnap;
    if (snap && snap.position_sec > 3.5 && invoke) {
      await invoke("seek_active", { sec: 0.0 });
      return;
    }
    if (appState.queueIndex > 0) {
      await loadQueueIndex(appState.queueIndex - 1);
    }
  }

  async function saveCuePoint(kind, overrideSec = null) {
    const track = appState.queue[appState.queueIndex];
    const snap = appState.engineSnap;
    if (!track || !snap) return;
    if (track.is_mixed_album) {
      toast("Mixed albums gebruiken altijd 0 ms Gapless zonder IN/OUT cuepoints.", "info");
      return;
    }
    const sec = overrideSec !== null ? overrideSec : snap.position_sec;
    const payload = { file_path: track.file_path };
    if (kind === "in") payload.mix_in_sec = sec;
    else payload.mix_out_sec = sec;
    try {
      await api("/api/audio/cues", { method: "POST", body: payload });
      if (kind === "in") {
        track.mix_in_sec = sec;
        if (appState.activeAnalysis) appState.activeAnalysis.mix_in_sec = sec;
      } else {
        track.mix_out_sec = sec;
        if (appState.activeAnalysis) appState.activeAnalysis.mix_out_sec = sec;
      }
      if (invoke) {
        await invoke("update_active_meta", { meta: buildTrackMeta(track, appState.queueIndex) });
      }
      toast(`Mix-${kind.toUpperCase()} cue opgeslagen op ${formatTime(sec)}`, "success");
      drawWaveform();
    } catch (err) {
      toast(`Cue opslaan mislukt: ${err}`, "error");
    }
  }

  function pushWindowsMediaControls(track, playing, stopped) {
    if (!invoke) return;
    if (!track || stopped) {
      invoke("update_media_controls", {
        payload: {
          title: "",
          artist: "",
          album: "",
          cover_url: null,
          duration_sec: null,
          position_sec: null,
          playing: false,
          stopped: true,
        },
      }).catch(() => {});
      return;
    }
    let artist = (track.artist || "").trim();
    let title = (track.title || "").trim();
    if ((!artist || !title) && track.label && track.label.includes(" — ")) {
      const parts = track.label.split(" — ");
      if (!artist) artist = parts[0].trim();
      if (!title) title = parts.slice(1).join(" — ").trim();
    }
    const cover = track.cover_url
      ? serverAbsUrl(track.cover_url)
      : serverAbsUrl(`/api/audio/artwork?path=${encodeURIComponent(track.file_path)}`);
    const snap = appState.engineSnap;
    invoke("update_media_controls", {
      payload: {
        title: title || track.label || "Deckarr",
        artist: artist || "Deckarr",
        album: track.album || "Deckarr Desktop Player",
        cover_url: cover,
        duration_sec: snap && snap.duration_sec > 0 ? snap.duration_sec : null,
        position_sec: snap ? snap.position_sec : 0,
        playing: Boolean(playing),
        stopped: false,
      },
    }).catch(() => {});
  }

  function updatePlayerHeaderUI(track) {
    const titleEl = document.getElementById("track-title");
    const coverEl = document.getElementById("player-cover");
    const bpmEl = document.getElementById("badge-bpm");
    const keyEl = document.getElementById("badge-key");
    const energyEl = document.getElementById("badge-energy");
    const qPos = document.getElementById("queue-pos");
    const isMixed = Boolean(track && track.is_mixed_album);

    document.querySelectorAll(".cue-btn").forEach((b) => {
      b.style.display = isMixed ? "none" : "";
    });

    if (!track) {
      titleEl.textContent = "Geen track geladen";
      coverEl.classList.add("hidden");
      return;
    }

    titleEl.textContent = track.label || `${track.artist || ""} — ${track.title || ""}`;
    const coverUrl = track.cover_url
      ? serverAbsUrl(track.cover_url)
      : serverAbsUrl(`/api/audio/artwork?path=${encodeURIComponent(track.file_path)}`);
    coverEl.src = coverUrl;
    coverEl.classList.remove("hidden");

    const bpm = appState.activeAnalysis?.bpm || track.bpm;
    bpmEl.textContent = bpm ? `${Math.round(bpm)} BPM` : "— BPM";

    const key = appState.activeAnalysis?.camelot_key || track.camelot_key;
    if (key) {
      keyEl.textContent = key;
      keyEl.classList.remove("hidden");
    } else {
      keyEl.classList.add("hidden");
    }

    const energy = appState.activeAnalysis?.energy_score ?? track.energy_score;
    if (energyEl) {
      const en = Number(energy);
      if (Number.isFinite(en) && en >= 1 && en <= 10) {
        energyEl.textContent = `⚡ E${en}`;
        energyEl.className = `badge ${energyClass(en)}`;
        energyEl.classList.remove("hidden");
      } else {
        energyEl.classList.add("hidden");
      }
    }

    qPos.textContent = appState.queue.length > 1 ? `${appState.queueIndex + 1} / ${appState.queue.length}` : "";
  }

  // === Waveform Canvas (TrueNAS djay Pro TrackSense Palette, Labels, White Bass/Downbeat Grid & Cue Flags) ===
  const SEG_PALETTE = {
    intro:     { label: "Intro",   wave: "#0ea5e9", bright: "#38bdf8", bg: "rgba(14, 165, 233, 0.14)", hdr: "rgba(14, 165, 233, 0.26)", activeHdr: "rgba(14, 165, 233, 0.80)", text: "#7dd3fc" },
    outro:     { label: "Outro",   wave: "#0284c7", bright: "#38bdf8", bg: "rgba(2, 132, 199, 0.15)",  hdr: "rgba(2, 132, 199, 0.27)",  activeHdr: "rgba(2, 132, 199, 0.80)",  text: "#7dd3fc" },
    verse:     { label: "Groove",  wave: "#0d9488", bright: "#2dd4bf", bg: "rgba(13, 148, 136, 0.14)", hdr: "rgba(13, 148, 136, 0.26)", activeHdr: "rgba(13, 148, 136, 0.80)", text: "#5eead4" },
    groove:    { label: "Groove",  wave: "#0d9488", bright: "#2dd4bf", bg: "rgba(13, 148, 136, 0.14)", hdr: "rgba(13, 148, 136, 0.26)", activeHdr: "rgba(13, 148, 136, 0.80)", text: "#5eead4" },
    chorus:    { label: "Drop",    wave: "#7c3aed", bright: "#a78bfa", bg: "rgba(124, 58, 237, 0.17)", hdr: "rgba(124, 58, 237, 0.30)", activeHdr: "rgba(124, 58, 237, 0.85)", text: "#c4b5fd" },
    inst:      { label: "Drop",    wave: "#7c3aed", bright: "#a78bfa", bg: "rgba(124, 58, 237, 0.16)", hdr: "rgba(124, 58, 237, 0.28)", activeHdr: "rgba(124, 58, 237, 0.82)", text: "#c4b5fd" },
    drop:      { label: "Drop",    wave: "#7c3aed", bright: "#a78bfa", bg: "rgba(124, 58, 237, 0.17)", hdr: "rgba(124, 58, 237, 0.30)", activeHdr: "rgba(124, 58, 237, 0.85)", text: "#c4b5fd" },
    bridge:    { label: "Buildup", wave: "#d97706", bright: "#fbbf24", bg: "rgba(217, 119, 6, 0.16)",  hdr: "rgba(217, 119, 6, 0.30)",  activeHdr: "rgba(217, 119, 6, 0.84)",  text: "#fcd34d" },
    solo:      { label: "Buildup", wave: "#ea580c", bright: "#fb923c", bg: "rgba(234, 88, 12, 0.16)",  hdr: "rgba(234, 88, 12, 0.30)",  activeHdr: "rgba(234, 88, 12, 0.84)",  text: "#fdba74" },
    buildup:   { label: "Buildup", wave: "#d97706", bright: "#fbbf24", bg: "rgba(217, 119, 6, 0.16)",  hdr: "rgba(217, 119, 6, 0.30)",  activeHdr: "rgba(217, 119, 6, 0.84)",  text: "#fcd34d" },
    break:     { label: "Break",   wave: "#64748b", bright: "#cbd5e1", bg: "rgba(100, 116, 139, 0.14)", hdr: "rgba(100, 116, 139, 0.26)", activeHdr: "rgba(100, 116, 139, 0.78)", text: "#e2e8f0" },
    breakdown: { label: "Break",   wave: "#64748b", bright: "#cbd5e1", bg: "rgba(100, 116, 139, 0.14)", hdr: "rgba(100, 116, 139, 0.26)", activeHdr: "rgba(100, 116, 139, 0.78)", text: "#e2e8f0" },
  };

  function getBassGridDownbeats(ana, dur) {
    if (!ana || !(dur > 0)) return [];
    if (Array.isArray(ana.downbeats) && ana.downbeats.length >= 4) {
      return ana.downbeats.filter((t) => typeof t === "number" && t >= 0 && t <= dur);
    }
    const bpm = Number(ana.bpm);
    if (bpm >= 65 && bpm <= 200) {
      const barSec = 240.0 / bpm;
      const off = Number(ana.beat_offset_sec) || 0;
      const out = [];
      for (let t = off; t < dur; t += barSec) {
        if (t >= 0) out.push(t);
      }
      return out;
    }
    return [];
  }

  function snapSegmentsToDownbeats(segs, bassDbs) {
    if (!Array.isArray(segs) || !segs.length || !Array.isArray(bassDbs) || bassDbs.length < 2) {
      return segs;
    }
    const barEst = (bassDbs[bassDbs.length - 1] - bassDbs[0]) / Math.max(1, bassDbs.length - 1);
    const maxSnap = Math.min(1.35, Math.max(0.45, barEst * 0.55));
    const snapped = segs.map((s) => ({ start: Number(s.start), end: Number(s.end), label: s.label }));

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
    return snapped.filter((s) => s.end > s.start + 0.05);
  }

  function computePhraseFlags(bassDbs, segs) {
    const n = Array.isArray(bassDbs) ? bassDbs.length : 0;
    const flags = new Array(n).fill(false);
    if (n === 0) return flags;
    if (!Array.isArray(segs) || !segs.length) {
      for (let i = 0; i < n; i++) flags[i] = (i % 4) === 0;
      return flags;
    }

    // Map each downbeat to its enclosing TrackSense section so every section starts cleanly on Bar 0
    // (automatically self-heals if AI drops/adds a bar inside a beatless breakdown!).
    const segOfDb = new Array(n).fill(0);
    let sIdx = 0;
    for (let i = 0; i < n; i++) {
      const t = bassDbs[i];
      while (sIdx < segs.length - 1 && t >= segs[sIdx + 1].start - 0.08) {
        sIdx++;
      }
      segOfDb[i] = sIdx;
    }

    // Find first downbeat index of each section
    const firstDbOfSeg = new Map();
    for (let i = 0; i < n; i++) {
      if (!firstDbOfSeg.has(segOfDb[i])) firstDbOfSeg.set(segOfDb[i], i);
    }

    const secondSegStart = firstDbOfSeg.has(1) ? firstDbOfSeg.get(1) : null;
    for (let i = 0; i < n; i++) {
      const s = segOfDb[i];
      if (s === 0 && secondSegStart !== null) {
        // Count backward from section 1 so Intro 4-bar phrases lead seamlessly into Groove/Drop
        flags[i] = ((secondSegStart - i) % 4) === 0;
      } else {
        const startIdx = firstDbOfSeg.get(s) ?? 0;
        flags[i] = ((i - startIdx) % 4) === 0;
      }
    }
    return flags;
  }

  const DJ_STYLE_LABELS = {
    bass_swap: "🎛 BASS-SWAP",
    echo_out: "🌊 ECHO OUT",
    filter_blend: "🎚 FILTER BLEND",
    drop_swap: "⚡ DROP-SWAP",
    wash: "✨ REVERB WASH",
    crossfade: "🔀 CROSSFADE",
    smart: "🧠 AUTO-MIX",
  };

  function drawTrackSenseCanvas(canvas, wrap, opts) {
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
    const waveBg = cs.getPropertyValue("--wave-bg").trim() || "rgba(11, 15, 23, 0.6)";
    const accent = cs.getPropertyValue("--accent").trim() || "#00d4ff";
    const accent2 = cs.getPropertyValue("--accent-2").trim() || "#3b82f6";
    const unplayed = cs.getPropertyValue("--wave-unplayed").trim() || "rgba(232, 241, 255, 0.45)";

    const dur = opts.dur > 0 ? opts.dur : 0;
    const pos = Math.max(0, Number(opts.pos) || 0);
    const progress = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;
    const ana = opts.ana;

    const bassDbs = getBassGridDownbeats(ana, dur);
    const rawSegs = ana && Array.isArray(ana.segments) ? ana.segments : [];
    const filteredSegs = dur > 0 ? rawSegs.filter((s) => s && s.end > s.start && SEG_PALETTE[(s.label || "").toLowerCase()]) : [];
    const segs = snapSegmentsToDownbeats(filteredSegs, bassDbs);
    const hasTrackSense = segs.length > 0;
    const phraseFlags = computePhraseFlags(bassDbs, segs);
    const pxAt = (sec) => Math.round((sec / dur) * w);

    ctx.fillStyle = hasTrackSense ? "#0b0f17" : waveBg;
    ctx.fillRect(0, 0, w, h);

    const headerH = hasTrackSense ? (h <= 62 ? 15 : 18) : 0;
    const waveTop = headerH;
    const waveH = h - headerH;
    const midY = waveTop + waveH * 0.5;
    const maxHalfH = waveH * 0.5 - 3;

    let activeSeg = null;
    if (hasTrackSense) {
      for (const seg of segs) {
        const pal = SEG_PALETTE[(seg.label || "").toLowerCase()];
        const sx = pxAt(seg.start);
        const ex = pxAt(seg.end);
        const sw = Math.max(1, ex - sx);
        const isAct = pos >= seg.start && pos < seg.end;
        if (isAct) activeSeg = seg;

        ctx.fillStyle = pal.bg;
        ctx.fillRect(sx, waveTop, sw, waveH);

        ctx.fillStyle = isAct ? pal.activeHdr : pal.hdr;
        ctx.fillRect(sx, 0, sw, headerH);

        if (sx > 0) {
          ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
          ctx.fillRect(sx - 0.5, 0, 1, h);
        }
      }
      ctx.fillStyle = "rgba(255, 255, 255, 0.14)";
      ctx.fillRect(0, headerH - 0.5, w, 1);
    }

    // Highlight active DJ Transition Zone
    const tz = opts.transitionZone;
    if (tz && dur > 0 && tz.endSec > tz.startSec) {
      const zx1 = Math.max(0, Math.min(w, pxAt(tz.startSec)));
      const zx2 = Math.max(zx1 + 2, Math.min(w, pxAt(tz.endSec)));
      ctx.fillStyle = tz.bassSwapped ? "rgba(52, 211, 153, 0.15)" : "rgba(251, 191, 36, 0.14)";
      ctx.fillRect(zx1, waveTop, zx2 - zx1, waveH);
      ctx.strokeStyle = tz.bassSwapped ? "rgba(52, 211, 153, 0.48)" : "rgba(251, 191, 36, 0.48)";
      ctx.lineWidth = 1;
      ctx.strokeRect(zx1 + 0.5, waveTop + 0.5, Math.max(1, zx2 - zx1 - 1), waveH - 1);
    }

    const peaks = (ana && Array.isArray(ana.peaks) && ana.peaks.length) ? ana.peaks : makePlaceholderWave(640);
    const barCount = peaks.length;
    const step = w / barCount;
    const barW = Math.max(0.9, step - 0.25);

    const playedGrad = ctx.createLinearGradient(0, 0, w, 0);
    playedGrad.addColorStop(0, accent);
    playedGrad.addColorStop(1, accent2);

    const hoverRatio = opts.hoverRatio ?? null;
    let segCursor = 0;
    for (let i = 0; i < barCount; i++) {
      const ratio = (i + 0.5) / barCount;
      const amp = Math.max(0.05, Math.min(1.0, Number(peaks[i]) || 0.08));
      const x = i * step;
      const halfH = Math.max(1.4, amp * maxHalfH);
      const isPlayed = ratio <= progress;
      const isHoverPreview =
        hoverRatio !== null &&
        ((ratio <= hoverRatio && ratio > progress) || (ratio >= hoverRatio && ratio < progress));

      if (hasTrackSense) {
        const barSec = ratio * dur;
        while (segCursor < segs.length - 1 && segs[segCursor].end < barSec) segCursor++;
        const curS = segs[segCursor];
        const pal = curS && barSec >= curS.start && barSec <= curS.end ? SEG_PALETTE[(curS.label || "").toLowerCase()] : null;
        if (pal) {
          ctx.fillStyle = isPlayed || isHoverPreview ? pal.bright : pal.wave;
          ctx.globalAlpha = isPlayed ? 0.98 : isHoverPreview ? 0.88 : 0.76;
          ctx.fillRect(x, midY - halfH, barW, halfH * 2);

          ctx.fillStyle = "#ffffff";
          ctx.globalAlpha = isPlayed ? 0.28 : 0.13;
          ctx.fillRect(x, midY - halfH * 0.34, barW, halfH * 0.68);
          ctx.globalAlpha = 1.0;
          continue;
        }
      }

      if (isPlayed) {
        ctx.fillStyle = playedGrad;
      } else if (isHoverPreview) {
        ctx.fillStyle = accent;
        ctx.globalAlpha = 0.65;
      } else {
        ctx.fillStyle = unplayed;
      }
      ctx.fillRect(x, midY - halfH, barW, halfH * 2);
      ctx.globalAlpha = 1.0;
    }

    if (bassDbs.length >= 2 && dur > 0) {
      const pxPerBar = (w / dur) * ((bassDbs[bassDbs.length - 1] - bassDbs[0]) / Math.max(1, bassDbs.length - 1));
      const drawEveryBar = pxPerBar >= 5.5;
      for (let i = 0; i < bassDbs.length; i++) {
        const isPhrase = phraseFlags[i];
        if (!isPhrase && !drawEveryBar) continue;
        const bx = pxAt(bassDbs[i]);
        if (bx <= 1 || bx >= w - 1) continue;
        ctx.fillStyle = isPhrase ? "rgba(255, 255, 255, 0.55)" : "rgba(255, 255, 255, 0.22)";
        ctx.fillRect(bx - 0.5, waveTop, isPhrase ? 1.15 : 0.85, waveH);
      }
    }

    if (hasTrackSense) {
      ctx.font = h <= 62 ? "600 9.5px 'Segoe UI', system-ui, sans-serif" : "600 10.5px 'Segoe UI', system-ui, sans-serif";
      for (const seg of segs) {
        const pal = SEG_PALETTE[(seg.label || "").toLowerCase()];
        const sx = pxAt(seg.start);
        const ex = pxAt(seg.end);
        const sw = ex - sx;
        const isAct = seg === activeSeg;

        if (isAct && sw > 4) {
          ctx.strokeStyle = pal.bright;
          ctx.lineWidth = 1.3;
          ctx.strokeRect(sx + 0.5, 0.5, Math.max(1, sw - 1), h - 1);
        }

        if (sw >= 28) {
          let lbl = `» ${pal.label}`;
          if (isAct && bassDbs.length >= 4) {
            const barsLeft = bassDbs.filter((d) => d > pos && d <= seg.end + 0.15).length;
            if (barsLeft > 0 && sw >= 68) lbl += ` • ${barsLeft}b`;
          }
          ctx.save();
          ctx.beginPath();
          ctx.rect(sx + 2, 0, Math.max(0, sw - 4), headerH);
          ctx.clip();
          ctx.fillStyle = isAct ? "#ffffff" : pal.text;
          ctx.fillText(lbl, sx + 4, headerH - 4.5);
          ctx.restore();
        }
      }
    }

    if (ana && !ana.is_mixed_album && dur > 0) {
      ctx.font = "bold 9px 'Segoe UI', system-ui, sans-serif";
      const flagY = hasTrackSense ? headerH + 3 : 4;
      if (typeof ana.mix_in_sec === "number" && ana.mix_in_sec > 0.2) {
        const ix = Math.max(1, pxAt(ana.mix_in_sec));
        ctx.fillStyle = "rgba(52, 211, 153, 0.95)";
        ctx.fillRect(ix - 0.75, waveTop, 1.5, waveH);
        ctx.fillRect(ix, flagY, 17, 12);
        ctx.fillStyle = "#04120c";
        ctx.fillText("IN", ix + 3, flagY + 9);
      }
      if (typeof ana.mix_out_sec === "number" && ana.mix_out_sec > 10 && ana.mix_out_sec < dur) {
        const ox = pxAt(ana.mix_out_sec);
        ctx.fillStyle = "rgba(244, 114, 182, 0.95)";
        ctx.fillRect(ox - 0.75, waveTop, 1.5, waveH);
        const bx = Math.max(0, ox - 25);
        ctx.fillRect(bx, flagY, 25, 12);
        ctx.fillStyle = "#190612";
        ctx.fillText("OUT", bx + 2.5, flagY + 9);
      }
    }

    // Bar-1 Bass-Drop vertical marker inside active Transition Zone
    if (tz && tz.bassSwap && typeof tz.swapTrackSec === "number" && dur > 0 && tz.swapTrackSec > 0 && tz.swapTrackSec < dur) {
      const sx = pxAt(tz.swapTrackSec);
      ctx.fillStyle = tz.bassSwapped ? "#34d399" : "#fbbf24";
      ctx.fillRect(sx - 1, waveTop, 2, waveH);
      const pillW = 36;
      const pillX = Math.max(2, Math.min(w - pillW - 2, sx - pillW / 2));
      const pillY = h - 13;
      ctx.fillStyle = tz.bassSwapped ? "rgba(52, 211, 153, 0.95)" : "rgba(251, 191, 36, 0.95)";
      ctx.fillRect(pillX, pillY, pillW, 11);
      ctx.font = "bold 7.5px 'Segoe UI', system-ui, sans-serif";
      ctx.fillStyle = "#08101c";
      ctx.fillText("SWAP", pillX + 6, pillY + 8.5);
    }

    if (opts.deckBadge) {
      const badgeY = h - 14;
      ctx.fillStyle = opts.deckBadge === "A" ? "rgba(14, 165, 233, 0.88)" : "rgba(139, 92, 246, 0.9)";
      ctx.fillRect(4, badgeY, 42, 12);
      ctx.font = "bold 8px 'Segoe UI', system-ui, sans-serif";
      ctx.fillStyle = "#ffffff";
      ctx.fillText(`DECK ${opts.deckBadge}`, 8, badgeY + 9);
    }

    if (dur > 0) {
      const px = progress * w;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(px - 0.85, 0, 1.7, h);
    }

    if (hoverRatio !== null) {
      const hx = hoverRatio * w;
      ctx.fillStyle = "rgba(34, 211, 238, 0.85)";
      ctx.fillRect(hx - 0.5, 0, 1, h);
    }
  }

  function drawWaveform() {
    const canvas = document.getElementById("waveform-canvas");
    const wrap = document.getElementById("waveform-wrap");
    if (!canvas || !wrap) return;
    const snap = appState.engineSnap;
    const tt = snap && snap.transition_telemetry ? snap.transition_telemetry : null;
    const transitionZone = tt
      ? {
          startSec: tt.mix_start_a,
          endSec: tt.mix_end_a,
          swapTrackSec: tt.mix_start_a + tt.swap_sec * (tt.rate_a || 1.0),
          bassSwap: Boolean(tt.bass_swap),
          bassSwapped: Boolean(tt.bass_swapped),
        }
      : null;

    drawTrackSenseCanvas(canvas, wrap, {
      dur: snap && snap.duration_sec > 0 ? snap.duration_sec : 0,
      pos: snap ? snap.position_sec : 0,
      ana: appState.activeAnalysis,
      hoverRatio: appState.hoverRatio,
      transitionZone,
      deckBadge: tt ? "A" : "",
    });
  }

  function updateDesktopDualDeckUI(snap) {
    const box = document.getElementById("dj-stacked-deck-b");
    if (!box) return;
    const tt = snap && snap.transition_telemetry ? snap.transition_telemetry : null;

    if (!tt) {
      if (!box.classList.contains("hidden")) {
        box.classList.add("hidden");
        document.body.classList.remove("dj-mixing-active");
      }
      return;
    }

    if (box.classList.contains("hidden")) {
      box.classList.remove("hidden");
      document.body.classList.add("dj-mixing-active");
    }

    const dur = Math.max(0.1, tt.duration_sec || 1);
    const prog = Math.max(0, Math.min(1, (tt.elapsed_sec || 0) / dur));
    const swapFrac = Math.max(0.05, Math.min(0.95, (tt.swap_sec || dur * 0.5) / dur));
    const swapped = Boolean(tt.bass_swapped);

    const stylePill = document.getElementById("dj-auto-style-pill");
    if (stylePill) {
      stylePill.textContent = swapped ? "🔥 BASS DROPPED" : (DJ_STYLE_LABELS[tt.style] || "🎛 DJ MIX");
      stylePill.classList.toggle("swapped", swapped);
    }

    const nextTrack = tt.deck_b_queue_index >= 0 ? appState.queue[tt.deck_b_queue_index] : null;
    const nextAna = nextTrack?._cachedAnalysis || nextTrack || {};
    const nextTitle = document.getElementById("dj-auto-next-title");
    const nextMeta = document.getElementById("dj-auto-next-meta");
    if (nextTitle) nextTitle.textContent = `→ ${tt.deck_b_label || nextTrack?.label || "Deck B"}`;
    if (nextMeta) {
      const parts = [];
      if (nextAna.bpm) parts.push(`${Math.round(nextAna.bpm)} BPM`);
      if (nextAna.camelot_key) parts.push(nextAna.camelot_key);
      nextMeta.textContent = parts.join(" • ");
    }

    const progEl = document.getElementById("dj-auto-progress");
    if (progEl) {
      progEl.style.width = `${(prog * 100).toFixed(1)}%`;
      progEl.classList.toggle("swapped", swapped);
    }
    const tickEl = document.getElementById("dj-auto-swap-tick");
    if (tickEl) {
      tickEl.style.display = tt.bass_swap ? "" : "none";
      tickEl.style.left = `${(swapFrac * 100).toFixed(1)}%`;
      tickEl.classList.toggle("swapped", swapped);
    }
    const countEl = document.getElementById("dj-auto-countdown");
    if (countEl) {
      if (tt.bass_swap && !swapped) {
        countEl.textContent = `Swap in ${Math.max(0, tt.swap_sec - tt.elapsed_sec).toFixed(1)}s`;
        countEl.classList.remove("swapped");
      } else {
        countEl.textContent = `End in ${Math.max(0, dur - tt.elapsed_sec).toFixed(1)}s`;
        countEl.classList.toggle("swapped", swapped);
      }
    }

    const setPct = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.style.width = `${Math.round(Math.max(0, Math.min(1, v || 0)) * 100)}%`;
    };
    setPct("dj-m-vol-a", tt.deck_a_gain);
    setPct("dj-m-bass-a", tt.deck_a_bass);
    setPct("dj-m-vol-b", tt.deck_b_gain);
    setPct("dj-m-bass-b", tt.deck_b_bass);

    const fxA = document.getElementById("dj-fx-a");
    if (fxA) {
      if (tt.deck_a_echo > 0.08) {
        fxA.textContent = `ECHO ${Math.round(tt.deck_a_echo * 100)}%`;
        fxA.classList.remove("hidden");
      } else if (tt.deck_a_reverb > 0.08) {
        fxA.textContent = `REV ${Math.round(tt.deck_a_reverb * 100)}%`;
        fxA.classList.remove("hidden");
      } else if (tt.deck_a_hpf_hz > 85) {
        fxA.textContent = `HPF ${tt.deck_a_hpf_hz >= 1000 ? `${(tt.deck_a_hpf_hz / 1000).toFixed(1)}k` : `${Math.round(tt.deck_a_hpf_hz)}`}`;
        fxA.classList.remove("hidden");
      } else {
        fxA.classList.add("hidden");
      }
    }
    const fxB = document.getElementById("dj-fx-b");
    if (fxB) {
      if (tt.deck_b_lpf_hz < 16000) {
        fxB.textContent = `LPF ${(tt.deck_b_lpf_hz / 1000).toFixed(1)}k`;
        fxB.classList.remove("hidden");
      } else {
        fxB.classList.add("hidden");
      }
    }

    document.getElementById("time-b-cur").textContent = formatTime(tt.deck_b_position_sec);
    document.getElementById("time-b-tot").textContent = formatTime(tt.deck_b_duration_sec);

    drawTrackSenseCanvas(
      document.getElementById("waveform-b-canvas"),
      document.getElementById("waveform-b-wrap"),
      {
        dur: tt.deck_b_duration_sec || 0,
        pos: tt.deck_b_position_sec || 0,
        ana: nextAna,
        hoverRatio: null,
        transitionZone: {
          startSec: tt.mix_start_b,
          endSec: tt.mix_end_b,
          swapTrackSec: tt.mix_start_b + tt.swap_sec * (tt.rate_b || 1.0),
          bassSwap: Boolean(tt.bass_swap),
          bassSwapped: swapped,
        },
        deckBadge: "B",
      }
    );
  }

  // === Poll Native Engine State (60 ms for silky waveform & peak meters) ===
  async function pollEngineLoop() {
    if (invoke) {
      try {
        const snap = await invoke("get_engine_state");
        appState.engineSnap = snap;
        applyEngineSnapshotToUI(snap);
      } catch (_) {}
    }
    setTimeout(pollEngineLoop, 60);
  }

  function dbToMeterPct(db) {
    const clamped = Math.max(-60, Math.min(0, Number(db) || -60));
    return ((clamped + 60) / 60) * 100;
  }

  function applyEngineSnapshotToUI(snap) {
    if (!snap) return;
    document.getElementById("time-cur").textContent = formatTime(snap.position_sec);
    document.getElementById("time-tot").textContent = formatTime(snap.duration_sec);

    const playBtn = document.getElementById("btn-play");
    if (snap.loading) {
      playBtn.innerHTML = "&#8987;";
    } else {
      playBtn.innerHTML = snap.playing ? "&#10074;&#10074;" : "&#9654;";
    }

    // Live audio source & output badges
    const srcEl = document.getElementById("badge-src-fmt");
    if (snap.duration_sec > 0 && snap.source_sample_rate > 0) {
      srcEl.textContent = `${(snap.source_sample_rate / 1000).toFixed(1)} kHz / ${snap.source_bit_depth}-bit`;
      srcEl.classList.remove("hidden");
    } else {
      srcEl.classList.add("hidden");
    }

    const bpEl = document.getElementById("badge-bitperfect");
    const sbBp = document.getElementById("sidebar-bp-badge");
    bpEl.classList.toggle("hidden", !snap.bit_perfect_active);
    sbBp.classList.toggle("hidden", !snap.bit_perfect_active);

    if (snap.output) {
      document.getElementById("sidebar-device-name").textContent = snap.output.device_name || "Windows Default";
      document.getElementById("sidebar-format-label").textContent = snap.output.format_label || "";
    }

    const mixEl = document.getElementById("mix-status");
    if (snap.transition_status) {
      mixEl.textContent = snap.transition_status;
      mixEl.classList.remove("hidden");
    } else {
      mixEl.classList.add("hidden");
    }

    // Live stereo peak & True-Peak Limiter GR meters
    document.getElementById("meter-l").style.width = `${dbToMeterPct(snap.peak_l_db).toFixed(1)}%`;
    document.getElementById("meter-r").style.width = `${dbToMeterPct(snap.peak_r_db).toFixed(1)}%`;
    const grEl = document.getElementById("meter-gr");
    if (snap.limiter_gr_db < -0.1) {
      grEl.textContent = `LIM ${snap.limiter_gr_db.toFixed(1)} dB`;
      grEl.style.color = "var(--warn)";
    } else {
      grEl.textContent = "0.0 dBTP ✓";
      grEl.style.color = "var(--success)";
    }

    const recBtn = document.getElementById("btn-rec-mix");
    if (recBtn) {
      if (snap.recording) {
        recBtn.classList.add("is-recording");
        recBtn.innerHTML = `&#9209; ${formatTime(snap.recording_sec)} &bull; ${snap.recording_tracks || 0}t`;
      } else if (recBtn.classList.contains("is-recording")) {
        recBtn.classList.remove("is-recording");
        recBtn.innerHTML = `&#128308; Rec Mix`;
      }
    }

    // Periodic Windows SMTC position sync (1x/sec while playing)
    const now = Date.now();
    if (snap.playing && now - appState.lastMediaPush > 1500) {
      appState.lastMediaPush = now;
      const cur = appState.queue[appState.queueIndex];
      if (cur) pushWindowsMediaControls(cur, true, false);
    }

    drawWaveform();
    updateDesktopDualDeckUI(snap);
    if (window.DeckarrDJ) window.DeckarrDJ.onSnapshot(snap);
  }

  // === Views ===
  function switchView(view) {
    appState.activeView = view;
    appState.selectedSeriesId = null;
    document.querySelectorAll(".nav-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.view === view);
    });
    updateQueueBadges();
    renderCurrentView();
  }

  function renderCurrentView() {
    const view = appState.activeView;
    const titleEl = document.getElementById("page-title");
    const subEl = document.getElementById("page-subtitle");
    const actionsEl = document.getElementById("topbar-actions");
    const container = document.getElementById("view-container");
    actionsEl.innerHTML = "";

    if (view === "audio") {
      renderAudioSettingsView(titleEl, subEl, actionsEl, container);
      return;
    }
    if (view === "server") {
      renderServerThemeView(titleEl, subEl, actionsEl, container);
      return;
    }
    if (view === "queue") {
      renderQueueView(titleEl, subEl, actionsEl, container);
      return;
    }
    if (view === "offline") {
      renderOfflineCacheView(titleEl, subEl, actionsEl, container);
      return;
    }

    if (!appState.serverConnected || appState.cacheOverview?.settings?.offline_mode) {
      titleEl.textContent = appState.cacheOverview?.settings?.offline_mode ? "Offline Mode actief" : "Verbind met je Deckarr-server";
      subEl.textContent = appState.cacheOverview?.settings?.offline_mode
        ? "Je speelt direct vanuit je lokale Offline Bibliotheek — geen server nodig."
        : "Vul het adres van je TrueNAS Deckarr-server in of open je Offline Bibliotheek.";
      renderConnectPrompt(container);
      return;
    }

    if (appState.selectedSeriesId !== null) {
      renderSeriesDetailView(appState.selectedSeriesId, titleEl, subEl, actionsEl, container);
      return;
    }

    if (view === "loose") {
      renderLooseTracksView(titleEl, subEl, actionsEl, container);
      return;
    }

    if (view === "djsets") {
      renderDesktopDjSetsView(titleEl, subEl, actionsEl, container);
      return;
    }

    renderLibraryGridView(view, titleEl, subEl, actionsEl, container);
  }

  async function renderOfflineCacheView(titleEl, subEl, actionsEl, container) {
    titleEl.textContent = "Offline Bibliotheek & Smart Cache";
    subEl.textContent = "Speel gecachte tracks, gepinde Smart Crates, albums & DJ Sets 100% offline af met WASAPI & Dual-Deck DJ Mode.";
    actionsEl.innerHTML = `<button class="btn" id="btn-refresh-cache">&#8635; Vernieuwen</button>`;
    document.getElementById("btn-refresh-cache").onclick = () => refreshCacheOverview(false);

    const ov = (await refreshCacheOverview(true)) || appState.cacheOverview;
    if (!ov) {
      container.innerHTML = `<div class="empty-state">Offline Cache is alleen beschikbaar in de Desktop Player.</div>`;
      return;
    }

    const s = ov.settings || {};
    const maxBytes = Math.max(1, ov.max_bytes || 20 * 1024 ** 3);
    const pinPct = Math.min(100, ((ov.pinned_bytes || 0) / maxBytes) * 100);
    const autoPct = Math.min(100 - pinPct, ((ov.auto_bytes || 0) / maxBytes) * 100);

    const pj = ov.pin_job || {};
    const pinBannerHtml = pj.running
      ? `
        <div class="offline-pin-banner">
          <div>
            <strong>&#128204; Offline downloaden: ${esc(pj.collection_name)}</strong>
            <div class="muted small">${pj.done} / ${pj.total} tracks (${formatBytesShort(pj.bytes_downloaded)} gedownload${pj.skipped ? `, ${pj.skipped} al in cache` : ""}) — ${esc(pj.current_track || "")}</div>
          </div>
          <button class="btn btn-sm" id="btn-cancel-pin">Annuleer</button>
        </div>
      `
      : "";

    const colsHtml = (ov.collections || []).length
      ? `
        <div class="panel">
          <h2>&#128204; Gepinde Collecties (Offline Klaar)</h2>
          <div class="offline-col-grid">
            ${ov.collections
              .map((c) => {
                const cachedCount = (c.track_paths || []).filter((fp) =>
                  (ov.tracks || []).some((t) => t.file_path === fp)
                ).length;
                const kindLbl = c.kind === "crate" ? "📦 Smart Crate" : c.kind === "djset" ? "📡 DJ Set" : "💿 Album";
                return `
                  <div class="offline-col-card">
                    <div>
                      <div style="font-weight:700;">${esc(c.name)}</div>
                      <div class="muted small">${kindLbl} • ${cachedCount} / ${(c.track_paths || []).length} tracks lokaal</div>
                    </div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      <button class="btn btn-primary btn-sm" data-play-col="${esc(c.id)}">&#9654; Speel</button>
                      <button class="btn btn-sm" data-mix-col="${esc(c.id)}">&#127899; Mix Offline</button>
                      <button class="btn btn-sm" data-unpin-col="${esc(c.id)}">Unpin</button>
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>
        </div>
      `
      : "";

    const q = (appState.offlineSearch || "").trim().toLowerCase();
    const filteredTracks = (ov.tracks || []).filter((e) => {
      if (appState.offlineFilter === "pinned" && !e.pinned) return false;
      if (appState.offlineFilter === "auto" && e.pinned) return false;
      if (q) {
        const hay = `${e.meta?.artist || ""} ${e.meta?.title || ""} ${e.meta?.label || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    container.innerHTML = `
      ${pinBannerHtml}
      <div class="settings-grid">
        <div class="panel">
          <h2>&#128190; Smart Cache &amp; Offline Mode</h2>
          <div class="toggle-row">
            <div>
              <strong>Offline Mode (Geen server-verkeer)</strong>
              <span>Speel direct vanuit je lokale SSD-cache zonder verbinding met je TrueNAS-server.</span>
            </div>
            <input type="checkbox" id="chk-offline-mode" ${s.offline_mode ? "checked" : ""} />
          </div>
          <div class="toggle-row">
            <div>
              <strong>Keep Played Music (Automatische Cache)</strong>
              <span>Bewaart automatisch afgespeelde FLAC/MP3 tracks + AI TrackSense analyse lokaal tot de GB-limiet.</span>
            </div>
            <input type="checkbox" id="chk-keep-played" ${s.keep_played ? "checked" : ""} />
          </div>
          <div class="field" style="margin-top:10px;">
            <label>Maximale Cache-limiet: <strong id="lbl-cache-gb">${Math.round(s.max_gb || 20)} GB</strong></label>
            <input type="range" id="sl-cache-gb" min="2" max="100" step="2" value="${Math.round(s.max_gb || 20)}" style="width:100%;accent-color:var(--accent);" />
          </div>
        </div>

        <div class="panel">
          <h2>&#128202; Lokale Opslag</h2>
          <div style="display:flex;justify-content:space-between;font-size:0.84rem;font-weight:600;">
            <span>${formatBytesShort(ov.total_bytes)} gebruikt</span>
            <span class="muted">Limiet: ${Math.round(s.max_gb || 20)} GB</span>
          </div>
          <div class="cache-meter-track">
            <div class="cache-meter-pinned" style="width:${pinPct.toFixed(1)}%"></div>
            <div class="cache-meter-auto" style="width:${autoPct.toFixed(1)}%"></div>
          </div>
          <div class="muted small" style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <span>&#128204; Gepind: ${ov.pinned_tracks} tracks (${formatBytesShort(ov.pinned_bytes)})</span>
            <span>&#128338; Auto-Cache: ${ov.auto_cached_tracks} tracks (${formatBytesShort(ov.auto_bytes)})</span>
          </div>
          <div class="muted small" style="margin-top:8px;word-break:break-all;">Map: <code>${esc(ov.cache_dir)}</code></div>
          <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;">
            <button class="btn btn-sm" id="btn-clear-auto">Wis Auto-Cache (houd gepinde)</button>
            <button class="btn btn-sm" id="btn-clear-all" style="border-color:rgba(248,113,113,0.5);color:var(--danger);">Wis volledige cache</button>
          </div>
        </div>
      </div>

      ${colsHtml}

      <div class="panel">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
          <h2 style="margin:0;">&#127925; Lokale Offline Tracks (${filteredTracks.length})</h2>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            <input class="input" id="offline-search" placeholder="Zoek offline track..." value="${esc(appState.offlineSearch)}" style="width:190px;" />
            <button class="btn btn-sm ${appState.offlineFilter === "all" ? "btn-primary" : ""}" data-off-f="all">Alle (${ov.total_tracks})</button>
            <button class="btn btn-sm ${appState.offlineFilter === "pinned" ? "btn-primary" : ""}" data-off-f="pinned">Gepind (${ov.pinned_tracks})</button>
            <button class="btn btn-sm ${appState.offlineFilter === "auto" ? "btn-primary" : ""}" data-off-f="auto">Auto (${ov.auto_cached_tracks})</button>
            ${filteredTracks.length ? `<button class="btn btn-primary btn-sm" id="btn-offline-automix">&#127899; Mix Offline</button>` : ""}
          </div>
        </div>
        ${
          filteredTracks.length
            ? `<table class="track-table">
                <thead>
                  <tr>
                    <th style="width:38px;"></th>
                    <th>Track</th>
                    <th style="width:82px;">BPM</th>
                    <th style="width:68px;">Key</th>
                    <th style="width:84px;">Grootte</th>
                    <th style="width:130px;">Decks / Pin</th>
                  </tr>
                </thead>
                <tbody>
                  ${filteredTracks
                    .slice(0, 300)
                    .map((e, i) => {
                      const m = e.meta || {};
                      return `
                        <tr data-off-idx="${i}" style="cursor:pointer;">
                          <td>&#9654;</td>
                          <td><strong>${esc(m.label || m.title || e.file_path)}</strong> ${e.has_analysis ? `<span class="badge" title="AI TrackSense offline gecached">AI ✓</span>` : ""}</td>
                          <td>${m.bpm ? `<span class="badge accent">${Math.round(m.bpm)}</span>` : `<span class="muted">—</span>`}</td>
                          <td>${m.camelot_key ? `<span class="badge purple">${esc(m.camelot_key)}</span>` : `<span class="muted">—</span>`}</td>
                          <td class="muted">${formatBytesShort(e.size_bytes)}</td>
                          <td style="white-space:nowrap;">
                            <button class="deck-load-btn load-a" data-off-a="${i}" title="Laad in Deck A">A</button>
                            <button class="deck-load-btn load-b" data-off-b="${i}" title="Laad in Deck B">B</button>
                            <button class="q-mini-btn ${e.pinned ? "primary" : ""}" data-off-pin="${i}" title="${e.pinned ? "Losmaken" : "Pin permanent offline"}">${e.pinned ? "📌" : "Pin"}</button>
                          </td>
                        </tr>`;
                    })
                    .join("")}
                </tbody>
              </table>`
            : `<div class="empty-state">Nog geen tracks in de offline cache. Speel tracks af met <strong>Keep Played Music</strong> aan of klik op <strong>📌 Pin Offline</strong> bij een Smart Crate, Album of DJ Set!</div>`
        }
      </div>
    `;

    const saveCacheCfg = async (patch) => {
      const next = { ...s, ...patch };
      appState.cacheOverview = await invoke("update_cache_settings", { settings: next });
      updateServerStatusUI();
      renderCurrentView();
    };
    document.getElementById("chk-offline-mode").onchange = (e) => saveCacheCfg({ offline_mode: e.target.checked });
    document.getElementById("chk-keep-played").onchange = (e) => saveCacheCfg({ keep_played: e.target.checked });
    const slGb = document.getElementById("sl-cache-gb");
    slGb.oninput = () => {
      document.getElementById("lbl-cache-gb").textContent = `${slGb.value} GB`;
    };
    slGb.onchange = () => saveCacheCfg({ max_gb: parseFloat(slGb.value) });

    const cancelBtn = document.getElementById("btn-cancel-pin");
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        await invoke("cancel_pin_job");
        toast("Offline download wordt geannuleerd...", "info");
      };
    }
    document.getElementById("btn-clear-auto").onclick = async () => {
      appState.cacheOverview = await invoke("clear_offline_cache", { includePinned: false });
      toast("Auto-cache gewist (gepinde collecties bewaard).", "success");
      renderCurrentView();
    };
    document.getElementById("btn-clear-all").onclick = async () => {
      if (!window.confirm("Weet je zeker dat je ALLE offline gecachte en gepinde bestanden van je schijf wilt verwijderen?")) return;
      appState.cacheOverview = await invoke("clear_offline_cache", { includePinned: true });
      toast("Volledige offline cache gewist.", "info");
      renderCurrentView();
    };

    const entryToQueueItem = (e) => ({
      ...(e.meta || {}),
      file_path: e.file_path,
      label: e.meta?.label || `${e.meta?.artist || ""} — ${e.meta?.title || e.file_path}`,
    });

    const getCollectionTracks = (colId) => {
      const col = (ov.collections || []).find((c) => c.id === colId);
      if (!col) return [];
      const byPath = new Map((ov.tracks || []).map((t) => [t.file_path, t]));
      return (col.track_paths || []).map((fp) => byPath.get(fp)).filter(Boolean).map(entryToQueueItem);
    };

    container.querySelectorAll("[data-play-col]").forEach((btn) => {
      btn.onclick = () => {
        const q = getCollectionTracks(btn.dataset.playCol);
        if (q.length) playQueue(q, 0);
      };
    });
    container.querySelectorAll("[data-mix-col]").forEach((btn) => {
      btn.onclick = async () => {
        const q = getCollectionTracks(btn.dataset.mixCol);
        if (!q.length) return;
        await syncAudioSettings({ mode: "automix", auto_dj: false });
        playQueue(q, 0);
        toast(`🎛 Offline DJ Mix gestart (${q.length} tracks)`, "success");
      };
    });
    container.querySelectorAll("[data-unpin-col]").forEach((btn) => {
      btn.onclick = async () => {
        appState.cacheOverview = await invoke("unpin_collection", {
          collectionId: btn.dataset.unpinCol,
          deleteUnpinnedFiles: false,
        });
        toast("Collectie losgemaakt (bestanden blijven in auto-cache tot budget vol is).", "info");
        renderCurrentView();
      };
    });

    document.getElementById("offline-search").oninput = (e) => {
      appState.offlineSearch = e.target.value;
      renderCurrentView();
    };
    container.querySelectorAll("[data-off-f]").forEach((btn) => {
      btn.onclick = () => {
        appState.offlineFilter = btn.dataset.offF;
        renderCurrentView();
      };
    });
    const mixAllBtn = document.getElementById("btn-offline-automix");
    if (mixAllBtn) {
      mixAllBtn.onclick = async () => {
        const q = filteredTracks.map(entryToQueueItem);
        await syncAudioSettings({ mode: "automix", auto_dj: false });
        playQueue(q, 0);
        toast(`🎛 Offline Automix gestart (${q.length} lokale tracks)`, "success");
      };
    }

    container.querySelectorAll("tr[data-off-idx]").forEach((tr) => {
      tr.onclick = (e) => {
        if (e.target.closest("[data-off-a], [data-off-b], [data-off-pin]")) return;
        const i = parseInt(tr.dataset.offIdx, 10);
        playQueue(filteredTracks.map(entryToQueueItem), i);
      };
    });
    container.querySelectorAll("[data-off-a]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const item = filteredTracks[parseInt(btn.dataset.offA, 10)];
        if (item) loadTrackIntoDeck(0, entryToQueueItem(item));
      };
    });
    container.querySelectorAll("[data-off-b]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const item = filteredTracks[parseInt(btn.dataset.offB, 10)];
        if (item) loadTrackIntoDeck(1, entryToQueueItem(item));
      };
    });
    container.querySelectorAll("[data-off-pin]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const item = filteredTracks[parseInt(btn.dataset.offPin, 10)];
        if (!item) return;
        appState.cacheOverview = await invoke("set_track_pinned", {
          filePath: item.file_path,
          pinned: !item.pinned,
        });
        renderCurrentView();
      };
    });
  }

  async function renderDesktopDjSetsView(titleEl, subEl, actionsEl, container) {
    titleEl.textContent = "DJ Sets & Radio Shows";
    subEl.textContent = "Gedownloade SoundCloud, Mixcloud & YouTube DJ sets van je Deckarr-server — direct afspeelbaar via Native WASAPI.";
    actionsEl.innerHTML = `<button class="btn" id="btn-reload-djsets">&#8635; Vernieuwen</button>`;
    document.getElementById("btn-reload-djsets").onclick = () => loadDesktopDjSets();

    const playable = (appState.djSets || []).filter((s) => s.audio_exists);
    if (!playable.length) {
      container.innerHTML = `<div class="empty-state">Nog geen DJ Sets gedownload op je server. Download SoundCloud / Mixcloud / YouTube sets in de Deckarr Web UI onder <strong>DJ Sets &amp; Radio</strong>.</div>`;
      return;
    }

    container.innerHTML = `
      <div class="panel" style="padding:8px 12px;">
        <table class="track-table">
          <thead>
            <tr>
              <th style="width:42px;"></th>
              <th>DJ / Show — Titel</th>
              <th style="width:110px;">Platform</th>
              <th style="width:82px;">Duur</th>
              <th style="width:86px;">Chapters</th>
              <th style="width:94px;">Decks</th>
            </tr>
          </thead>
          <tbody>
            ${playable
              .map(
                (s, i) => `
              <tr data-djs-idx="${i}" style="cursor:pointer;">
                <td>&#9654; ${i + 1}</td>
                <td><strong>${esc(s.uploader || "DJ Set")}</strong> — ${esc(s.title)}</td>
                <td class="muted">${esc(s.platform || "")}</td>
                <td class="muted">${formatTime(s.duration_sec || 0)}</td>
                <td>${s.track_count ? `<span class="badge accent">${s.track_count} tracks</span>` : `<span class="muted">—</span>`}</td>
                <td style="white-space:nowrap;">
                  <button class="deck-load-btn load-a" data-djs-a="${i}" title="Laad in Deck A">A</button>
                  <button class="deck-load-btn load-b" data-djs-b="${i}" title="Laad in Deck B">B</button>
                  <button class="q-mini-btn" data-djs-pin="${i}" title="Pin deze DJ Set voor Offline gebruik">&#128204;</button>
                </td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;

    const toQueueItem = (s) => ({
      file_path: s.local_audio_path,
      artist: s.uploader || "DJ Set",
      title: s.title,
      album: "DJ Sets",
      label: `${s.uploader ? `${s.uploader} — ` : ""}${s.title}`,
      cover_url: s.cover_url || "",
      format: (s.audio_format || "MP3").toUpperCase(),
      is_mixed_album: true,
    });

    container.querySelectorAll("tr[data-djs-idx]").forEach((tr) => {
      tr.onclick = (e) => {
        if (e.target.closest("[data-djs-a], [data-djs-b], [data-djs-pin]")) return;
        const i = parseInt(tr.dataset.djsIdx, 10);
        if (playable[i]) playQueue([toQueueItem(playable[i])], 0);
      };
    });
    container.querySelectorAll("[data-djs-pin]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const s = playable[parseInt(btn.dataset.djsPin, 10)];
        if (s) pinCollectionOffline(`djset:${s.id}`, "djset", `${s.uploader || "DJ Set"} — ${s.title}`, [toQueueItem(s)]);
      };
    });
    container.querySelectorAll("[data-djs-a]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const i = parseInt(btn.dataset.djsA, 10);
        if (playable[i]) loadTrackIntoDeck(0, toQueueItem(playable[i]));
      };
    });
    container.querySelectorAll("[data-djs-b]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const i = parseInt(btn.dataset.djsB, 10);
        if (playable[i]) loadTrackIntoDeck(1, toQueueItem(playable[i]));
      };
    });
  }

  function renderConnectPrompt(container) {
    container.innerHTML = `
      <div class="connect-card">
        <h2>&#127911; Verbinden met Deckarr Server</h2>
        <p class="muted" style="margin-bottom:16px;">
          Deckarr Desktop speelt direct en zonder browser-beperkingen af via Windows WASAPI, terwijl je TrueNAS-server al je muziek, AI-structuur en Auto-DJ aanlevert.
        </p>
        <div class="field">
          <label>Deckarr Server URL</label>
          <input class="input" id="quick-server-url" style="width:100%;" placeholder="http://truenas.local:8687" value="${esc(appState.serverUrl)}" />
        </div>
        <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap;">
          <button class="btn btn-primary" id="btn-quick-connect">Verbinden</button>
          ${appState.cacheOverview && appState.cacheOverview.total_tracks > 0 ? `<button class="btn btn-primary" id="btn-open-offline-now">&#128190; Open Offline Bibliotheek (${appState.cacheOverview.total_tracks})</button>` : ""}
          <button class="btn" id="btn-open-audio-first">&#128266; Audio / DAC instellen</button>
        </div>
      </div>
    `;
    document.getElementById("btn-quick-connect").onclick = () => {
      connectServer(document.getElementById("quick-server-url").value);
    };
    const offNowBtn = document.getElementById("btn-open-offline-now");
    if (offNowBtn) offNowBtn.onclick = () => switchView("offline");
    document.getElementById("quick-server-url").onkeydown = (e) => {
      if (e.key === "Enter") connectServer(e.target.value);
    };
    document.getElementById("btn-open-audio-first").onclick = () => switchView("audio");
  }

  function renderLibraryGridView(view, titleEl, subEl, actionsEl, container) {
    const labels = {
      artist: ["Artist Albums", "Studioalbums per artiest op je Deckarr-server."],
      mixed: ["Series (Mixed)", "Doorlopende mix-series — spelen altijd automatisch 0 ms Gapless af."],
      unmixed: ["Series (Unmixed)", "Ongemixte / extended mix-series — ideaal voor Native DJ Automix."],
      compilation: ["Compilations", "Elektronische compilaties in je bibliotheek."],
    };
    const [t, s] = labels[view] || ["Bibliotheek", ""];
    titleEl.textContent = t;
    subEl.textContent = s;

    actionsEl.innerHTML = `
      <input class="input" id="lib-search" placeholder="Zoeken..." value="${esc(appState.searchQuery)}" style="width:220px;" />
      <button class="btn" id="btn-reload-lib">&#8635; Vernieuwen</button>
    `;
    document.getElementById("lib-search").oninput = (e) => {
      appState.searchQuery = e.target.value;
      paintLibraryGrid(view, container);
    };
    document.getElementById("btn-reload-lib").onclick = () => loadLibraryOverview();

    paintLibraryGrid(view, container);
  }

  function paintLibraryGrid(view, container) {
    const q = (appState.searchQuery || "").trim().toLowerCase();
    let items = appState.seriesList.filter((s) => {
      if (view === "artist") return s.entry_kind === "artist" && s.imported_releases > 0;
      if (view === "mixed") return s.entry_kind === "series" && s.mixed_imported > 0;
      if (view === "unmixed") return s.entry_kind === "series" && s.unmixed_imported > 0;
      if (view === "compilation") return s.entry_kind === "compilation" && s.imported_releases > 0;
      return s.imported_releases > 0;
    });
    if (q) {
      items = items.filter((s) => (s.title || "").toLowerCase().includes(q));
    }

    if (!items.length) {
      container.innerHTML = `<div class="empty-state">Geen geïmporteerde albums gevonden in deze categorie.</div>`;
      return;
    }

    container.innerHTML = `
      <div class="card-grid">
        ${items
          .map((s) => {
            const cover = s.cover_url ? `<img src="${esc(serverAbsUrl(s.cover_url))}" alt="" loading="lazy" onerror="this.style.display='none'" />` : `<span class="cover-placeholder">&#128191;</span>`;
            const count = view === "mixed" ? s.mixed_imported : view === "unmixed" ? s.unmixed_imported : s.imported_releases;
            return `
              <div class="media-card" data-series-id="${s.id}">
                <div class="media-cover">${cover}</div>
                <div class="media-body">
                  <div class="media-title" title="${esc(s.title)}">${esc(s.title)}</div>
                  <div class="media-meta">
                    <span>${count} album${count === 1 ? "" : "s"}</span>
                    <span>${s.latest_year || ""}</span>
                  </div>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;

    container.querySelectorAll(".media-card").forEach((card) => {
      card.onclick = () => {
        appState.selectedSeriesId = parseInt(card.dataset.seriesId, 10);
        renderCurrentView();
      };
    });
  }

  async function renderSeriesDetailView(seriesId, titleEl, subEl, actionsEl, container) {
    titleEl.textContent = "Album laden...";
    subEl.textContent = "";
    actionsEl.innerHTML = `<button class="btn" id="btn-back-grid">&larr; Terug</button>`;
    document.getElementById("btn-back-grid").onclick = () => {
      appState.selectedSeriesId = null;
      renderCurrentView();
    };
    container.innerHTML = `<div class="empty-state">Releases ophalen...</div>`;

    try {
      const series = await api(`/api/series/${seriesId}`);
      titleEl.textContent = series.title;
      subEl.textContent = series.description ? series.description.slice(0, 140) : `${series.imported_releases} geïmporteerde releases`;

      const view = appState.activeView;
      const releases = (series.releases || []).filter((r) => {
        if (!r.local_path) return false;
        if (view === "mixed") return r.edition === "mixed";
        if (view === "unmixed") return r.edition === "unmixed";
        return true;
      });

      if (!releases.length) {
        container.innerHTML = `<div class="empty-state">Geen afspeelbare lokale releases in deze weergave.</div>`;
        return;
      }

      container.innerHTML = releases
        .map(
          (r) => `
          <div class="panel" id="rel-panel-${r.id}">
            <div style="display:flex;align-items:center;gap:14px;justify-content:space-between;flex-wrap:wrap;">
              <div style="display:flex;align-items:center;gap:12px;">
                ${r.cover_url ? `<img src="${esc(serverAbsUrl(r.cover_url))}" style="width:56px;height:56px;border-radius:8px;object-fit:cover;" />` : ""}
                <div>
                  <h3 style="margin:0;">${esc(r.title)}</h3>
                  <div class="muted small" style="margin-top:3px;">
                    ${r.year ? `${r.year} • ` : ""}${esc(r.edition || "standard")} ${r.mixer ? `• DJ: ${esc(r.mixer)}` : ""} • ${r.present_track_count || r.track_count} tracks
                  </div>
                </div>
              </div>
              <div style="display:flex;gap:8px;">
                <button class="btn btn-primary btn-sm" data-play-rel="${r.id}">&#9654; Speel album</button>
                <button class="btn btn-sm" data-pin-rel="${r.id}" data-pin-title="${esc(r.title)}" title="Pin dit hele album voor offline weergave">&#128204; Pin Offline</button>
                <button class="btn btn-sm" data-toggle-rel="${r.id}">Tracklist &#9662;</button>
              </div>
            </div>
            <div id="rel-tracks-${r.id}" class="hidden" style="margin-top:12px;"></div>
          </div>
        `
        )
        .join("");

      const inspectAndBuildQueue = async (relId) => {
        const data = await api(`/api/releases/${relId}/inspect`);
        const isMixed = data.edition === "mixed" || (data.release_type || "").toLowerCase() === "dj-mix";
        return (data.tracks || [])
          .filter((t) => t.file_path)
          .map((t) => ({
            file_path: t.file_path,
            artist: t.artist || "",
            title: t.title || "",
            album: data.title || "",
            cover_url: data.cover_url || "",
            label: `${t.artist} — ${t.title}`,
            format: t.format || "",
            bpm: t.bpm || null,
            camelot_key: t.camelot_key || "",
            is_mixed_album: isMixed || /\(mixed\)/i.test(t.title || ""),
          }));
      };

      container.querySelectorAll("[data-play-rel]").forEach((btn) => {
        btn.onclick = async () => {
          const rid = parseInt(btn.dataset.playRel, 10);
          btn.disabled = true;
          try {
            const q = await inspectAndBuildQueue(rid);
            if (q.length) await playQueue(q, 0);
            else toast("Geen audiobestanden gevonden in dit album.", "error");
          } catch (err) {
            toast(`Fout: ${err}`, "error");
          } finally {
            btn.disabled = false;
          }
        };
      });

      container.querySelectorAll("[data-pin-rel]").forEach((btn) => {
        btn.onclick = async () => {
          const rid = parseInt(btn.dataset.pinRel, 10);
          const rtitle = btn.dataset.pinTitle || `Album #${rid}`;
          btn.disabled = true;
          try {
            const q = await inspectAndBuildQueue(rid);
            if (q.length) await pinCollectionOffline(`album:${rid}`, "album", rtitle, q);
          } catch (err) {
            toast(`Fout: ${err}`, "error");
          } finally {
            btn.disabled = false;
          }
        };
      });

      container.querySelectorAll("[data-toggle-rel]").forEach((btn) => {
        btn.onclick = async () => {
          const rid = parseInt(btn.dataset.toggleRel, 10);
          const target = document.getElementById(`rel-tracks-${rid}`);
          if (!target.classList.contains("hidden")) {
            target.classList.add("hidden");
            return;
          }
          target.classList.remove("hidden");
          target.innerHTML = `<div class="muted small">Tracklist laden...</div>`;
          try {
            const q = await inspectAndBuildQueue(rid);
            target.innerHTML = `
              <table class="track-table">
                <thead><tr><th style="width:42px;">#</th><th>Track</th><th>BPM / Key</th><th>Formaat</th><th style="width:108px;">Decks / Radio</th></tr></thead>
                <tbody>
                  ${q
                    .map(
                      (t, i) => `
                    <tr data-q-idx="${i}" style="cursor:pointer;">
                      <td>&#9654; ${i + 1}</td>
                      <td><strong>${esc(t.artist)}</strong> — ${esc(t.title)}</td>
                      <td>${t.bpm ? `<span class="badge accent">${Math.round(t.bpm)}</span>` : ""} ${t.camelot_key ? `<span class="badge purple">${esc(t.camelot_key)}</span>` : ""}</td>
                      <td class="muted">${esc(t.format)}</td>
                      <td style="white-space:nowrap;">
                        <button class="deck-load-btn load-a" data-alb-deck-a="${i}" title="Laad in Deck A">A</button>
                        <button class="deck-load-btn load-b" data-alb-deck-b="${i}" title="Laad in Deck B">B</button>
                        ${!t.is_mixed_album ? `<button class="q-mini-btn" data-radio-q="${i}" title="Start DJ Radio vanaf deze track">&#128251;</button>` : ""}
                      </td>
                    </tr>
                  `
                    )
                    .join("")}
                </tbody>
              </table>
            `;
            target.querySelectorAll("tr[data-q-idx]").forEach((tr) => {
              tr.onclick = (e) => {
                if (e.target.closest("[data-radio-q], [data-alb-deck-a], [data-alb-deck-b]")) return;
                playQueue(q, parseInt(tr.dataset.qIdx, 10));
              };
            });
            target.querySelectorAll("[data-alb-deck-a]").forEach((btn) => {
              btn.onclick = (e) => {
                e.stopPropagation();
                const i = parseInt(btn.dataset.albDeckA, 10);
                if (q[i]) loadTrackIntoDeck(0, q[i]);
              };
            });
            target.querySelectorAll("[data-alb-deck-b]").forEach((btn) => {
              btn.onclick = (e) => {
                e.stopPropagation();
                const i = parseInt(btn.dataset.albDeckB, 10);
                if (q[i]) loadTrackIntoDeck(1, q[i]);
              };
            });
            target.querySelectorAll("[data-radio-q]").forEach((btn) => {
              btn.onclick = (e) => {
                e.stopPropagation();
                const i = parseInt(btn.dataset.radioQ, 10);
                if (q[i]) startDjRadioFromTrack(q[i], false);
              };
            });
          } catch (err) {
            target.innerHTML = `<div class="muted">Fout: ${esc(err)}</div>`;
          }
        };
      });

      // Auto-expand first album for instant Plexamp ergonomics
      if (releases.length === 1) {
        const firstToggle = container.querySelector(`[data-toggle-rel="${releases[0].id}"]`);
        if (firstToggle) firstToggle.click();
      }
    } catch (err) {
      container.innerHTML = `<div class="empty-state">Kon serie niet laden: ${esc(err)}</div>`;
    }
  }

  function trackMatchesDesktopCrate(t, crate) {
    if (!crate) return true;
    const q = String(crate.search || "").trim().toLowerCase();
    if (q && !`${t.artist || ""} ${t.title || ""} ${t.file_name || ""}`.toLowerCase().includes(q)) return false;
    if (crate.bpm_min !== null && crate.bpm_min !== undefined && crate.bpm_min !== "") {
      if (!t.bpm || Number(t.bpm) < Number(crate.bpm_min)) return false;
    }
    if (crate.bpm_max !== null && crate.bpm_max !== undefined && crate.bpm_max !== "") {
      if (!t.bpm || Number(t.bpm) > Number(crate.bpm_max)) return false;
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
      if (!fmt.includes("FLAC") && !fp.endsWith(".flac") && !fp.endsWith(".wav") && !fp.endsWith(".aiff") && !fp.endsWith(".alac")) return false;
    }
    if (crate.ai_only) {
      if (!t.ai_analyzed && !["ai_allin1", "manual", "dj_tag"].includes(t.cue_source)) return false;
    }
    if (crate.exclude_transcodes && t.is_transcode === true) return false;
    return true;
  }

  async function loadDesktopSmartCrates() {
    if (!appState.serverConnected) return;
    try {
      const res = await api("/api/smart-crates");
      appState.smartCrates = (res && Array.isArray(res.crates)) ? res.crates : [];
      appState.smartCratesLoaded = true;
      if (appState.activeView === "loose") renderCurrentView();
    } catch (_) {}
  }

  function getFilteredLoose() {
    const q = (appState.searchQuery || "").trim().toLowerCase();
    const minB = parseFloat(appState.looseBpmMin);
    const maxB = parseFloat(appState.looseBpmMax);
    const keyF = (appState.looseKey || "").trim().toUpperCase();
    const activeCrate = appState.smartCrates.find((c) => c.id === appState.activeSmartCrateId) || null;
    return appState.looseTracks.filter((t) => {
      if (activeCrate && !trackMatchesDesktopCrate(t, activeCrate)) return false;
      if (q && !`${t.artist} ${t.title} ${t.file_name || ""}`.toLowerCase().includes(q)) return false;
      if (!isNaN(minB) && (!t.bpm || t.bpm < minB)) return false;
      if (!isNaN(maxB) && (!t.bpm || t.bpm > maxB)) return false;
      if (keyF) {
        const toks = keyF.split(/[,;/\s]+/).map((s) => s.trim()).filter(Boolean);
        const ck = (t.camelot_key || "").toUpperCase();
        if (!toks.some((tok) => ck.includes(tok))) return false;
      }
      if (appState.looseEnergy && appState.looseEnergy.includes("-")) {
        const [eMin, eMax] = appState.looseEnergy.split("-").map((v) => parseInt(v, 10));
        const e = Number(t.energy_score);
        if (!Number.isFinite(e) || e < eMin || e > eMax) return false;
      }
      return true;
    });
  }

  function renderLooseTracksView(titleEl, subEl, actionsEl, container) {
    titleEl.textContent = "Loose Tracks";
    subEl.textContent = `${appState.looseTracks.length} losse tracks op je server — klaar voor Native WASAPI & Auto-DJ.`;

    actionsEl.innerHTML = `
      <input class="input" id="loose-q" placeholder="Zoek artiest / titel..." value="${esc(appState.searchQuery)}" style="width:190px;" />
      <input class="input" id="loose-bmin" placeholder="BPM min" value="${esc(appState.looseBpmMin)}" style="width:76px;" />
      <input class="input" id="loose-bmax" placeholder="BPM max" value="${esc(appState.looseBpmMax)}" style="width:76px;" />
      <input class="input" id="loose-key" placeholder="Key (8A)" value="${esc(appState.looseKey)}" style="width:78px;" />
      <select class="input" id="loose-energy" style="width:118px;">
        <option value="" ${!appState.looseEnergy ? "selected" : ""}>Energy: Alle</option>
        <option value="1-4" ${appState.looseEnergy === "1-4" ? "selected" : ""}>⚡ 1–4 Chill</option>
        <option value="5-6" ${appState.looseEnergy === "5-6" ? "selected" : ""}>⚡ 5–6 Warm-Up</option>
        <option value="7-8" ${appState.looseEnergy === "7-8" ? "selected" : ""}>⚡ 7–8 Club</option>
        <option value="9-10" ${appState.looseEnergy === "9-10" ? "selected" : ""}>⚡ 9–10 Peak</option>
      </select>
      <button class="btn" id="btn-loose-pin" title="Pin actieve Smart Crate of gefilterde tracks voor offline afspelen">&#128204; Pin Offline</button>
      <button class="btn btn-primary" id="btn-loose-dj">&#127911; Mix Selectie</button>
    `;

    const repaint = () => paintLooseTable(container);
    document.getElementById("loose-q").oninput = (e) => { appState.searchQuery = e.target.value; repaint(); };
    document.getElementById("loose-bmin").oninput = (e) => { appState.looseBpmMin = e.target.value; repaint(); };
    document.getElementById("loose-bmax").oninput = (e) => { appState.looseBpmMax = e.target.value; repaint(); };
    document.getElementById("loose-key").oninput = (e) => { appState.looseKey = e.target.value; repaint(); };
    document.getElementById("loose-energy").onchange = (e) => { appState.looseEnergy = e.target.value; repaint(); };
    document.getElementById("btn-loose-pin").onclick = () => {
      const list = getFilteredLoose().slice(0, 150).map(mapLooseToQueueItem);
      if (!list.length) return toast("Geen tracks in selectie.", "info");
      const activeCrate = appState.smartCrates.find((c) => c.id === appState.activeSmartCrateId) || null;
      const colId = activeCrate ? `crate:${activeCrate.id}` : `crate:selection-${Date.now()}`;
      const colName = activeCrate ? `${activeCrate.icon || "📦"} ${activeCrate.name}` : `Loose Selectie (${list.length})`;
      pinCollectionOffline(colId, "crate", colName, list);
    };
    document.getElementById("btn-loose-dj").onclick = async () => {
      const list = getFilteredLoose();
      if (!list.length) return;
      const activeCrate = appState.smartCrates.find((c) => c.id === appState.activeSmartCrateId) || null;
      if (activeCrate && activeCrate.set_arc) {
        setDesktopSetArc(activeCrate.set_arc);
      }
      await syncAudioSettings({ mode: "automix", auto_dj: true });
      const q = list.slice(0, 100).map(mapLooseToQueueItem);
      toast(`🎛 DJ Set gestart${activeCrate ? ` (${activeCrate.name})` : ""} — ${q.length} tracks`, "success");
      playQueue(q, 0);
    };

    if (!appState.looseLoaded && !appState.looseLoading && !appState.looseError) {
      loadLooseTracks(false);
    }
    if (!appState.smartCratesLoaded && appState.serverConnected) {
      loadDesktopSmartCrates();
    }

    paintLooseTable(container);
  }

  function mapLooseToQueueItem(t) {
    return {
      file_path: t.file_path,
      artist: t.artist || "",
      title: t.title || "",
      label: `${t.artist} — ${t.title}`,
      format: t.format || "",
      bpm: t.bpm || null,
      camelot_key: t.camelot_key || "",
      musical_key: t.musical_key || "",
      energy_score: t.energy_score ?? null,
      loudness_lufs: t.loudness_lufs ?? null,
      replaygain_db: t.replaygain_db ?? null,
      beat_offset_sec: t.beat_offset_sec ?? null,
      mix_in_sec: t.mix_in_sec ?? null,
      mix_out_sec: t.mix_out_sec ?? null,
      is_mixed_album: false,
    };
  }

  function paintLooseTable(container) {
    const list = getFilteredLoose();
    if (!appState.looseLoaded) {
      if (appState.looseError && !appState.looseLoading) {
        container.innerHTML = `
          <div class="empty-state">
            <div style="margin-bottom:10px;">Kon Loose Tracks niet laden: ${esc(appState.looseError)}</div>
            <button class="btn btn-primary" id="btn-retry-loose">&#128260; Opnieuw proberen</button>
          </div>
        `;
        const retryBtn = document.getElementById("btn-retry-loose");
        if (retryBtn) retryBtn.onclick = () => loadLooseTracks(true);
        return;
      }
      container.innerHTML = `<div class="empty-state">Loose Tracks laden...</div>`;
      return;
    }
    if (!list.length) {
      container.innerHTML = `<div class="empty-state">Geen tracks gevonden met dit filter.</div>`;
      return;
    }
    const curPath = appState.queue[appState.queueIndex]?.file_path || "";
    const visible = list.slice(0, 400);
    const cratesHtml = appState.smartCrates.length
      ? `
        <div class="desktop-crates-bar">
          <button class="desktop-crate-pill ${!appState.activeSmartCrateId ? "active" : ""}" data-crate-id="">
            &#128230; Alle Tracks <span class="desktop-crate-cnt">${appState.looseTracks.length}</span>
          </button>
          ${appState.smartCrates
            .map((c) => {
              const cnt = appState.looseTracks.reduce((acc, t) => acc + (trackMatchesDesktopCrate(t, c) ? 1 : 0), 0);
              const act = appState.activeSmartCrateId === c.id;
              return `<button class="desktop-crate-pill ${act ? "active" : ""}" data-crate-id="${esc(c.id)}">${esc(c.icon || "📦")} ${esc(c.name)} <span class="desktop-crate-cnt">${cnt}</span></button>`;
            })
            .join("")}
        </div>
      `
      : "";

    container.innerHTML = `
      ${cratesHtml}
      <div class="panel" style="padding:8px 12px;">
        <table class="track-table">
          <thead>
            <tr>
              <th style="width:42px;"></th>
              <th>Artiest — Titel</th>
              <th style="width:90px;">BPM</th>
              <th style="width:76px;">Key</th>
              <th style="width:74px;">Energy</th>
              <th style="width:86px;">Formaat</th>
              <th style="width:112px;">Decks / Radio</th>
            </tr>
          </thead>
          <tbody>
            ${visible
              .map((t, i) => {
                const isCur = t.file_path === curPath;
                return `
                  <tr class="${isCur ? "playing-row" : ""}" data-l-idx="${i}" style="cursor:pointer;">
                    <td>${isCur ? "&#9654;" : i + 1}</td>
                    <td><strong>${esc(t.artist)}</strong> — ${esc(t.title)}</td>
                    <td>${t.bpm ? `<span class="badge accent">${Math.round(t.bpm)}</span>` : `<span class="muted">—</span>`}</td>
                    <td>${t.camelot_key ? `<span class="badge purple">${esc(t.camelot_key)}</span>` : `<span class="muted">—</span>`}</td>
                    <td>${t.energy_score ? renderEnergyBadge(t.energy_score) : `<span class="muted">—</span>`}</td>
                    <td class="muted">${esc(t.format || "")}</td>
                    <td style="white-space:nowrap;">
                      <button class="deck-load-btn load-a" data-loose-deck-a="${i}" title="Laad in Deck A">A</button>
                      <button class="deck-load-btn load-b" data-loose-deck-b="${i}" title="Laad in Deck B">B</button>
                      <button class="q-mini-btn" data-loose-radio="${i}" title="Start Harmonische DJ Radio vanaf deze track">&#128251;</button>
                    </td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    `;

    container.querySelectorAll("[data-crate-id]").forEach((btn) => {
      btn.onclick = () => {
        appState.activeSmartCrateId = btn.dataset.crateId || null;
        paintLooseTable(container);
      };
    });
    container.querySelectorAll("tr[data-l-idx]").forEach((tr) => {
      tr.onclick = (e) => {
        if (e.target.closest("[data-loose-radio], [data-loose-deck-a], [data-loose-deck-b]")) return;
        const idx = parseInt(tr.dataset.lIdx, 10);
        const s = appState.audioSettings;
        if (s && s.mode === "automix" && s.auto_dj) {
          playQueue([mapLooseToQueueItem(visible[idx])], 0);
        } else {
          playQueue(visible.map(mapLooseToQueueItem), idx);
        }
      };
    });
    container.querySelectorAll("[data-loose-deck-a]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.looseDeckA, 10);
        if (visible[idx]) loadTrackIntoDeck(0, mapLooseToQueueItem(visible[idx]));
      };
    });
    container.querySelectorAll("[data-loose-deck-b]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.looseDeckB, 10);
        if (visible[idx]) loadTrackIntoDeck(1, mapLooseToQueueItem(visible[idx]));
      };
    });
    container.querySelectorAll("[data-loose-radio]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.looseRadio, 10);
        if (visible[idx]) startDjRadioFromTrack(mapLooseToQueueItem(visible[idx]), false);
      };
    });
  }

  function renderQueueView(titleEl, subEl, actionsEl, container) {
    const upcoming = appState.queueIndex >= 0 ? appState.queue.slice(appState.queueIndex + 1) : [];
    const cur = appState.queue[appState.queueIndex] || null;
    updateQueueBadges();

    titleEl.textContent = "Up Next & Live DJ Suggesties";
    subEl.textContent = `${upcoming.length} aankomend • ${appState.queue.length} totaal in wachtrij — herorden, skip of voeg live Camelot/BPM matches toe.`;
    actionsEl.innerHTML = `
      <select class="input" id="sel-q-arc" style="width:162px;padding:4px 8px;font-size:0.78rem;" title="DJ Set Arc (Energy 1–10 verloop)">
        <option value="auto" ${appState.setArc === "auto" ? "selected" : ""}>&#9878; Natural Flow</option>
        <option value="warmup" ${appState.setArc === "warmup" ? "selected" : ""}>&#127749; Warm-Up (4&#8594;7)</option>
        <option value="peak_time" ${appState.setArc === "peak_time" ? "selected" : ""}>&#128293; Peak-Time (8&#8594;10)</option>
        <option value="wave" ${appState.setArc === "wave" ? "selected" : ""}>&#127754; Wave (5&#8594;9&#8594;6)</option>
        <option value="afterhours" ${appState.setArc === "afterhours" ? "selected" : ""}>&#127769; Afterhours (6&#8594;3)</option>
      </select>
      <button class="btn btn-sm" id="btn-q-radio">&#128251; DJ Radio</button>
      <button class="btn btn-sm" id="btn-q-autofill">+ Auto-Fill 3</button>
      <button class="btn btn-sm" id="btn-q-clear" ${upcoming.length ? "" : "disabled"}>Wis Up Next</button>
      <button class="btn btn-sm" id="btn-stop-all">&#9632; Stop</button>
    `;

    document.getElementById("sel-q-arc").onchange = (e) => setDesktopSetArc(e.target.value);
    document.getElementById("btn-q-radio").onclick = () => {
      if (!cur) return startInfiniteAutoDj();
      startDjRadioFromTrack(
        {
          ...cur,
          bpm: appState.activeAnalysis?.bpm || cur.bpm || null,
          camelot_key: appState.activeAnalysis?.camelot_key || cur.camelot_key || "",
          energy_score: appState.activeAnalysis?.energy_score ?? cur.energy_score ?? null,
        },
        true
      );
    };
    document.getElementById("btn-q-autofill").onclick = async () => {
      const tail = appState.queue[appState.queue.length - 1] || cur;
      const played = appState.queue.map((t) => t && t.file_path).filter(Boolean).slice(-250);
      const artistGuess = tail?.artist || (tail?.label && tail.label.includes(" — ") ? tail.label.split(" — ")[0] : "");
      try {
        const res = await api("/api/audio/automix/pick", {
          method: "POST",
          body: {
            current_path: tail?.file_path || null,
            current_bpm: (tail === cur ? appState.activeAnalysis?.bpm : null) || tail?.bpm || null,
            current_camelot: (tail === cur ? appState.activeAnalysis?.camelot_key : null) || tail?.camelot_key || null,
            current_energy: (tail === cur ? appState.activeAnalysis?.energy_score : null) ?? tail?.energy_score ?? null,
            last_artist: artistGuess || null,
            played_paths: played,
            count: 3,
            set_arc: appState.setArc || "auto",
            set_step: Math.max(0, appState.queue.length),
          },
        });
        const tracks = (res && res.tracks) || [];
        if (!tracks.length) return toast("Geen extra passende tracks gevonden.", "info");
        const hadNone = appState.queueIndex === appState.queue.length - 1;
        appState.queue.push(...tracks);
        appState.djSuggestionsSeedKey = "";
        updateQueueBadges();
        if (hadNone && appState.queueIndex >= 0) preloadNextTrackForEngine(appState.queueIndex);
        renderCurrentView();
        refreshDesktopDjSuggestions(false);
        toast(`${tracks.length} harmonische Auto-DJ track(s) toegevoegd.`, "success");
      } catch (err) {
        toast(`Auto-Fill fout: ${err}`, "error");
      }
    };
    document.getElementById("btn-q-clear").onclick = () => {
      if (appState.queueIndex < 0) return;
      appState.queue = appState.queue.slice(0, appState.queueIndex + 1);
      appState.djSuggestionsSeedKey = "";
      updateQueueBadges();
      renderCurrentView();
      refreshDesktopDjSuggestions(false);
    };
    document.getElementById("btn-stop-all").onclick = async () => {
      if (invoke) await invoke("stop_all");
      toast("Speler gestopt", "info");
    };

    const curBpm = appState.activeAnalysis?.bpm || cur?.bpm;
    const curKey = appState.activeAnalysis?.camelot_key || cur?.camelot_key;
    const curEnergy = appState.activeAnalysis?.energy_score ?? cur?.energy_score ?? null;
    const currentHtml = cur
      ? `
        <div class="q-item is-current">
          <span style="color:var(--accent);">&#9654;</span>
          <div class="q-item-main">
            <div class="q-item-title">${esc(cur.label || cur.file_path)}</div>
            <div class="q-item-sub">
              <span class="badge bp">NU ACTIEF</span>
              ${curBpm ? `<span class="badge accent">${Math.round(curBpm)} BPM</span>` : ""}
              ${curKey ? `<span class="badge purple">${esc(curKey)}</span>` : ""}
              ${renderEnergyBadge(curEnergy)}
            </div>
          </div>
        </div>
      `
      : `<div class="muted small" style="padding:10px 4px;">Wachtrij is leeg. Start een album of klik op <strong>Start Auto DJ</strong>!</div>`;

    const upcomingHtml = upcoming.length
      ? upcoming
          .map((t, offset) => {
            const absIdx = appState.queueIndex + 1 + offset;
            const isNext = offset === 0;
            return `
              <div class="q-item ${isNext ? "is-next" : ""}">
                <div class="q-item-main" data-q-play="${absIdx}">
                  <div class="q-item-title"><span class="muted">${offset + 1}. </span>${esc(t.label || t.file_path)}</div>
                  <div class="q-item-sub">
                    ${isNext ? `<span class="badge accent">UP NEXT</span>` : ""}
                    ${t.bpm ? `<span>${Math.round(t.bpm)} BPM</span>` : ""}
                    ${t.camelot_key ? `<span class="badge purple">${esc(t.camelot_key)}</span>` : ""}
                    ${renderEnergyBadge(t.energy_score)}
                    ${t.match_reason ? `<span>${esc(t.match_reason)}</span>` : ""}
                  </div>
                </div>
                <div class="q-item-actions">
                  ${isNext ? `<button class="q-mini-btn primary" data-q-mixnow="1" title="Start beatlocked DJ overgang nu">&#127899;</button>` : ""}
                  <button class="q-mini-btn" data-q-up="${absIdx}" ${offset === 0 ? "disabled" : ""} title="Omhoog">&#9650;</button>
                  <button class="q-mini-btn" data-q-down="${absIdx}" ${offset === upcoming.length - 1 ? "disabled" : ""} title="Omlaag">&#9660;</button>
                  <button class="q-mini-btn danger" data-q-del="${absIdx}" title="Verwijder / Skip">&times;</button>
                </div>
              </div>
            `;
          })
          .join("")
      : `<div class="muted small" style="padding:14px 6px;text-align:center;">Geen aankomende tracks. Kies rechts uit <strong>Live DJ Suggesties</strong> of klik op <strong>+ Auto-Fill 3</strong>.</div>`;

    const anchorTrack = getDesktopSuggestionAnchor();
    const anchorLabel = anchorTrack ? (anchorTrack.label || anchorTrack.title || "Huidige track") : "Bibliotheek";

    let sugHtml = "";
    if (appState.djSuggestionsLoading) {
      sugHtml = `<div class="muted small" style="padding:18px;text-align:center;">Camelot Key, BPM &amp; Transition Brain scoren...</div>`;
    } else if (!appState.djSuggestions.length) {
      sugHtml = `<div class="muted small" style="padding:18px;text-align:center;">Geen suggesties gevonden. Klik op Ververs of controleer Loose Tracks.</div>`;
    } else {
      sugHtml = appState.djSuggestions
        .map((s, sIdx) => {
          const pct = typeof s.match_pct === "number" ? s.match_pct : 80;
          const tags = Array.isArray(s.match_tags) && s.match_tags.length
            ? s.match_tags.slice(0, 3).map((tg) => `<span class="sug-tag ${esc(tg.kind || "")}">${esc(tg.text)}</span>`).join("")
            : s.match_reason
              ? `<span class="sug-tag">${esc(s.match_reason)}</span>`
              : "";
          return `
            <div class="q-item">
              <div class="q-item-main" style="cursor:default;">
                <div class="q-item-title">
                  <span class="sug-pct">${pct}%</span>
                  <span style="margin-left:5px;">${esc(s.label)}</span>
                </div>
                <div class="q-item-sub">
                  ${s.bpm ? `<span class="badge accent">${Math.round(s.bpm)} BPM</span>` : ""}
                  ${s.camelot_key ? `<span class="badge purple">${esc(s.camelot_key)}</span>` : ""}
                  ${renderEnergyBadge(s.energy_score)}
                  ${tags}
                </div>
              </div>
              <div class="q-item-actions">
                <button class="deck-load-btn load-a" data-sug-deck-a="${sIdx}" title="Laad direct in Deck A">A</button>
                <button class="deck-load-btn load-b" data-sug-deck-b="${sIdx}" title="Laad direct in Deck B">B</button>
                <button class="q-mini-btn primary" data-sug-next="${sIdx}" title="Zet direct als volgende track (Deck B)">+ Volgende</button>
                <button class="q-mini-btn" data-sug-end="${sIdx}" title="Voeg toe aan einde wachtrij">+ Einde</button>
                <button class="q-mini-btn" data-sug-mix="${sIdx}" title="Zet als volgende en start direct DJ mix">&#127899;</button>
              </div>
            </div>
          `;
        })
        .join("");
    }

    container.innerHTML = `
      <div class="queue-split">
        <div class="panel">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
            <h2 style="margin:0;">&#127925; Wachtrij</h2>
            <span class="muted small">Klik om direct te spelen</span>
          </div>
          <div class="queue-card-list">
            ${currentHtml}
            ${upcomingHtml}
          </div>
        </div>

        <div class="panel">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;flex-wrap:wrap;">
            <div>
              <h2 style="margin:0;">&#10024; Live DJ Suggesties (Top 5)</h2>
              <div class="muted small" style="margin-top:2px;">Match op: <strong>${esc(anchorLabel)}</strong></div>
            </div>
            <div style="display:flex;gap:4px;align-items:center;">
              <button class="q-mini-btn ${appState.djSuggestAnchor === "current" ? "primary" : ""}" id="btn-sug-cur">Nu</button>
              <button class="q-mini-btn ${appState.djSuggestAnchor === "tail" ? "primary" : ""}" id="btn-sug-tail">Einde rij</button>
              <button class="q-mini-btn" id="btn-sug-refresh" title="5 nieuwe harmonische opties">&#128260;</button>
            </div>
          </div>
          <div class="queue-card-list">
            ${sugHtml}
          </div>
        </div>
      </div>
    `;

    // Wire queue actions
    container.querySelectorAll("[data-q-play]").forEach((el) => {
      el.onclick = () => loadQueueIndex(parseInt(el.dataset.qPlay, 10));
    });
    container.querySelectorAll("[data-q-mixnow]").forEach((btn) => {
      btn.onclick = async () => {
        await syncAudioSettings({ mode: "automix" });
        if (invoke) await invoke("trigger_mix_now");
        toast("🎛 DJ overgang gestart!", "info");
      };
    });
    const moveQueueIdx = (fromIdx, toIdx) => {
      const minI = appState.queueIndex + 1;
      if (fromIdx < minI || toIdx < minI || toIdx >= appState.queue.length) return;
      const [m] = appState.queue.splice(fromIdx, 1);
      appState.queue.splice(toIdx, 0, m);
      if (fromIdx === minI || toIdx === minI) preloadNextTrackForEngine(appState.queueIndex);
      updateQueueBadges();
      renderCurrentView();
    };
    container.querySelectorAll("[data-q-up]").forEach((btn) => {
      btn.onclick = () => {
        const i = parseInt(btn.dataset.qUp, 10);
        moveQueueIdx(i, i - 1);
      };
    });
    container.querySelectorAll("[data-q-down]").forEach((btn) => {
      btn.onclick = () => {
        const i = parseInt(btn.dataset.qDown, 10);
        moveQueueIdx(i, i + 1);
      };
    });
    container.querySelectorAll("[data-q-del]").forEach((btn) => {
      btn.onclick = () => {
        const i = parseInt(btn.dataset.qDel, 10);
        const minI = appState.queueIndex + 1;
        if (i < minI || i >= appState.queue.length) return;
        appState.queue.splice(i, 1);
        if (i === minI && appState.queue[minI]) preloadNextTrackForEngine(appState.queueIndex);
        updateQueueBadges();
        renderCurrentView();
      };
    });

    // Wire suggestions actions
    document.getElementById("btn-sug-cur").onclick = () => {
      appState.djSuggestAnchor = "current";
      appState.djSuggestionsSeedKey = "";
      refreshDesktopDjSuggestions(false);
    };
    document.getElementById("btn-sug-tail").onclick = () => {
      appState.djSuggestAnchor = "tail";
      appState.djSuggestionsSeedKey = "";
      refreshDesktopDjSuggestions(false);
    };
    document.getElementById("btn-sug-refresh").onclick = () => refreshDesktopDjSuggestions(true);

    const insertSug = async (sIdx, pos) => {
      const sug = appState.djSuggestions[sIdx];
      if (!sug || !sug.file_path) return;
      const item = {
        ...mapLooseToQueueItem(sug),
        label: sug.label || `${sug.artist || ""} — ${sug.title || ""}`,
        match_reason: sug.match_reason || "",
      };
      if (appState.queueIndex < 0 || !appState.queue.length) {
        await playQueue([item], 0);
        return;
      }
      if (pos === "next") {
        appState.queue.splice(appState.queueIndex + 1, 0, item);
        preloadNextTrackForEngine(appState.queueIndex);
        toast(`Volgende in Deck B: ${item.label}`, "success");
      } else {
        const hadNone = appState.queueIndex === appState.queue.length - 1;
        appState.queue.push(item);
        if (hadNone) preloadNextTrackForEngine(appState.queueIndex);
        toast(`Toegevoegd aan wachtrij: ${item.label}`, "success");
      }
      appState.djSuggestions.splice(sIdx, 1);
      updateQueueBadges();
      renderCurrentView();
      if (appState.djSuggestions.length < 3) {
        appState.djSuggestionsSeedKey = "";
        refreshDesktopDjSuggestions(false);
      }
    };

    container.querySelectorAll("[data-sug-deck-a]").forEach((btn) => {
      btn.onclick = () => {
        const s = appState.djSuggestions[parseInt(btn.dataset.sugDeckA, 10)];
        if (s) loadTrackIntoDeck(0, mapLooseToQueueItem(s));
      };
    });
    container.querySelectorAll("[data-sug-deck-b]").forEach((btn) => {
      btn.onclick = () => {
        const s = appState.djSuggestions[parseInt(btn.dataset.sugDeckB, 10)];
        if (s) loadTrackIntoDeck(1, mapLooseToQueueItem(s));
      };
    });
    container.querySelectorAll("[data-sug-next]").forEach((btn) => {
      btn.onclick = () => insertSug(parseInt(btn.dataset.sugNext, 10), "next");
    });
    container.querySelectorAll("[data-sug-end]").forEach((btn) => {
      btn.onclick = () => insertSug(parseInt(btn.dataset.sugEnd, 10), "end");
    });
    container.querySelectorAll("[data-sug-mix]").forEach((btn) => {
      btn.onclick = async () => {
        await insertSug(parseInt(btn.dataset.sugMix, 10), "next");
        await syncAudioSettings({ mode: "automix" });
        setTimeout(() => {
          if (invoke) invoke("trigger_mix_now").catch(() => {});
        }, 450);
      };
    });

    // Trigger initial suggestion fetch if stale
    if (appState.serverConnected && !appState.djSuggestionsLoading) {
      refreshDesktopDjSuggestions(false);
    }
  }

  const MIDI_LEARN_ACTIONS = [
    { id: "deck_a_play", label: "Deck A Play/Pause" },
    { id: "deck_a_cue", label: "Deck A Cue" },
    { id: "deck_a_sync", label: "Deck A Sync" },
    { id: "deck_a_pfl", label: "Deck A Headphone Cue" },
    { id: "deck_a_fader", label: "Deck A Fader" },
    { id: "deck_a_eq_high", label: "Deck A EQ High" },
    { id: "deck_a_eq_mid", label: "Deck A EQ Mid" },
    { id: "deck_a_eq_low", label: "Deck A EQ Low" },
    { id: "deck_a_filter", label: "Deck A Color Filter" },
    { id: "deck_a_tempo", label: "Deck A Tempo" },
    { id: "deck_b_play", label: "Deck B Play/Pause" },
    { id: "deck_b_cue", label: "Deck B Cue" },
    { id: "deck_b_sync", label: "Deck B Sync" },
    { id: "deck_b_pfl", label: "Deck B Headphone Cue" },
    { id: "deck_b_fader", label: "Deck B Fader" },
    { id: "deck_b_eq_high", label: "Deck B EQ High" },
    { id: "deck_b_eq_mid", label: "Deck B EQ Mid" },
    { id: "deck_b_eq_low", label: "Deck B EQ Low" },
    { id: "deck_b_filter", label: "Deck B Color Filter" },
    { id: "deck_b_tempo", label: "Deck B Tempo" },
    { id: "crossfader", label: "Crossfader" },
    { id: "cue_mix", label: "Headphone Cue Mix" },
    { id: "cue_volume", label: "Headphone Cue Vol" },
    { id: "master_volume", label: "Master Volume" },
    { id: "deck_a_load", label: "Load -> Deck A" },
    { id: "deck_b_load", label: "Load -> Deck B" },
  ];

  async function renderAudioSettingsView(titleEl, subEl, actionsEl, container) {
    titleEl.textContent = "Audio / DAC, Headphone Cue & USB-MIDI";
    subEl.textContent = "Windows WASAPI Master + 4-Kanaals / Dual-Device Headphone Cue (PFL), Pioneer DDJ-FLX4 MIDI & 64-bit DSP.";
    actionsEl.innerHTML = `<button class="btn" id="btn-refresh-dev">&#8635; Audio &amp; MIDI verversen</button>`;
    await Promise.all([refreshDevices(), refreshMidiState()]);

    const s = appState.audioSettings || {};
    const out = appState.engineSnap?.output;
    const ms = appState.midiStatus || {};
    const activeProf = appState.midiProfiles.find((p) => p.id === ms.active_profile_id) || appState.midiProfiles[0] || { bindings: [] };
    const routingMode = s.routing_mode || "stereo_only";

    container.innerHTML = `
      <div class="settings-grid">
        <div class="panel">
          <h2>&#128266; Windows WASAPI &amp; Headphone Cue (PFL)</h2>
          <div class="field">
            <label>Master Audio-uitgangsapparaat</label>
            <select class="input" id="sel-device" style="width:100%;">
              <option value="">Windows Standaardapparaat</option>
              ${appState.devices
                .map(
                  (d) => `<option value="${esc(d.id)}" ${d.id === s.device_id ? "selected" : ""}>${esc(d.name)}${d.supports_4ch ? " [4ch]" : ""}${d.is_default ? " (Standaard)" : ""}</option>`
                )
                .join("")}
            </select>
          </div>

          <div class="field">
            <label>&#127911; Headphone Cue (PFL) Audio Routing</label>
            <select class="input" id="sel-routing-mode" style="width:100%;">
              <option value="stereo_only" ${routingMode === "stereo_only" ? "selected" : ""}>Stereo Only (Alleen Master, 100% Bit-Perfect)</option>
              <option value="quad4ch" ${routingMode === "quad4ch" ? "selected" : ""}>4-Kanaals DJ Interface / DDJ-FLX4 (Ch 1–2 Master, Ch 3–4 Koptelefoon)</option>
              <option value="dual_device" ${routingMode === "dual_device" ? "selected" : ""}>2e Windows Audio-apparaat (Master DAC + aparte Koptelefoon DAC)</option>
              <option value="split_mono" ${routingMode === "split_mono" ? "selected" : ""}>Mono DJ Splitterkabel (Links = Master, Rechts = Koptelefoon Cue)</option>
            </select>
          </div>

          <div class="field ${routingMode === "dual_device" ? "" : "hidden"}" id="cue-dev-field">
            <label>Headphone Cue Apparaat (2e WASAPI uitgang)</label>
            <select class="input" id="sel-cue-device" style="width:100%;">
              <option value="">Kies koptelefoon-uitgang...</option>
              ${appState.devices
                .map(
                  (d) => `<option value="${esc(d.id)}" ${d.id === s.cue_device_id ? "selected" : ""}>${esc(d.name)}</option>`
                )
                .join("")}
            </select>
          </div>

          <div class="toggle-row">
            <div>
              <strong>WASAPI Exclusive Mode (Bit-Perfect DAC)</strong>
              <span>Omzeilt de Windows audio-mixer en stuurt native sample rate rechtstreeks naar je DAC/koptelefoonversterker.</span>
            </div>
            <input type="checkbox" id="chk-exclusive" ${s.wasapi_exclusive ? "checked" : ""} />
          </div>

          <div class="toggle-row">
            <div>
              <strong>Direct Bit-Perfect Bypass (DSP uit)</strong>
              <span>Schakelt EQ, ReplayGain, Crossfeed en Limiter uit voor 1:1 ongewijzigde FLAC-weergave.</span>
            </div>
            <input type="checkbox" id="chk-bypass" ${s.dsp_bypass ? "checked" : ""} />
          </div>

          <div class="panel" style="background:var(--bg-surface-2);margin:10px 0 0;padding:10px 12px;">
            <div class="small muted">Actieve verbinding:</div>
            <div style="font-weight:700;margin-top:3px;">${esc(out?.device_name || "—")}</div>
            <div style="color:var(--accent);font-size:0.82rem;margin-top:2px;">${esc(out?.format_label || "—")}</div>
            ${out?.cue_active ? `<div style="color:var(--success);font-size:0.78rem;margin-top:3px;">&#127911; Headphone Cue actief: ${esc(out.cue_device_name || out.routing_mode)}</div>` : ""}
            ${out?.warning ? `<div class="warning-banner">${esc(out.warning)}</div>` : ""}
          </div>
        </div>

        <div class="panel">
          <h2>&#127899; Playback &amp; Sample-Accurate DJ Automix</h2>
          <div class="field">
            <label>Afspeelmodus</label>
            <select class="input" id="sel-mode" style="width:100%;">
              <option value="direct" ${s.mode === "direct" ? "selected" : ""}>Direct (Pure passthrough)</option>
              <option value="gapless" ${s.mode === "gapless" ? "selected" : ""}>0 ms Gapless</option>
              <option value="crossfade" ${s.mode === "crossfade" ? "selected" : ""}>Smooth Crossfade</option>
              <option value="automix" ${s.mode === "automix" ? "selected" : ""}>🎛 DJ Automix (Beatgrid Phase-Lock)</option>
            </select>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div class="field">
              <label>Overgangsstijl</label>
              <select class="input" id="sel-style" style="width:100%;">
                <option value="smart" ${s.automix_style === "smart" ? "selected" : ""}>🧠 Smart Auto</option>
                <option value="bass_swap" ${s.automix_style === "bass_swap" ? "selected" : ""}>🎛 Classic Bass-Swap</option>
                <option value="echo_out" ${s.automix_style === "echo_out" ? "selected" : ""}>🌊 Echo Out (3/4b DJM)</option>
                <option value="filter_blend" ${s.automix_style === "filter_blend" ? "selected" : ""}>🎚 Dual Filter Blend</option>
                <option value="drop_swap" ${s.automix_style === "drop_swap" ? "selected" : ""}>⚡ Phrase Drop-Swap</option>
                <option value="wash" ${s.automix_style === "wash" ? "selected" : ""}>✨ Breakdown Wash</option>
              </select>
            </div>
            <div class="field">
              <label>Automix Lengte</label>
              <select class="input" id="sel-beats" style="width:100%;">
                <option value="16" ${s.automix_beats === 16 ? "selected" : ""}>16 Beats (4 maten)</option>
                <option value="32" ${s.automix_beats === 32 ? "selected" : ""}>32 Beats (8 maten)</option>
                <option value="64" ${s.automix_beats === 64 ? "selected" : ""}>64 Beats (16 maten)</option>
              </select>
            </div>
          </div>

          <div class="field">
            <label>DJ Set Arc (Auto-DJ Energy 1–10 verloop)</label>
            <select class="input" id="sel-set-arc" style="width:100%;">
              <option value="auto" ${appState.setArc === "auto" ? "selected" : ""}>⚖️ Natural Flow (soepele ±1 overgangen)</option>
              <option value="warmup" ${appState.setArc === "warmup" ? "selected" : ""}>🌅 Warm-Up (opbouw van E4 → E7)</option>
              <option value="peak_time" ${appState.setArc === "peak_time" ? "selected" : ""}>🔥 Peak-Time (constante club-energie E8–E10)</option>
              <option value="wave" ${appState.setArc === "wave" ? "selected" : ""}>🌊 Wave (festival-golf E5 → E9 → E6 → E10)</option>
              <option value="afterhours" ${appState.setArc === "afterhours" ? "selected" : ""}>🌙 Afterhours (rustig afbouwen E6 → E3)</option>
            </select>
          </div>

          <div class="field">
            <label>ReplayGain (EBU R128 met -1.0 dBTP bescherming)</label>
            <select class="input" id="sel-rg" style="width:100%;">
              <option value="off" ${s.replay_gain === "off" ? "selected" : ""}>Uit</option>
              <option value="lufs14" ${s.replay_gain === "lufs14" ? "selected" : ""}>-14 LUFS (Standaard)</option>
              <option value="lufs16" ${s.replay_gain === "lufs16" ? "selected" : ""}>-16 LUFS (Audiophile headroom)</option>
            </select>
          </div>

          <div class="toggle-row">
            <div><strong>Bauer Headphone Crossfeed</strong><span>Natuurlijker stereo-beeld voor lang luisteren op een koptelefoon.</span></div>
            <input type="checkbox" id="chk-crossfeed" ${s.crossfeed ? "checked" : ""} />
          </div>
          <div class="toggle-row">
            <div><strong>Infinite Auto-DJ</strong><span>Vraagt automatisch de best passende volgende track aan bij je Deckarr-server.</span></div>
            <input type="checkbox" id="chk-autodj" ${s.auto_dj ? "checked" : ""} />
          </div>
        </div>
      </div>

      <div class="panel">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
          <div>
            <h2 style="margin:0;">&#127929; USB-MIDI DJ Controller &amp; Pioneer DDJ-FLX4</h2>
            <div class="muted small" style="margin-top:2px;">Native Windows WinMM (sub-ms latency), plug-and-play DDJ-FLX4 14-bit mapping, LED/VU feedback &amp; MIDI Learn.</div>
          </div>
          <span class="badge ${ms.connected ? "bp" : ""}">${ms.connected ? `&#9989; ${esc(ms.device_name || "Verbonden")}${ms.output_connected ? " • LEDs" : ""}` : "Geen MIDI verbonden"}</span>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr auto;gap:10px;align-items:end;">
          <div class="field" style="margin:0;">
            <label>USB-MIDI Apparaat</label>
            <select class="input" id="sel-midi-device" style="width:100%;">
              <option value="">${appState.midiDevices.length ? "Kies MIDI-controller..." : "Geen USB-MIDI apparaten gedetecteerd"}</option>
              ${appState.midiDevices
                .filter((d) => d.has_input)
                .map(
                  (d) => `<option value="${esc(d.name)}" ${d.name === ms.device_name ? "selected" : ""}>${esc(d.name)}${d.is_ddj_flx4 ? " ★ DDJ-FLX4" : ""}</option>`
                )
                .join("")}
            </select>
          </div>
          <div class="field" style="margin:0;">
            <label>Controller Profiel</label>
            <select class="input" id="sel-midi-profile" style="width:100%;">
              ${appState.midiProfiles
                .map((p) => `<option value="${esc(p.id)}" ${p.id === ms.active_profile_id ? "selected" : ""}>${esc(p.name)} (${(p.bindings || []).length})</option>`)
                .join("")}
            </select>
          </div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-primary" id="btn-midi-connect">Verbind</button>
            ${ms.connected ? `<button class="btn" id="btn-midi-disconnect">Ontkoppel</button>` : ""}
          </div>
        </div>

        ${ms.last_message ? `<div class="muted small" style="margin-top:8px;">Laatste MIDI-signaal: <code>${esc(ms.last_message)}</code></div>` : ""}
        ${ms.learning_action ? `<div class="warning-banner" style="display:flex;align-items:center;justify-content:space-between;"><span>&#127929; <strong>MIDI Learn actief</strong> voor <strong>${esc(ms.learning_action)}</strong> — draai een knop of druk een toets op je controller...</span><button class="btn btn-sm" id="btn-midi-cancel-learn">Annuleer</button></div>` : ""}

        <details style="margin-top:10px;">
          <summary style="cursor:pointer;font-weight:600;font-size:0.84rem;color:var(--accent);">&#127899; MIDI Learn &amp; Custom Mapping (${(activeProf.bindings || []).length} koppelingen)</summary>
          <div class="midi-learn-grid">
            ${MIDI_LEARN_ACTIONS.map((act) => {
              const bind = (activeProf.bindings || []).find((b) => b.action === act.id);
              const isLearning = ms.learning_action === act.id;
              const bindText = bind
                ? `${bind.kind.toUpperCase()} Ch${bind.channel + 1} #${bind.control}`
                : "Niet gekoppeld";
              return `
                <div class="midi-learn-item ${isLearning ? "is-learning" : ""}">
                  <div>
                    <div style="font-weight:600;">${esc(act.label)}</div>
                    <div class="midi-bind-tag">${esc(bindText)}</div>
                  </div>
                  <button class="q-mini-btn ${isLearning ? "danger" : "primary"}" data-midi-learn="${esc(act.id)}">${isLearning ? "Wacht..." : "Learn"}</button>
                </div>
              `;
            }).join("")}
          </div>
        </details>
      </div>

      <div class="panel">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <h2 style="margin:0;">&#127898; 64-bit 10-Band EQ + 5 ms Lookahead True-Peak Limiter</h2>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${Object.entries(EQ_PRESETS)
              .map(([k, p]) => `<button class="btn btn-sm ${s.eq_preset === k ? "btn-primary" : ""}" data-eq-preset="${k}">${esc(p.name)}</button>`)
              .join("")}
          </div>
        </div>
        <div class="eq-grid">
          ${EQ_LABELS.map(
            (lbl, i) => `
            <div class="eq-col">
              <div class="eq-val" id="eq-val-${i}">${(s.eq_gains?.[i] || 0).toFixed(1)}</div>
              <input type="range" min="-12" max="12" step="0.5" value="${s.eq_gains?.[i] || 0}" data-eq-idx="${i}" />
              <div class="eq-freq">${lbl}</div>
            </div>
          `
          ).join("")}
        </div>
      </div>
    `;

    document.getElementById("btn-refresh-dev").onclick = () => renderCurrentView();
    document.getElementById("sel-device").onchange = async (e) => {
      await syncAudioSettings({ device_id: e.target.value });
      setTimeout(() => renderCurrentView(), 180);
    };
    document.getElementById("sel-routing-mode").onchange = async (e) => {
      await syncAudioSettings({ routing_mode: e.target.value });
      setTimeout(() => renderCurrentView(), 220);
    };
    const cueDevSel = document.getElementById("sel-cue-device");
    if (cueDevSel) {
      cueDevSel.onchange = async (e) => {
        await syncAudioSettings({ cue_device_id: e.target.value });
        setTimeout(() => renderCurrentView(), 220);
      };
    }
    const midiConnectBtn = document.getElementById("btn-midi-connect");
    if (midiConnectBtn) {
      midiConnectBtn.onclick = async () => {
        const name = document.getElementById("sel-midi-device")?.value;
        if (!name || !invoke) return toast("Kies eerst een USB-MIDI apparaat.", "info");
        try {
          const st = await invoke("connect_midi_device", { deviceName: name });
          appState.midiStatus = st;
          if (window.DeckarrDJ) window.DeckarrDJ.setMidiStatus(st);
          toast(`🎹 Verbonden met ${st.device_name || name}`, "success");
          renderCurrentView();
        } catch (err) {
          toast(`MIDI verbinding mislukt: ${err}`, "error");
        }
      };
    }
    const midiDiscBtn = document.getElementById("btn-midi-disconnect");
    if (midiDiscBtn) {
      midiDiscBtn.onclick = async () => {
        if (!invoke) return;
        const st = await invoke("disconnect_midi_device");
        appState.midiStatus = st;
        if (window.DeckarrDJ) window.DeckarrDJ.setMidiStatus(st);
        toast("USB-MIDI ontkoppeld.", "info");
        renderCurrentView();
      };
    }
    const midiProfSel = document.getElementById("sel-midi-profile");
    if (midiProfSel) {
      midiProfSel.onchange = async (e) => {
        if (!invoke) return;
        try {
          const st = await invoke("set_active_midi_profile", { profileId: e.target.value });
          appState.midiStatus = st;
          if (window.DeckarrDJ) window.DeckarrDJ.setMidiStatus(st);
          renderCurrentView();
        } catch (err) {
          toast(String(err), "error");
        }
      };
    }
    const cancelLearnBtn = document.getElementById("btn-midi-cancel-learn");
    if (cancelLearnBtn) {
      cancelLearnBtn.onclick = async () => {
        if (!invoke) return;
        appState.midiStatus = await invoke("cancel_midi_learn");
        renderCurrentView();
      };
    }
    container.querySelectorAll("[data-midi-learn]").forEach((btn) => {
      btn.onclick = async () => {
        if (!invoke) return;
        const act = btn.dataset.midiLearn;
        if (appState.midiStatus?.learning_action === act) {
          appState.midiStatus = await invoke("cancel_midi_learn");
        } else {
          appState.midiStatus = await invoke("start_midi_learn", { action: act });
          toast(`🎹 Beweeg nu een knop/fader op je MIDI-controller voor '${act}'...`, "info");
        }
        renderCurrentView();
      };
    });
    document.getElementById("chk-exclusive").onchange = async (e) => {
      await syncAudioSettings({ wasapi_exclusive: e.target.checked });
      setTimeout(() => renderCurrentView(), 180);
    };
    document.getElementById("chk-bypass").onchange = (e) => syncAudioSettings({ dsp_bypass: e.target.checked });
    document.getElementById("sel-mode").onchange = (e) => syncAudioSettings({ mode: e.target.value });
    document.getElementById("sel-style").onchange = (e) => syncAudioSettings({ automix_style: e.target.value });
    document.getElementById("sel-beats").onchange = (e) => syncAudioSettings({ automix_beats: parseInt(e.target.value, 10) });
    document.getElementById("sel-set-arc").onchange = (e) => setDesktopSetArc(e.target.value);
    document.getElementById("sel-rg").onchange = (e) => syncAudioSettings({ replay_gain: e.target.value });
    document.getElementById("chk-crossfeed").onchange = (e) => syncAudioSettings({ crossfeed: e.target.checked });
    document.getElementById("chk-autodj").onchange = (e) => syncAudioSettings({ auto_dj: e.target.checked });

    container.querySelectorAll("[data-eq-preset]").forEach((btn) => {
      btn.onclick = async () => {
        const p = EQ_PRESETS[btn.dataset.eqPreset];
        if (!p) return;
        await syncAudioSettings({ eq_preset: btn.dataset.eqPreset, preamp_db: p.preamp, eq_gains: [...p.gains] });
        renderCurrentView();
      };
    });

    container.querySelectorAll("[data-eq-idx]").forEach((sl) => {
      sl.oninput = () => {
        const idx = parseInt(sl.dataset.eqIdx, 10);
        const val = parseFloat(sl.value);
        document.getElementById(`eq-val-${idx}`).textContent = val.toFixed(1);
        const gains = [...(appState.audioSettings.eq_gains || [0, 0, 0, 0, 0, 0, 0, 0, 0, 0])];
        gains[idx] = val;
        syncAudioSettings({ eq_preset: "custom", eq_gains: gains });
      };
    });
  }

  function renderServerThemeView(titleEl, subEl, actionsEl, container) {
    titleEl.textContent = "Server & Thema";
    subEl.textContent = "Koppel je TrueNAS Deckarr-server en kies je favoriete Trance-thema.";
    const curTheme = document.documentElement.getAttribute("data-theme") || "asot";

    container.innerHTML = `
      <div class="panel">
        <h2>&#128279; Deckarr Server-verbinding</h2>
        <div class="field">
          <label>Deckarr Server URL (bijv. http://192.168.x.x:8687 of http://truenas.local:8687)</label>
          <div style="display:flex;gap:8px;">
            <input class="input" id="cfg-server-url" style="flex:1;" value="${esc(appState.serverUrl)}" placeholder="http://truenas.local:8687" />
            <button class="btn btn-primary" id="btn-save-server">Test &amp; Verbind</button>
          </div>
        </div>
        <div class="muted small">Status: ${appState.serverConnected ? `Verbonden met Deckarr v${esc(appState.serverVersion)}` : "Niet verbonden"}</div>
      </div>

      <div class="panel">
        <h2>&#127912; Thema</h2>
        <div class="theme-grid">
          ${THEMES.map(
            (t) => `
            <button class="theme-card ${t.id === curTheme ? "active" : ""}" data-theme-pick="${t.id}">
              <div>${esc(t.name)}</div>
              <div class="muted small" style="font-weight:400;margin-top:3px;">${esc(t.sub)}</div>
            </button>
          `
          ).join("")}
        </div>
      </div>
    `;

    document.getElementById("btn-save-server").onclick = () => {
      connectServer(document.getElementById("cfg-server-url").value);
    };
    container.querySelectorAll("[data-theme-pick]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.themePick;
        document.documentElement.setAttribute("data-theme", id);
        localStorage.setItem(LS_THEME, id);
        renderCurrentView();
        drawWaveform();
      };
    });
  }

  // === Initialization & Event Listeners ===
  async function init() {
    // Wire sidebar navigation
    document.querySelectorAll(".nav-item").forEach((el) => {
      el.onclick = () => switchView(el.dataset.view);
    });
    document.getElementById("btn-start-autodj").onclick = startInfiniteAutoDj;
    document.getElementById("sidebar-audio-card").onclick = () => switchView("audio");
    document.getElementById("sidebar-server-pill").onclick = () => switchView("server");
    document.getElementById("btn-mode-pill").onclick = () => switchView("audio");
    const qPill = document.getElementById("btn-queue-pill");
    if (qPill) qPill.onclick = () => switchView("queue");

    // Transport buttons
    document.getElementById("btn-play").onclick = async () => {
      if (!invoke) return;
      const playing = await invoke("toggle_play_pause");
      const cur = appState.queue[appState.queueIndex];
      if (cur) pushWindowsMediaControls(cur, playing, false);
    };
    document.getElementById("btn-prev").onclick = prevTrack;
    document.getElementById("btn-next").onclick = nextTrack;
    document.getElementById("btn-cue-in").onclick = () => saveCuePoint("in");
    document.getElementById("btn-cue-out").onclick = () => saveCuePoint("out");
    document.getElementById("btn-mix-now").onclick = async () => {
      if (!appState.queue.length) return startInfiniteAutoDj();
      await syncAudioSettings({ mode: "automix" });
      if (invoke) await invoke("trigger_mix_now");
      toast("🎛 Sample-accurate DJ overgang gestart!", "info");
    };
    const djModeBtn = document.getElementById("btn-dj-mode");
    if (djModeBtn) {
      djModeBtn.onclick = () => {
        if (window.DeckarrDJ) window.DeckarrDJ.toggle();
      };
    }
    const visBtn = document.getElementById("btn-vis-skins");
    if (visBtn) {
      visBtn.onclick = () => {
        if (window.DeckarrVisualizer) window.DeckarrVisualizer.toggle();
      };
    }
    const partyBtn = document.getElementById("btn-party-remote");
    if (partyBtn) {
      partyBtn.onclick = () => openDesktopPartyRemoteModal();
    }

    // Wire Fullscreen Interactive Player Skins & Club Visualizers (Desktop WASAPI telemetry + Live Audio Input)
    if (window.DeckarrVisualizer) {
      window.DeckarrVisualizer.init({
        toast,
        getNowPlaying() {
          const tr = appState.queue[appState.queueIndex] || null;
          const snap = appState.engineSnap;
          const coverUrl = tr
            ? (tr.cover_url ? serverAbsUrl(tr.cover_url) : serverAbsUrl(`/api/audio/artwork?path=${encodeURIComponent(tr.file_path)}`))
            : "";
          return {
            title: tr ? (tr.title || tr.label || "") : "Geen track actief",
            artist: tr ? (tr.artist || "") : "",
            coverUrl,
            bpm: appState.activeAnalysis?.bpm || tr?.bpm || null,
            camelotKey: appState.activeAnalysis?.camelot_key || tr?.camelot_key || "",
            energyScore: appState.activeAnalysis?.energy_score ?? tr?.energy_score ?? null,
            playing: Boolean(snap && snap.playing),
            positionSec: snap ? snap.position_sec || 0 : 0,
            durationSec: snap ? snap.duration_sec || 0 : 0,
          };
        },
        getAudioData() {
          const snap = appState.engineSnap;
          if (!snap) return { levelL: 0, levelR: 0 };
          const dbToNorm = (db) => Math.max(0, Math.min(1, ((Number(db) || -60) + 52) / 52));
          return {
            levelL: dbToNorm(snap.peak_l_db),
            levelR: dbToNorm(snap.peak_r_db),
          };
        },
        async togglePlay() {
          if (invoke) await invoke("toggle_play_pause");
        },
        async seek(sec) {
          if (invoke) await invoke("seek_active", { sec });
        },
        next: nextTrack,
        prev: prevTrack,
        async mixNow() {
          await syncAudioSettings({ mode: "automix" });
          if (invoke) await invoke("trigger_mix_now");
        },
      });
    }
    if (window.DeckarrDJ) {
      window.DeckarrDJ.init({
        openAudioSettings: () => switchView("audio"),
        toast,
        onCueMixChanged: (cueMix, cueVol) => {
          if (appState.audioSettings) {
            appState.audioSettings.cue_mix = cueMix;
            appState.audioSettings.cue_volume = cueVol;
            saveAudioSettingsLocal(appState.audioSettings);
          }
        },
        onCrossfaderCurveChanged: (curve) => {
          syncAudioSettings({ crossfader_curve: curve });
        },
      });
    }
    const recBtn = document.getElementById("btn-rec-mix");
    if (recBtn) {
      recBtn.onclick = async () => {
        if (!invoke) return;
        const isRec = Boolean(appState.engineSnap && appState.engineSnap.recording);
        if (isRec) {
          try {
            const sum = await invoke("stop_mix_recording");
            const mb = (sum.size_bytes / (1024 * 1024)).toFixed(1);
            toast(`💾 Mix opgeslagen (${mb} MB WAV + .cue, ${sum.track_count} tracks) in ${sum.folder}`, "success");
          } catch (err) {
            toast(`Opname stoppen mislukt: ${err}`, "error");
          }
          return;
        }
        const now = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const title = `Deckarr Live Mix ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}`;
        try {
          await invoke("start_mix_recording", { title, performer: "Deckarr Auto-DJ" });
          toast("🔴 Lossless WAV + .cue opname gestart (onafhankelijk van speaker-volume)!", "success");
        } catch (err) {
          toast(`Opname starten mislukt: ${err}`, "error");
        }
      };
    }

    const volSlider = document.getElementById("vol-slider");
    const muteBtn = document.getElementById("btn-mute");
    volSlider.oninput = () => {
      const v = parseFloat(volSlider.value);
      muteBtn.innerHTML = v === 0 ? "&#128263;" : "&#128266;";
      syncAudioSettings({ volume: v, muted: v === 0 });
    };
    muteBtn.onclick = () => {
      const nextMuted = !(appState.audioSettings && appState.audioSettings.muted);
      muteBtn.innerHTML = nextMuted ? "&#128263;" : "&#128266;";
      syncAudioSettings({ muted: nextMuted });
    };

    // Waveform pointer seek + Shift/Alt cuepoint saving
    const wrap = document.getElementById("waveform-wrap");
    const tip = document.getElementById("wave-tooltip");
    wrap.addEventListener("pointerdown", async (e) => {
      const dur = appState.engineSnap?.duration_sec || 0;
      if (dur <= 0) return;
      const rect = wrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const sec = ratio * dur;
      if (e.shiftKey) return saveCuePoint("in", sec);
      if (e.altKey) return saveCuePoint("out", sec);
      if (invoke) await invoke("seek_active", { sec });
    });
    wrap.addEventListener("pointermove", (e) => {
      const rect = wrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      appState.hoverRatio = ratio;
      const dur = appState.engineSnap?.duration_sec || 0;
      if (dur > 0) {
        const hoverSec = ratio * dur;
        let label = formatTime(hoverSec);
        const ana = appState.activeAnalysis;
        if (ana && Array.isArray(ana.segments)) {
          const seg = ana.segments.find((s) => s && hoverSec >= s.start && hoverSec <= s.end);
          const pal = seg ? SEG_PALETTE[(seg.label || "").toLowerCase()] : null;
          if (pal) label += ` • ${pal.label}`;
        }
        tip.textContent = label;
        tip.style.left = `${Math.max(4, Math.min(96, ratio * 100))}%`;
        tip.classList.remove("hidden");
      }
      drawWaveform();
    });
    wrap.addEventListener("pointerleave", () => {
      appState.hoverRatio = null;
      tip.classList.add("hidden");
      drawWaveform();
    });

    // Global keyboard shortcuts (Space / Left / Right)
    document.addEventListener("keydown", async (e) => {
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "Space") {
        e.preventDefault();
        if (invoke) await invoke("toggle_play_pause");
      } else if (e.key && e.key.toLowerCase() === "d" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (window.DeckarrDJ) window.DeckarrDJ.toggle();
      } else if (e.code === "ArrowRight" && appState.engineSnap?.duration_sec > 0 && invoke) {
        await invoke("seek_active", { sec: Math.min(appState.engineSnap.duration_sec, appState.engineSnap.position_sec + 5) });
      } else if (e.code === "ArrowLeft" && appState.engineSnap?.duration_sec > 0 && invoke) {
        await invoke("seek_active", { sec: Math.max(0, appState.engineSnap.position_sec - 5) });
      }
    });

    window.addEventListener("resize", drawWaveform);

    // Load native audio settings & devices
    if (invoke) {
      const defaults = await invoke("get_audio_settings");
      const saved = loadSavedAudioSettings();
      appState.audioSettings = saved ? { ...defaults, ...saved } : defaults;
      volSlider.value = String(appState.audioSettings.volume ?? 0.9);
      muteBtn.innerHTML = appState.audioSettings.muted ? "&#128263;" : "&#128266;";
      updateModePill();
      await invoke("update_audio_settings", { settings: appState.audioSettings }).catch(() => {});
      await Promise.all([refreshDevices(), refreshMidiState(), refreshCacheOverview(true)]);
    }

    // Subscribe to Rust engine & Windows SMTC / System Tray events
    if (listen) {
      await listen("deckarr://engine-event", async (event) => {
        const p = event.payload || {};
        if (p.kind === "need_preload") {
          preloadNextTrackForEngine(p.current_queue_index);
        } else if (p.kind === "track_ended") {
          await nextTrack();
        } else if (p.kind === "active_deck_changed") {
          const idx = p.queue_index;
          if (typeof idx === "number" && idx >= 0 && idx < appState.queue.length) {
            appState.queueIndex = idx;
            const tr = appState.queue[idx];
            if (tr._cachedAnalysis) {
              appState.activeAnalysis = { ...tr._cachedAnalysis, is_mixed_album: Boolean(tr.is_mixed_album) };
            } else {
              appState.activeAnalysis = {
                peaks: makePlaceholderWave(480),
                segments: [],
                downbeats: tr.downbeats || [],
                mix_in_sec: tr.mix_in_sec ?? null,
                mix_out_sec: tr.mix_out_sec ?? null,
                bpm: tr.bpm ?? null,
                camelot_key: tr.camelot_key || "",
                is_mixed_album: Boolean(tr.is_mixed_album),
              };
              api(`/api/audio/analyze?path=${encodeURIComponent(tr.file_path)}`)
                .then((data) => {
                  if (!data) return;
                  tr._cachedAnalysis = data;
                  if (appState.queueIndex === idx) {
                    appState.activeAnalysis = { ...data, is_mixed_album: Boolean(tr.is_mixed_album) };
                    updatePlayerHeaderUI(tr);
                    drawWaveform();
                  }
                })
                .catch(() => {});
            }
            updatePlayerHeaderUI(tr);
            updateQueueBadges();
            appState.djSuggestionsSeedKey = "";
            pushWindowsMediaControls(tr, true, false);
            if (window.DeckarrDJ) {
              const activeDeck = appState.engineSnap?.active_deck ?? 0;
              window.DeckarrDJ.setDeckAnalysis(activeDeck, tr, appState.activeAnalysis);
            }
            drawWaveform();
            if (appState.activeView === "queue" || appState.activeView === "loose") renderCurrentView();
          }
        } else if (p.kind === "media_command") {
          if (p.command === "toggle" && invoke) await invoke("toggle_play_pause");
          else if (p.command === "play" && invoke) await invoke("set_playing", { playing: true });
          else if (p.command === "pause" && invoke) await invoke("set_playing", { playing: false });
          else if (p.command === "stop" && invoke) await invoke("stop_all");
          else if (p.command === "next") await nextTrack();
          else if (p.command === "prev") await prevTrack();
          else if (p.command === "mix_now" && invoke) {
            await syncAudioSettings({ mode: "automix" });
            await invoke("trigger_mix_now");
          }
        }
      });

      // Subscribe to native USB-MIDI controller events (Browse, Load Deck A/B, Hot Cues, MIDI Learn, Hot-Plug)
      await listen("deckarr://midi-event", async (event) => {
        const p = event.payload || {};
        if (p.kind === "status_changed" && p.status) {
          appState.midiStatus = p.status;
          if (window.DeckarrDJ) window.DeckarrDJ.setMidiStatus(p.status);
          if (appState.activeView === "audio") renderCurrentView();
        } else if (p.kind === "learn_captured") {
          toast(`🎹 MIDI geleerd: ${p.action} → Ch${(p.channel || 0) + 1} #${p.control}`, "success");
          await refreshMidiState();
          if (appState.activeView === "audio") renderCurrentView();
        } else if (p.kind === "browse_scroll") {
          const rows = Array.from(document.querySelectorAll("#view-container tr[data-l-idx], #view-container tr[data-q-idx]"));
          if (!rows.length) return;
          appState.midiBrowseIdx = Math.max(0, Math.min(rows.length - 1, appState.midiBrowseIdx + (p.delta > 0 ? 1 : -1)));
          rows.forEach((r, idx) => r.classList.toggle("playing-row", idx === appState.midiBrowseIdx));
          rows[appState.midiBrowseIdx]?.scrollIntoView({ block: "nearest" });
        } else if (p.kind === "load_track") {
          const deck = p.deck === 1 ? 1 : 0;
          const visible = getFilteredLoose();
          const chosen = visible[appState.midiBrowseIdx] || visible[0] || appState.queue[appState.queueIndex + 1] || appState.queue[0];
          if (chosen) {
            await loadTrackIntoDeck(deck, chosen.label ? chosen : mapLooseToQueueItem(chosen));
          } else {
            toast("Open Loose Tracks om tracks met de controller te laden.", "info");
          }
        } else if (p.kind === "hot_cue") {
          const deck = p.deck === 1 ? 1 : 0;
          const ds = appState.engineSnap?.decks?.[deck];
          if (!ds || !ds.loaded || !invoke) return;
          const pad = p.pad || 1;
          const targetSec = pad === 1 ? ds.cue_sec : pad === 2 ? ds.duration_sec * 0.25 : pad === 3 ? ds.duration_sec * 0.5 : ds.duration_sec * 0.75;
          invoke("dj_deck_seek", { deckIdx: deck, sec: targetSec }).catch(() => {});
        }
      });
    }

    pollEngineLoop();

    if (appState.cacheOverview?.settings?.offline_mode) {
      updateServerStatusUI();
      switchView("offline");
    } else if (appState.serverUrl) {
      await connectServer(appState.serverUrl, true);
    } else {
      updateServerStatusUI();
      renderCurrentView();
    }
  }

  // === Desktop Party Session & Phone Remote Host ===
  function buildDesktopHostSessionState() {
    const tr = appState.queue[appState.queueIndex] || null;
    const snap = appState.engineSnap;
    const upNext = appState.queue.slice(appState.queueIndex + 1, appState.queueIndex + 16).map((t, off) => ({
      label: t.label || `${t.artist || ""} — ${t.title || ""}`,
      bpm: t.bpm || null,
      camelot_key: t.camelot_key || "",
      match_reason: t.match_reason || "",
      queue_index: appState.queueIndex + 1 + off,
    }));
    const coverUrl = tr
      ? (tr.cover_url || (tr.file_path ? `/api/audio/artwork?path=${encodeURIComponent(tr.file_path)}` : ""))
      : "";
    return {
      playing: Boolean(snap && snap.playing),
      position_sec: snap ? snap.position_sec || 0 : 0,
      duration_sec: snap ? snap.duration_sec || 0 : 0,
      title: tr ? (tr.title || tr.label || "") : "Geen track actief",
      artist: tr ? (tr.artist || "") : "",
      label: tr ? (tr.label || "") : "",
      cover_url: coverUrl,
      bpm: appState.activeAnalysis?.bpm || tr?.bpm || null,
      camelot_key: appState.activeAnalysis?.camelot_key || tr?.camelot_key || "",
      energy_score: appState.activeAnalysis?.energy_score ?? tr?.energy_score ?? null,
      volume: appState.audioSettings?.volume ?? 0.9,
      transition_status: snap?.transition_status || "",
      up_next: upNext,
    };
  }

  function updateDesktopPartyBtn() {
    const btn = document.getElementById("btn-party-remote");
    if (!btn) return;
    const ph = appState.partyHost;
    if (ph.code) {
      btn.classList.add("active");
      btn.innerHTML = `&#128225; ${ph.code} (${ph.guestCount})`;
    } else {
      btn.classList.remove("active");
      btn.innerHTML = `&#128225; Remote`;
    }
  }

  function connectDesktopPartyWs() {
    const ph = appState.partyHost;
    if (!ph.code || !ph.hostToken || !appState.serverUrl) return;
    if (ph.ws) { try { ph.ws.close(); } catch (_) {} }
    const wsBase = appState.serverUrl.replace(/^http/i, "ws");
    const ws = new WebSocket(`${wsBase}/ws/sessions/${ph.code}?role=host&token=${encodeURIComponent(ph.hostToken)}`);
    ph.ws = ws;
    const pushNow = () => {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ kind: "state_update", state: buildDesktopHostSessionState() })); } catch (_) {}
      }
    };
    ws.onopen = () => {
      pushNow();
      if (ph.pushTimer) clearInterval(ph.pushTimer);
      ph.pushTimer = setInterval(pushNow, 1000);
    };
    ws.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.kind === "session_state" && msg.session) {
          ph.guestCount = msg.session.guest_count || 0;
          ph.mode = msg.session.mode || ph.mode;
          updateDesktopPartyBtn();
        } else if (msg.kind === "host_command") {
          const cmd = msg.command;
          if (cmd === "jukebox_add" && msg.track?.file_path) {
            const slot = Math.max(0, Number(msg.fair_slot) || 0);
            const insertAt = Math.min(appState.queue.length, Math.max(0, appState.queueIndex + 1 + slot));
            if (!appState.queue.length || appState.queueIndex < 0) {
              await playQueue([msg.track], 0);
            } else {
              appState.queue.splice(insertAt, 0, msg.track);
              if (insertAt === appState.queueIndex + 1) preloadNextTrackForEngine(appState.queueIndex);
              updateQueueBadges();
              if (appState.activeView === "queue") renderCurrentView();
            }
            toast(`🎉 ${msg.guest_name || "Guest"} vroeg aan: ${msg.track.label}`, "success");
            if (ws.readyState === WebSocket.OPEN && msg.request_id) {
              ws.send(JSON.stringify({ kind: "request_dispatched", request_id: msg.request_id }));
            }
          } else if (cmd === "toggle" && invoke) await invoke("toggle_play_pause");
          else if (cmd === "play" && invoke) await invoke("set_playing", { playing: true });
          else if (cmd === "pause" && invoke) await invoke("set_playing", { playing: false });
          else if (cmd === "next") await nextTrack();
          else if (cmd === "prev") await prevTrack();
          else if (cmd === "mix_now" && invoke) {
            await syncAudioSettings({ mode: "automix" });
            await invoke("trigger_mix_now");
          } else if (cmd === "seek" && typeof msg.value === "number" && invoke) {
            await invoke("seek_active", { sec: msg.value });
          } else if (cmd === "volume" && typeof msg.value === "number") {
            const v = Math.max(0, Math.min(1, msg.value));
            const sl = document.getElementById("vol-slider");
            if (sl) sl.value = String(v);
            await syncAudioSettings({ volume: v, muted: v === 0 });
          } else if (cmd === "play_queue_idx" && typeof msg.value === "number") {
            if (msg.value >= 0 && msg.value < appState.queue.length) await loadQueueIndex(msg.value);
          }
          setTimeout(pushNow, 150);
        }
      } catch (_) {}
    };
    ws.onclose = () => {
      if (ph.pushTimer) { clearInterval(ph.pushTimer); ph.pushTimer = null; }
      if (ph.code) setTimeout(connectDesktopPartyWs, 2500);
    };
  }

  async function openDesktopPartyRemoteModal() {
    if (!appState.serverConnected) {
      return toast("Verbind eerst met je Deckarr-server voor Phone Remote / Party Sessions.", "error");
    }
    let modal = document.getElementById("desktop-party-modal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "desktop-party-modal";
      modal.style.cssText = "position:fixed;inset:0;z-index:2100;background:rgba(4,7,14,0.82);display:flex;align-items:center;justify-content:center;padding:18px;";
      modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
      document.body.appendChild(modal);
    }

    const ph = appState.partyHost;
    if (!ph.code) {
      modal.innerHTML = `
        <div class="panel" style="max-width:520px;width:100%;margin:0;">
          <h2>&#128225; Desktop Phone Remote &amp; Party Session</h2>
          <p class="muted small">Bedien je Windows WASAPI speler vanaf je telefoon op de bank (Session Remote) of host een feestje met eerlijke Jukebox-rotatie!</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;">
            <button class="btn btn-primary" data-dp-start="session">&#128241; Start Phone Remote</button>
            <button class="btn" data-dp-start="jukebox">&#127925; Start Jukebox</button>
            <button class="btn" data-dp-start="radio">&#128251; Start Radio</button>
            <button class="btn" id="dp-close">Sluit</button>
          </div>
        </div>
      `;
      modal.querySelector("#dp-close").onclick = () => modal.remove();
      modal.querySelectorAll("[data-dp-start]").forEach((btn) => {
        btn.onclick = async () => {
          try {
            const res = await api("/api/sessions", {
              method: "POST",
              body: { host_name: "Deckarr Desktop (WASAPI)", mode: btn.dataset.dpStart },
            });
            ph.code = res.code;
            ph.hostToken = res.host_token;
            ph.mode = res.mode;
            ph.shareUrl = `${appState.serverUrl}/session/${res.code}`;
            ph.qrUrl = serverAbsUrl(`/api/sessions/${res.code}/qr.svg?url=${encodeURIComponent(ph.shareUrl)}`);
            ph.guestCount = 0;
            updateDesktopPartyBtn();
            connectDesktopPartyWs();
            openDesktopPartyRemoteModal();
          } catch (err) {
            toast(`Sessie fout: ${err}`, "error");
          }
        };
      });
      return;
    }

    modal.innerHTML = `
      <div class="panel" style="max-width:540px;width:100%;margin:0;">
        <h2>&#128225; Actieve Sessie — Room ${esc(ph.code)}</h2>
        <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;margin-top:10px;">
          <img src="${esc(ph.qrUrl)}" style="width:170px;height:170px;border-radius:10px;background:#fff;padding:5px;" alt="QR" />
          <div style="flex:1;min-width:210px;display:flex;flex-direction:column;gap:8px;">
            <div class="muted small">Scan met je telefooncamera:</div>
            <input class="input" readonly value="${esc(ph.shareUrl)}" onclick="this.select()" />
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-sm ${ph.mode === "radio" ? "btn-primary" : ""}" data-dp-mode="radio">&#128251; Radio</button>
              <button class="btn btn-sm ${ph.mode === "jukebox" ? "btn-primary" : ""}" data-dp-mode="jukebox">&#127925; Jukebox</button>
              <button class="btn btn-sm ${ph.mode === "session" ? "btn-primary" : ""}" data-dp-mode="session">&#128241; Remote</button>
            </div>
            <div class="muted small">Verbonden gasten: <strong>${ph.guestCount}</strong></div>
          </div>
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:14px;">
          <button class="btn" id="dp-end" style="border-color:rgba(248,113,113,0.5);color:var(--danger);">Beëindig Sessie</button>
          <button class="btn btn-primary" id="dp-close">Sluit (blijft actief)</button>
        </div>
      </div>
    `;
    modal.querySelector("#dp-close").onclick = () => modal.remove();
    modal.querySelectorAll("[data-dp-mode]").forEach((btn) => {
      btn.onclick = async () => {
        await api(`/api/sessions/${ph.code}/mode`, {
          method: "PUT",
          body: { host_token: ph.hostToken, mode: btn.dataset.dpMode },
        });
        ph.mode = btn.dataset.dpMode;
        openDesktopPartyRemoteModal();
      };
    });
    modal.querySelector("#dp-end").onclick = async () => {
      const code = ph.code;
      const tok = ph.hostToken;
      ph.code = "";
      ph.hostToken = "";
      if (ph.pushTimer) clearInterval(ph.pushTimer);
      if (ph.ws) { try { ph.ws.close(); } catch (_) {} ph.ws = null; }
      updateDesktopPartyBtn();
      await api(`/api/sessions/${code}?host_token=${encodeURIComponent(tok)}`, { method: "DELETE" }).catch(() => {});
      modal.remove();
      toast("Sessie beëindigd.", "info");
    };
  }

  init();
})();
