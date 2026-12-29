mod audio;
mod cache;
mod media;
mod midi;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use souvlaki::MediaControlEvent;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::audio::engine::{EngineNotification, NativeAudioEngine};
use crate::audio::wasapi_out::list_output_devices;
use crate::audio::{
    AudioDeviceInfo, AudioSettings, EngineStateSnapshot, OutputStatus, RecordingSummary, TrackMeta,
};
use crate::cache::{CacheOverview, CacheSettings, OfflineCacheManager, PinJobStatus, PinTrackSpec};
use crate::media::WindowsMediaBridge;
use crate::midi::{
    list_midi_devices as scan_midi_devices, MidiDeviceInfo, MidiManager, MidiProfile, MidiStatus,
    MidiUiEvent,
};

struct AppState {
    engine: Arc<NativeAudioEngine>,
    cache: Arc<OfflineCacheManager>,
    midi: Arc<MidiManager>,
    http: reqwest::blocking::Client,
    media: Arc<parking_lot::Mutex<Option<WindowsMediaBridge>>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum FrontendEvent {
    NeedPreload { current_queue_index: i32 },
    TrackEnded { queue_index: i32 },
    ActiveDeckChanged { queue_index: i32, meta: TrackMeta },
    TransitionStatus { message: String },
    MediaCommand { command: String },
}

#[derive(Debug, Deserialize)]
struct ApiProxyRequest {
    url: String,
    method: Option<String>,
    body: Option<Value>,
}

#[tauri::command]
async fn api_request(state: State<'_, AppState>, req: ApiProxyRequest) -> Result<Value, String> {
    let client = state.http.clone();
    let method_str = req.method.unwrap_or_else(|| "GET".to_string()).to_uppercase();
    let url = req.url;
    let body = req.body;

    tauri::async_runtime::spawn_blocking(move || {
        let mut builder = match method_str.as_str() {
            "POST" => client.post(&url),
            "PUT" => client.put(&url),
            "DELETE" => client.delete(&url),
            _ => client.get(&url),
        };
        if let Some(b) = body {
            builder = builder.json(&b);
        }
        let resp = builder
            .send()
            .map_err(|e| format!("Verbinding met Deckarr-server mislukt: {e}"))?;

        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| format!("Fout bij lezen serverantwoord: {e}"))?;

        if !status.is_success() {
            let detail = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v.get("detail").and_then(|d| d.as_str()).map(|s| s.to_string()))
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            return Err(detail);
        }

        if text.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str::<Value>(&text).map_err(|e| format!("Ongeldige JSON van server: {e}"))
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
fn list_audio_devices() -> Vec<AudioDeviceInfo> {
    list_output_devices()
}

#[tauri::command]
fn get_audio_settings(state: State<'_, AppState>) -> AudioSettings {
    state.engine.get_settings()
}

#[tauri::command]
fn update_audio_settings(
    state: State<'_, AppState>,
    settings: AudioSettings,
) -> Result<OutputStatus, String> {
    state.engine.update_settings(settings)
}

#[tauri::command]
fn load_track(
    state: State<'_, AppState>,
    url: String,
    start_sec: f64,
    meta: TrackMeta,
) -> Result<(), String> {
    state.engine.load_track_immediate(url, start_sec, meta);
    Ok(())
}

#[tauri::command]
fn preload_standby_track(
    state: State<'_, AppState>,
    url: String,
    meta: TrackMeta,
) -> Result<(), String> {
    state.engine.preload_standby_track(url, meta);
    Ok(())
}

#[tauri::command]
fn update_active_meta(state: State<'_, AppState>, meta: TrackMeta) -> Result<(), String> {
    state.engine.update_active_meta(meta);
    Ok(())
}

#[tauri::command]
fn update_standby_meta(state: State<'_, AppState>, meta: TrackMeta) -> Result<(), String> {
    state.engine.update_standby_meta(meta);
    Ok(())
}

#[tauri::command]
fn toggle_play_pause(state: State<'_, AppState>) -> bool {
    state.engine.toggle_play_pause()
}

#[tauri::command]
fn set_playing(state: State<'_, AppState>, playing: bool) {
    state.engine.set_playing(playing);
}

#[tauri::command]
fn seek_active(state: State<'_, AppState>, sec: f64) {
    state.engine.seek_active(sec);
}

#[tauri::command]
fn stop_all(state: State<'_, AppState>) {
    state.engine.stop_all();
    if let Some(m) = state.media.lock().as_ref() {
        m.set_playback(false, None, true);
    }
}

#[tauri::command]
fn trigger_mix_now(state: State<'_, AppState>) {
    state.engine.trigger_mix_now();
}

#[tauri::command]
fn start_mix_recording(
    state: State<'_, AppState>,
    title: Option<String>,
    performer: Option<String>,
) -> Result<String, String> {
    state.engine.start_recording(
        title.unwrap_or_default(),
        performer.unwrap_or_else(|| "Deckarr Auto-DJ".to_string()),
    )
}

#[tauri::command]
fn stop_mix_recording(state: State<'_, AppState>) -> Result<RecordingSummary, String> {
    state.engine.stop_recording()
}

#[tauri::command]
fn get_engine_state(state: State<'_, AppState>) -> EngineStateSnapshot {
    state.engine.snapshot()
}

// ============================================================================
// Dual-Deck Manual DJ Mode Commands
// ============================================================================

#[tauri::command]
fn dj_set_mode(state: State<'_, AppState>, enabled: bool) {
    state.engine.dj_set_mode(enabled);
}

#[tauri::command]
fn dj_load_deck(
    state: State<'_, AppState>,
    deck_idx: usize,
    url: String,
    meta: TrackMeta,
) -> Result<(), String> {
    state.engine.dj_load_deck(deck_idx, url, meta);
    Ok(())
}

#[tauri::command]
fn dj_update_deck_meta(
    state: State<'_, AppState>,
    deck_idx: usize,
    meta: TrackMeta,
) -> Result<(), String> {
    state.engine.dj_update_deck_meta(deck_idx, meta);
    Ok(())
}

#[tauri::command]
fn dj_deck_toggle_play(state: State<'_, AppState>, deck_idx: usize) -> bool {
    state.engine.dj_deck_toggle_play(deck_idx)
}

#[tauri::command]
fn dj_deck_set_playing(state: State<'_, AppState>, deck_idx: usize, playing: bool) {
    state.engine.dj_deck_set_playing(deck_idx, playing);
}

#[tauri::command]
fn dj_deck_seek(state: State<'_, AppState>, deck_idx: usize, sec: f64) {
    state.engine.dj_deck_seek(deck_idx, sec);
}

#[tauri::command]
fn dj_deck_cue(state: State<'_, AppState>, deck_idx: usize, pressed: bool) {
    state.engine.dj_deck_cue(deck_idx, pressed);
}

#[tauri::command]
fn dj_deck_set_cue_point(state: State<'_, AppState>, deck_idx: usize, sec: f64) {
    state.engine.dj_deck_set_cue_point(deck_idx, sec);
}

#[tauri::command]
fn dj_deck_set_rate(state: State<'_, AppState>, deck_idx: usize, rate: f64) {
    state.engine.dj_deck_set_rate(deck_idx, rate);
}

#[tauri::command]
fn dj_deck_nudge(state: State<'_, AppState>, deck_idx: usize, delta_rate: f64) {
    state.engine.dj_deck_nudge(deck_idx, delta_rate);
}

#[tauri::command]
fn dj_deck_beat_sync(state: State<'_, AppState>, deck_idx: usize) -> bool {
    state.engine.dj_deck_beat_sync(deck_idx)
}

#[tauri::command]
fn dj_deck_set_eq(state: State<'_, AppState>, deck_idx: usize, band: String, db: f64) {
    state.engine.dj_deck_set_eq(deck_idx, &band, db);
}

#[tauri::command]
fn dj_deck_set_eq_kill(state: State<'_, AppState>, deck_idx: usize, band: String, killed: bool) {
    state.engine.dj_deck_set_eq_kill(deck_idx, &band, killed);
}

#[tauri::command]
fn dj_deck_set_filter(state: State<'_, AppState>, deck_idx: usize, val: f64) {
    state.engine.dj_deck_set_filter(deck_idx, val);
}

#[tauri::command]
fn dj_deck_set_trim(state: State<'_, AppState>, deck_idx: usize, db: f64) {
    state.engine.dj_deck_set_trim(deck_idx, db);
}

#[tauri::command]
fn dj_deck_set_fader(state: State<'_, AppState>, deck_idx: usize, val: f64) {
    state.engine.dj_deck_set_fader(deck_idx, val);
}

#[tauri::command]
fn dj_set_crossfader(state: State<'_, AppState>, val: f64) {
    state.engine.dj_set_crossfader(val);
}

#[tauri::command]
fn dj_deck_set_pfl(state: State<'_, AppState>, deck_idx: usize, enabled: bool) {
    state.engine.dj_deck_set_pfl(deck_idx, enabled);
}

#[tauri::command]
fn dj_deck_toggle_pfl(state: State<'_, AppState>, deck_idx: usize) -> bool {
    state.engine.dj_deck_toggle_pfl(deck_idx)
}

#[tauri::command]
fn dj_set_cue_mix(state: State<'_, AppState>, cue_mix: f64, cue_volume: f64) {
    state.engine.dj_set_cue_mix(cue_mix, cue_volume);
}

#[tauri::command]
fn dj_trigger_auto_transition(state: State<'_, AppState>, from_deck: usize) -> Result<(), String> {
    state.engine.dj_trigger_auto_transition(from_deck)
}

// ============================================================================
// USB-MIDI Controller & MIDI Learn Commands
// ============================================================================

#[tauri::command]
fn list_midi_devices() -> Vec<MidiDeviceInfo> {
    scan_midi_devices()
}

#[tauri::command]
fn get_midi_status(state: State<'_, AppState>) -> MidiStatus {
    state.midi.get_status()
}

#[tauri::command]
fn connect_midi_device(state: State<'_, AppState>, device_name: String) -> Result<MidiStatus, String> {
    state.midi.connect(device_name)
}

#[tauri::command]
fn disconnect_midi_device(state: State<'_, AppState>) -> MidiStatus {
    state.midi.disconnect()
}

#[tauri::command]
fn list_midi_profiles(state: State<'_, AppState>) -> Vec<MidiProfile> {
    state.midi.list_profiles()
}

#[tauri::command]
fn set_active_midi_profile(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<MidiStatus, String> {
    state.midi.set_active_profile(profile_id)
}

#[tauri::command]
fn save_midi_profile(
    state: State<'_, AppState>,
    profile: MidiProfile,
) -> Result<MidiProfile, String> {
    state.midi.save_profile(profile)
}

#[tauri::command]
fn start_midi_learn(state: State<'_, AppState>, action: String) -> MidiStatus {
    state.midi.start_learn(action)
}

#[tauri::command]
fn cancel_midi_learn(state: State<'_, AppState>) -> MidiStatus {
    state.midi.cancel_learn()
}

// ============================================================================
// Offline Mode & Smart Cache Commands
// ============================================================================

#[tauri::command]
fn get_cache_overview(state: State<'_, AppState>) -> CacheOverview {
    state.cache.overview()
}

#[tauri::command]
fn update_cache_settings(state: State<'_, AppState>, settings: CacheSettings) -> CacheOverview {
    state.cache.update_settings(settings)
}

#[tauri::command]
fn set_track_pinned(state: State<'_, AppState>, file_path: String, pinned: bool) -> CacheOverview {
    state.cache.set_track_pinned(&file_path, pinned)
}

#[tauri::command]
fn start_pin_collection(
    state: State<'_, AppState>,
    collection_id: String,
    kind: String,
    name: String,
    tracks: Vec<PinTrackSpec>,
) -> Result<PinJobStatus, String> {
    state
        .cache
        .start_pin_collection(collection_id, kind, name, tracks)
}

#[tauri::command]
fn cancel_pin_job(state: State<'_, AppState>) {
    state.cache.cancel_pin_job();
}

#[tauri::command]
fn unpin_collection(
    state: State<'_, AppState>,
    collection_id: String,
    delete_unpinned_files: bool,
) -> CacheOverview {
    state
        .cache
        .unpin_collection(&collection_id, delete_unpinned_files)
}

#[tauri::command]
fn clear_offline_cache(state: State<'_, AppState>, include_pinned: bool) -> CacheOverview {
    state.cache.clear_cache(include_pinned)
}

#[tauri::command]
fn save_cached_analysis(state: State<'_, AppState>, file_path: String, analysis: Value) {
    state.cache.save_analysis_json(&file_path, &analysis);
}

#[tauri::command]
fn get_cached_analysis(state: State<'_, AppState>, file_path: String) -> Option<Value> {
    state.cache.load_analysis_json(&file_path)
}

#[tauri::command]
fn get_deck_peaks(state: State<'_, AppState>, deck_idx: usize) -> Vec<f32> {
    state.engine.get_deck_peaks(deck_idx)
}

#[derive(Debug, Deserialize)]
struct MediaUpdatePayload {
    title: String,
    artist: String,
    album: String,
    cover_url: Option<String>,
    duration_sec: Option<f64>,
    position_sec: Option<f64>,
    playing: bool,
    stopped: bool,
}

#[tauri::command]
fn update_media_controls(state: State<'_, AppState>, payload: MediaUpdatePayload) {
    if let Some(m) = state.media.lock().as_ref() {
        if !payload.stopped {
            m.set_metadata(
                &payload.title,
                &payload.artist,
                &payload.album,
                payload.cover_url.as_deref().filter(|s| !s.is_empty()),
                payload.duration_sec,
            );
        }
        m.set_playback(payload.playing, payload.position_sec, payload.stopped);
    }
}

fn emit_frontend(app: &AppHandle, ev: FrontendEvent) {
    let _ = app.emit("deckarr://engine-event", ev);
}

fn emit_midi(app: &AppHandle, ev: MidiUiEvent) {
    let _ = app.emit("deckarr://midi-event", ev);
}

fn setup_system_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_i = MenuItem::with_id(app, "show", "Open Deckarr Player", true, None::<&str>)?;
    let play_i = MenuItem::with_id(app, "play_pause", "Play / Pause", true, None::<&str>)?;
    let next_i = MenuItem::with_id(app, "next", "Volgende track", true, None::<&str>)?;
    let mix_i = MenuItem::with_id(app, "mix_now", "🎛 Mix Now", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "Afsluiten", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&show_i, &play_i, &next_i, &mix_i, &quit_i])?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("Deckarr Desktop Player")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }
            "play_pause" => {
                emit_frontend(
                    app,
                    FrontendEvent::MediaCommand {
                        command: "toggle".to_string(),
                    },
                );
            }
            "next" => {
                emit_frontend(
                    app,
                    FrontendEvent::MediaCommand {
                        command: "next".to_string(),
                    },
                );
            }
            "mix_now" => {
                emit_frontend(
                    app,
                    FrontendEvent::MediaCommand {
                        command: "mix_now".to_string(),
                    },
                );
            }
            "quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let _ = builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let cache = OfflineCacheManager::new();
    let engine = Arc::new(NativeAudioEngine::new(Arc::clone(&cache)));
    let midi_profiles_dir = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .map(|d| d.join("Deckarr").join("midi_profiles"));
    let midi = MidiManager::new(Arc::clone(&engine), midi_profiles_dir);

    let http = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(120))
        .build()
        .expect("Failed creating HTTP client");

    let media_holder: Arc<parking_lot::Mutex<Option<WindowsMediaBridge>>> =
        Arc::new(parking_lot::Mutex::new(None));

    let engine_setup = Arc::clone(&engine);
    let midi_setup = Arc::clone(&midi);
    let media_setup = Arc::clone(&media_holder);

    tauri::Builder::default()
        .manage(AppState {
            engine,
            cache,
            midi,
            http,
            media: media_holder,
        })
        .setup(move |app| {
            let handle = app.handle().clone();

            // Forward native audio engine notifications directly to the UI
            let ev_handle = handle.clone();
            engine_setup.set_notifier(move |notif| match notif {
                EngineNotification::NeedPreload { current_queue_index } => {
                    emit_frontend(&ev_handle, FrontendEvent::NeedPreload { current_queue_index });
                }
                EngineNotification::TrackEnded { queue_index } => {
                    emit_frontend(&ev_handle, FrontendEvent::TrackEnded { queue_index });
                }
                EngineNotification::ActiveDeckChanged { queue_index, meta } => {
                    emit_frontend(
                        &ev_handle,
                        FrontendEvent::ActiveDeckChanged { queue_index, meta },
                    );
                }
                EngineNotification::TransitionStatus { message } => {
                    emit_frontend(&ev_handle, FrontendEvent::TransitionStatus { message });
                }
            });

            // Forward USB-MIDI browser/load/learn/status events directly to the UI
            let midi_handle = handle.clone();
            midi_setup.set_ui_notifier(move |ev| {
                emit_midi(&midi_handle, ev);
            });

            // Initialize Windows SMTC hardware media keys on the main window HWND
            #[cfg(target_os = "windows")]
            {
                let hwnd = app
                    .get_webview_window("main")
                    .and_then(|w| w.hwnd().ok())
                    .map(|h| h.0 as *mut std::ffi::c_void);
                let media_handle = handle.clone();
                let bridge = WindowsMediaBridge::new(hwnd, move |ev| {
                    let cmd = match ev {
                        MediaControlEvent::Play => Some("play"),
                        MediaControlEvent::Pause => Some("pause"),
                        MediaControlEvent::Toggle => Some("toggle"),
                        MediaControlEvent::Next => Some("next"),
                        MediaControlEvent::Previous => Some("prev"),
                        MediaControlEvent::Stop => Some("stop"),
                        _ => None,
                    };
                    if let Some(c) = cmd {
                        emit_frontend(
                            &media_handle,
                            FrontendEvent::MediaCommand {
                                command: c.to_string(),
                            },
                        );
                    }
                });
                *media_setup.lock() = Some(bridge);
            }

            let _ = setup_system_tray(&handle);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            api_request,
            list_audio_devices,
            get_audio_settings,
            update_audio_settings,
            load_track,
            preload_standby_track,
            update_active_meta,
            update_standby_meta,
            toggle_play_pause,
            set_playing,
            seek_active,
            stop_all,
            trigger_mix_now,
            start_mix_recording,
            stop_mix_recording,
            get_engine_state,
            update_media_controls,
            dj_set_mode,
            dj_load_deck,
            dj_update_deck_meta,
            dj_deck_toggle_play,
            dj_deck_set_playing,
            dj_deck_seek,
            dj_deck_cue,
            dj_deck_set_cue_point,
            dj_deck_set_rate,
            dj_deck_nudge,
            dj_deck_beat_sync,
            dj_deck_set_eq,
            dj_deck_set_eq_kill,
            dj_deck_set_filter,
            dj_deck_set_trim,
            dj_deck_set_fader,
            dj_set_crossfader,
            dj_deck_set_pfl,
            dj_deck_toggle_pfl,
            dj_set_cue_mix,
            dj_trigger_auto_transition,
            list_midi_devices,
            get_midi_status,
            connect_midi_device,
            disconnect_midi_device,
            list_midi_profiles,
            set_active_midi_profile,
            save_midi_profile,
            start_midi_learn,
            cancel_midi_learn,
            get_cache_overview,
            update_cache_settings,
            set_track_pinned,
            start_pin_collection,
            cancel_pin_job,
            unpin_collection,
            clear_offline_cache,
            save_cached_analysis,
            get_cached_analysis,
            get_deck_peaks
        ])
        .run(tauri::generate_context!())
        .expect("error while running Deckarr Desktop Player");
}
