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

  const appState = {
    serverUrl: (localStorage.getItem(LS_SERVER) || "").replace(/\/+$/, ""),
    serverConnected: false,
    serverVersion: "",
    activeView: "artist",
    selectedSeriesId: null,
    seriesList: [],
    looseTracks: [],
    looseLoaded: false,
    looseLoading: false,
    looseError: "",
    searchQuery: "",
    looseBpmMin: "",
    looseBpmMax: "",
    looseKey: "",
    devices: [],
    audioSettings: null,
    engineSnap: null,
    queue: [],
    queueIndex: -1,
    activeAnalysis: null,
    hoverRatio: null,
    requestSeq: 0,
    lastMediaPush: 0,
  };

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

  function updateServerStatusUI() {
    const dot = document.getElementById("server-dot");
    const txt = document.getElementById("server-status-text");
    if (!dot || !txt) return;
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

    // Fetch loose tracks in background (with proper retry/error state)
    loadLooseTracks(true);

    renderCurrentView();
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

  async function playQueue(tracks, startIdx = 0) {
    const valid = (tracks || []).filter((t) => t && t.file_path);
    if (!valid.length) return;
    appState.queue = valid;
    appState.queueIndex = Math.max(0, Math.min(startIdx, valid.length - 1));
    document.getElementById("badge-queue").textContent = String(appState.queue.length);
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

    // Fetch full waveform peaks + AI segments + downbeats + ReplayGain + BPM/Key
    try {
      const data = await api(`/api/audio/analyze?path=${encodeURIComponent(track.file_path)}`);
      if (seq !== appState.requestSeq) return;
      appState.activeAnalysis = {
        ...data,
        is_mixed_album: Boolean(track.is_mixed_album),
      };
      Object.assign(track, {
        bpm: data.bpm ?? track.bpm,
        camelot_key: data.camelot_key || track.camelot_key,
        musical_key: data.musical_key || track.musical_key,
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
      updatePlayerHeaderUI(track);
      drawWaveform();
    } catch (_) {}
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
          last_artist: artistGuess || null,
          played_paths: played,
          count: 1,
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
          document.getElementById("badge-queue").textContent = String(appState.queue.length);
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
        body: { played_paths: [], count: 6 },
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

  function drawWaveform() {
    const canvas = document.getElementById("waveform-canvas");
    const wrap = document.getElementById("waveform-wrap");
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

    const snap = appState.engineSnap;
    const dur = snap && snap.duration_sec > 0 ? snap.duration_sec : 0;
    const pos = snap ? snap.position_sec : 0;
    const progress = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;
    const ana = appState.activeAnalysis;

    const bassDbs = getBassGridDownbeats(ana, dur);
    const rawSegs = ana && Array.isArray(ana.segments) ? ana.segments : [];
    const filteredSegs = dur > 0 ? rawSegs.filter((s) => s && s.end > s.start && SEG_PALETTE[(s.label || "").toLowerCase()]) : [];
    const segs = snapSegmentsToDownbeats(filteredSegs, bassDbs);
    const hasTrackSense = segs.length > 0;
    const phraseFlags = computePhraseFlags(bassDbs, segs);
    const pxAt = (sec) => Math.round((sec / dur) * w);

    // Deep dark studio lane behind TrackSense waveforms so Drop / Break / Buildup colors pop sharply
    ctx.fillStyle = hasTrackSense ? "#0b0f17" : waveBg;
    ctx.fillRect(0, 0, w, h);

    const headerH = hasTrackSense ? 18 : 0;
    const waveTop = headerH;
    const waveH = h - headerH;
    const midY = waveTop + waveH * 0.5;
    const maxHalfH = waveH * 0.5 - 3;

    // 1. TrackSense tinted section lanes & header strip (pixel-locked to downbeats)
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

    // 2. High-res TrackSense waveform bars with glowing inner core
    const peaks = (ana && Array.isArray(ana.peaks) && ana.peaks.length) ? ana.peaks : makePlaceholderWave(640);
    const barCount = peaks.length;
    const step = w / barCount;
    const barW = Math.max(0.9, step - 0.25);

    const playedGrad = ctx.createLinearGradient(0, 0, w, 0);
    playedGrad.addColorStop(0, accent);
    playedGrad.addColorStop(1, accent2);

    let segCursor = 0;
    for (let i = 0; i < barCount; i++) {
      const ratio = (i + 0.5) / barCount;
      const amp = Math.max(0.05, Math.min(1.0, Number(peaks[i]) || 0.08));
      const x = i * step;
      const halfH = Math.max(1.4, amp * maxHalfH);
      const isPlayed = ratio <= progress;
      const isHoverPreview =
        appState.hoverRatio !== null &&
        ((ratio <= appState.hoverRatio && ratio > progress) ||
          (ratio >= appState.hoverRatio && ratio < progress));

      if (hasTrackSense) {
        const barSec = ratio * dur;
        while (segCursor < segs.length - 1 && segs[segCursor].end < barSec) segCursor++;
        const curS = segs[segCursor];
        const pal = curS && barSec >= curS.start && barSec <= curS.end ? SEG_PALETTE[(curS.label || "").toLowerCase()] : null;
        if (pal) {
          ctx.fillStyle = isPlayed || isHoverPreview ? pal.bright : pal.wave;
          ctx.globalAlpha = isPlayed ? 0.98 : isHoverPreview ? 0.88 : 0.76;
          ctx.fillRect(x, midY - halfH, barW, halfH * 2);

          // Glowing inner core (djay Pro / Serato style)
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

    // 3. White vertical bass / Bar-1 downbeat lines aligned to musical 4-bar phrase boundaries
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

    // 4. TrackSense section labels ("» Intro", "» Groove", "» Buildup", "» Drop • 6b", "» Break", "» Outro") + Active Frame
    if (hasTrackSense) {
      ctx.font = "600 10.5px 'Segoe UI', system-ui, sans-serif";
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
          ctx.fillText(lbl, sx + 4, 13);
          ctx.restore();
        }
      }
    }

    // 5. DJ Mix-IN (green flag) and Mix-OUT (pink flag) cue markers (hidden on Mixed albums)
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

    // 6. Crisp playhead line
    if (dur > 0) {
      const px = progress * w;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(px - 0.85, 0, 1.7, h);
    }

    // 7. Subtle hover cursor line (never blocks the waveform)
    if (appState.hoverRatio !== null) {
      const hx = appState.hoverRatio * w;
      ctx.fillStyle = "rgba(34, 211, 238, 0.85)";
      ctx.fillRect(hx - 0.5, 0, 1, h);
    }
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

    // Periodic Windows SMTC position sync (1x/sec while playing)
    const now = Date.now();
    if (snap.playing && now - appState.lastMediaPush > 1500) {
      appState.lastMediaPush = now;
      const cur = appState.queue[appState.queueIndex];
      if (cur) pushWindowsMediaControls(cur, true, false);
    }

    drawWaveform();
  }

  // === Views ===
  function switchView(view) {
    appState.activeView = view;
    appState.selectedSeriesId = null;
    document.querySelectorAll(".nav-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.view === view);
    });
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

    if (!appState.serverConnected) {
      titleEl.textContent = "Verbind met je Deckarr-server";
      subEl.textContent = "Vul het adres van je TrueNAS Deckarr-server in om je bibliotheek te openen.";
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

    renderLibraryGridView(view, titleEl, subEl, actionsEl, container);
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
        <div style="display:flex;gap:10px;margin-top:14px;">
          <button class="btn btn-primary" id="btn-quick-connect">Verbinden</button>
          <button class="btn" id="btn-open-audio-first">&#128266; Audio / DAC instellen</button>
        </div>
      </div>
    `;
    document.getElementById("btn-quick-connect").onclick = () => {
      connectServer(document.getElementById("quick-server-url").value);
    };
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
                <thead><tr><th style="width:42px;">#</th><th>Track</th><th>BPM / Key</th><th>Formaat</th></tr></thead>
                <tbody>
                  ${q
                    .map(
                      (t, i) => `
                    <tr data-q-idx="${i}" style="cursor:pointer;">
                      <td>&#9654; ${i + 1}</td>
                      <td><strong>${esc(t.artist)}</strong> — ${esc(t.title)}</td>
                      <td>${t.bpm ? `<span class="badge accent">${Math.round(t.bpm)}</span>` : ""} ${t.camelot_key ? `<span class="badge purple">${esc(t.camelot_key)}</span>` : ""}</td>
                      <td class="muted">${esc(t.format)}</td>
                    </tr>
                  `
                    )
                    .join("")}
                </tbody>
              </table>
            `;
            target.querySelectorAll("tr[data-q-idx]").forEach((tr) => {
              tr.onclick = () => playQueue(q, parseInt(tr.dataset.qIdx, 10));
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

  function getFilteredLoose() {
    const q = (appState.searchQuery || "").trim().toLowerCase();
    const minB = parseFloat(appState.looseBpmMin);
    const maxB = parseFloat(appState.looseBpmMax);
    const keyF = (appState.looseKey || "").trim().toUpperCase();
    return appState.looseTracks.filter((t) => {
      if (q && !`${t.artist} ${t.title} ${t.file_name || ""}`.toLowerCase().includes(q)) return false;
      if (!isNaN(minB) && (!t.bpm || t.bpm < minB)) return false;
      if (!isNaN(maxB) && (!t.bpm || t.bpm > maxB)) return false;
      if (keyF && (t.camelot_key || "").toUpperCase() !== keyF) return false;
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
      <button class="btn btn-primary" id="btn-loose-dj">&#127911; Mix Selectie</button>
    `;

    const repaint = () => paintLooseTable(container);
    document.getElementById("loose-q").oninput = (e) => { appState.searchQuery = e.target.value; repaint(); };
    document.getElementById("loose-bmin").oninput = (e) => { appState.looseBpmMin = e.target.value; repaint(); };
    document.getElementById("loose-bmax").oninput = (e) => { appState.looseBpmMax = e.target.value; repaint(); };
    document.getElementById("loose-key").oninput = (e) => { appState.looseKey = e.target.value; repaint(); };
    document.getElementById("btn-loose-dj").onclick = async () => {
      const list = getFilteredLoose();
      if (!list.length) return;
      await syncAudioSettings({ mode: "automix", auto_dj: true });
      const q = list.slice(0, 100).map(mapLooseToQueueItem);
      toast(`🎛 DJ Set gestart (${q.length} tracks)`, "success");
      playQueue(q, 0);
    };

    if (!appState.looseLoaded && !appState.looseLoading && !appState.looseError) {
      loadLooseTracks(false);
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

    container.innerHTML = `
      <div class="panel" style="padding:8px 12px;">
        <table class="track-table">
          <thead>
            <tr>
              <th style="width:42px;"></th>
              <th>Artiest — Titel</th>
              <th style="width:90px;">BPM</th>
              <th style="width:76px;">Key</th>
              <th style="width:86px;">Formaat</th>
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
                    <td class="muted">${esc(t.format || "")}</td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    `;

    container.querySelectorAll("tr[data-l-idx]").forEach((tr) => {
      tr.onclick = () => {
        const idx = parseInt(tr.dataset.lIdx, 10);
        const s = appState.audioSettings;
        if (s && s.mode === "automix" && s.auto_dj) {
          playQueue([mapLooseToQueueItem(visible[idx])], 0);
        } else {
          playQueue(visible.map(mapLooseToQueueItem), idx);
        }
      };
    });
  }

  function renderQueueView(titleEl, subEl, actionsEl, container) {
    titleEl.textContent = "Wachtrij";
    subEl.textContent = `${appState.queue.length} track(s) in de actieve wachtrij.`;
    actionsEl.innerHTML = `<button class="btn" id="btn-stop-all">&#9632; Stop speler</button>`;
    document.getElementById("btn-stop-all").onclick = async () => {
      if (invoke) await invoke("stop_all");
      toast("Speler gestopt", "info");
    };

    if (!appState.queue.length) {
      container.innerHTML = `<div class="empty-state">Wachtrij is leeg. Start een album of klik op <strong>Start Auto DJ</strong>!</div>`;
      return;
    }

    container.innerHTML = `
      <div class="panel" style="padding:8px 12px;">
        <table class="track-table">
          <thead><tr><th style="width:44px;">#</th><th>Track</th><th>BPM / Key</th><th>Match</th></tr></thead>
          <tbody>
            ${appState.queue
              .map((t, i) => `
                <tr class="${i === appState.queueIndex ? "playing-row" : ""}" data-qi="${i}" style="cursor:pointer;">
                  <td>${i === appState.queueIndex ? "&#9654;" : i + 1}</td>
                  <td>${esc(t.label || t.file_path)}</td>
                  <td>${t.bpm ? `<span class="badge accent">${Math.round(t.bpm)}</span>` : ""} ${t.camelot_key ? `<span class="badge purple">${esc(t.camelot_key)}</span>` : ""}</td>
                  <td class="muted small">${esc(t.match_reason || "")}</td>
                </tr>
              `)
              .join("")}
          </tbody>
        </table>
      </div>
    `;
    container.querySelectorAll("tr[data-qi]").forEach((tr) => {
      tr.onclick = () => loadQueueIndex(parseInt(tr.dataset.qi, 10));
    });
  }

  async function renderAudioSettingsView(titleEl, subEl, actionsEl, container) {
    titleEl.textContent = "Audio / DAC & Native DSP Engine";
    subEl.textContent = "Directe Windows WASAPI Shared/Exclusive uitgang, 64-bit DSP, 5 ms Lookahead True-Peak Limiter & Sample-Accurate DJ Automix.";
    actionsEl.innerHTML = `<button class="btn" id="btn-refresh-dev">&#8635; Apparaten verversen</button>`;
    await refreshDevices();

    const s = appState.audioSettings || {};
    const out = appState.engineSnap?.output;

    container.innerHTML = `
      <div class="settings-grid">
        <div class="panel">
          <h2>&#128266; Windows WASAPI &amp; DAC Output</h2>
          <div class="field">
            <label>Audio-uitgangsapparaat</label>
            <select class="input" id="sel-device" style="width:100%;">
              <option value="">Windows Standaardapparaat</option>
              ${appState.devices
                .map(
                  (d) => `<option value="${esc(d.id)}" ${d.id === s.device_id ? "selected" : ""}>${esc(d.name)}${d.is_default ? " (Standaard)" : ""}</option>`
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
    document.getElementById("chk-exclusive").onchange = async (e) => {
      await syncAudioSettings({ wasapi_exclusive: e.target.checked });
      setTimeout(() => renderCurrentView(), 180);
    };
    document.getElementById("chk-bypass").onchange = (e) => syncAudioSettings({ dsp_bypass: e.target.checked });
    document.getElementById("sel-mode").onchange = (e) => syncAudioSettings({ mode: e.target.value });
    document.getElementById("sel-style").onchange = (e) => syncAudioSettings({ automix_style: e.target.value });
    document.getElementById("sel-beats").onchange = (e) => syncAudioSettings({ automix_beats: parseInt(e.target.value, 10) });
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
      await refreshDevices();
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
            pushWindowsMediaControls(tr, true, false);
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
    }

    pollEngineLoop();

    if (appState.serverUrl) {
      await connectServer(appState.serverUrl, true);
    } else {
      updateServerStatusUI();
      renderCurrentView();
    }
  }

  init();
})();
