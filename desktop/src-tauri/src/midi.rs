use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use midir::{Ignore, MidiInput, MidiInputConnection, MidiOutput, MidiOutputConnection};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::audio::engine::NativeAudioEngine;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MidiInputKind {
    Note,
    Cc7,
    Cc14,
    Relative,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MidiBinding {
    pub action: String,
    pub kind: MidiInputKind,
    pub channel: u8,
    pub control: u8,
    #[serde(default)]
    pub lsb_control: Option<u8>,
    #[serde(default)]
    pub invert: bool,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MidiProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub device_match: Vec<String>,
    #[serde(default)]
    pub builtin: bool,
    pub bindings: Vec<MidiBinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MidiDeviceInfo {
    pub name: String,
    pub has_input: bool,
    pub has_output: bool,
    pub is_ddj_flx4: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MidiStatus {
    pub connected: bool,
    pub device_name: Option<String>,
    pub output_connected: bool,
    pub active_profile_id: String,
    pub active_profile_name: String,
    pub learning_action: Option<String>,
    pub last_message: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MidiUiEvent {
    BrowseScroll { delta: i32 },
    BrowseSelect,
    LoadTrack { deck: usize },
    HotCue { deck: usize, pad: u8 },
    LearnCaptured {
        action: String,
        input_kind: MidiInputKind,
        channel: u8,
        control: u8,
        lsb_control: Option<u8>,
        profile_id: String,
    },
    StatusChanged { status: MidiStatus },
}

pub fn ddj_flx4_preset() -> MidiProfile {
    let b = |action: &str,
             kind: MidiInputKind,
             channel: u8,
             control: u8,
             lsb_control: Option<u8>,
             invert: bool,
             label: &str| MidiBinding {
        action: action.to_string(),
        kind,
        channel,
        control,
        lsb_control,
        invert,
        label: label.to_string(),
    };

    MidiProfile {
        id: "pioneer-ddj-flx4".to_string(),
        name: "Pioneer / AlphaTheta DDJ-FLX4".to_string(),
        device_match: vec![
            "DDJ-FLX4".to_string(),
            "FLX4".to_string(),
            "AlphaTheta".to_string(),
        ],
        builtin: true,
        bindings: vec![
            // Deck A (Channel 0)
            b("deck_a_play", MidiInputKind::Note, 0, 0x0B, None, false, "Deck A Play/Pause"),
            b("deck_a_cue", MidiInputKind::Note, 0, 0x0C, None, false, "Deck A Cue"),
            b("deck_a_sync", MidiInputKind::Note, 0, 0x58, None, false, "Deck A Beat Sync"),
            b("deck_a_pfl", MidiInputKind::Note, 0, 0x54, None, false, "Deck A Headphone Cue"),
            b("deck_a_jog_touch", MidiInputKind::Note, 0, 0x36, None, false, "Deck A Jog Touch"),
            b("deck_a_tempo", MidiInputKind::Cc14, 0, 0x00, Some(0x20), false, "Deck A Tempo/Pitch"),
            b("deck_a_trim", MidiInputKind::Cc14, 0, 0x04, Some(0x24), false, "Deck A Trim"),
            b("deck_a_eq_high", MidiInputKind::Cc14, 0, 0x07, Some(0x27), false, "Deck A EQ High"),
            b("deck_a_eq_mid", MidiInputKind::Cc14, 0, 0x0B, Some(0x2B), false, "Deck A EQ Mid"),
            b("deck_a_eq_low", MidiInputKind::Cc14, 0, 0x0F, Some(0x2F), false, "Deck A EQ Low"),
            b("deck_a_fader", MidiInputKind::Cc14, 0, 0x13, Some(0x33), false, "Deck A Channel Fader"),
            b("deck_a_jog", MidiInputKind::Relative, 0, 0x21, None, false, "Deck A Jog Outer"),
            b("deck_a_jog", MidiInputKind::Relative, 0, 0x22, None, false, "Deck A Jog Vinyl ON"),
            b("deck_a_jog", MidiInputKind::Relative, 0, 0x23, None, false, "Deck A Jog Vinyl OFF"),
            // Deck B (Channel 1)
            b("deck_b_play", MidiInputKind::Note, 1, 0x0B, None, false, "Deck B Play/Pause"),
            b("deck_b_cue", MidiInputKind::Note, 1, 0x0C, None, false, "Deck B Cue"),
            b("deck_b_sync", MidiInputKind::Note, 1, 0x58, None, false, "Deck B Beat Sync"),
            b("deck_b_pfl", MidiInputKind::Note, 1, 0x54, None, false, "Deck B Headphone Cue"),
            b("deck_b_jog_touch", MidiInputKind::Note, 1, 0x36, None, false, "Deck B Jog Touch"),
            b("deck_b_tempo", MidiInputKind::Cc14, 1, 0x00, Some(0x20), false, "Deck B Tempo/Pitch"),
            b("deck_b_trim", MidiInputKind::Cc14, 1, 0x04, Some(0x24), false, "Deck B Trim"),
            b("deck_b_eq_high", MidiInputKind::Cc14, 1, 0x07, Some(0x27), false, "Deck B EQ High"),
            b("deck_b_eq_mid", MidiInputKind::Cc14, 1, 0x0B, Some(0x2B), false, "Deck B EQ Mid"),
            b("deck_b_eq_low", MidiInputKind::Cc14, 1, 0x0F, Some(0x2F), false, "Deck B EQ Low"),
            b("deck_b_fader", MidiInputKind::Cc14, 1, 0x13, Some(0x33), false, "Deck B Channel Fader"),
            b("deck_b_jog", MidiInputKind::Relative, 1, 0x21, None, false, "Deck B Jog Outer"),
            b("deck_b_jog", MidiInputKind::Relative, 1, 0x22, None, false, "Deck B Jog Vinyl ON"),
            b("deck_b_jog", MidiInputKind::Relative, 1, 0x23, None, false, "Deck B Jog Vinyl OFF"),
            // Mixer & Browser (Channel 6)
            b("deck_a_filter", MidiInputKind::Cc14, 6, 0x17, Some(0x37), false, "Deck A Smart CFX / Filter"),
            b("deck_b_filter", MidiInputKind::Cc14, 6, 0x18, Some(0x38), false, "Deck B Smart CFX / Filter"),
            b("crossfader", MidiInputKind::Cc14, 6, 0x1F, Some(0x3F), false, "Crossfader"),
            b("master_cue_toggle", MidiInputKind::Note, 6, 0x63, None, false, "Master Headphone Cue"),
            b("browse_scroll", MidiInputKind::Relative, 6, 0x40, None, false, "Browse Encoder"),
            b("browse_select", MidiInputKind::Note, 6, 0x41, None, false, "Browse Push"),
            b("deck_a_load", MidiInputKind::Note, 6, 0x46, None, false, "Load Track -> Deck A"),
            b("deck_b_load", MidiInputKind::Note, 6, 0x47, None, false, "Load Track -> Deck B"),
            // Hot Cue Pads 1-4 (Ch 7 Deck A, Ch 9 Deck B)
            b("deck_a_pad_1", MidiInputKind::Note, 7, 0x00, None, false, "Deck A Pad 1"),
            b("deck_a_pad_2", MidiInputKind::Note, 7, 0x01, None, false, "Deck A Pad 2"),
            b("deck_a_pad_3", MidiInputKind::Note, 7, 0x02, None, false, "Deck A Pad 3"),
            b("deck_a_pad_4", MidiInputKind::Note, 7, 0x03, None, false, "Deck A Pad 4"),
            b("deck_b_pad_1", MidiInputKind::Note, 9, 0x00, None, false, "Deck B Pad 1"),
            b("deck_b_pad_2", MidiInputKind::Note, 9, 0x01, None, false, "Deck B Pad 2"),
            b("deck_b_pad_3", MidiInputKind::Note, 9, 0x02, None, false, "Deck B Pad 3"),
            b("deck_b_pad_4", MidiInputKind::Note, 9, 0x03, None, false, "Deck B Pad 4"),
        ],
    }
}

pub fn generic_midi_preset() -> MidiProfile {
    MidiProfile {
        id: "generic-midi".to_string(),
        name: "Generic USB-MIDI (MIDI Learn)".to_string(),
        device_match: Vec::new(),
        builtin: true,
        bindings: Vec::new(),
    }
}

fn is_ddj_flx4_name(name: &str) -> bool {
    let up = name.to_uppercase();
    up.contains("DDJ-FLX4") || up.contains("FLX4")
}

pub fn list_midi_devices() -> Vec<MidiDeviceInfo> {
    let mut map: HashMap<String, (bool, bool)> = HashMap::new();
    if let Ok(midi_in) = MidiInput::new("deckarr-list-in") {
        for p in midi_in.ports() {
            if let Ok(name) = midi_in.port_name(&p) {
                map.entry(name).or_insert((false, false)).0 = true;
            }
        }
    }
    if let Ok(midi_out) = MidiOutput::new("deckarr-list-out") {
        for p in midi_out.ports() {
            if let Ok(name) = midi_out.port_name(&p) {
                map.entry(name).or_insert((false, false)).1 = true;
            }
        }
    }
    let mut list: Vec<MidiDeviceInfo> = map
        .into_iter()
        .map(|(name, (has_input, has_output))| MidiDeviceInfo {
            is_ddj_flx4: is_ddj_flx4_name(&name),
            name,
            has_input,
            has_output,
        })
        .collect();
    list.sort_by(|a, b| {
        b.is_ddj_flx4
            .cmp(&a.is_ddj_flx4)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    list
}

struct Cc14Tracker {
    msb: [[u8; 32]; 16],
    has_lsb: [[bool; 32]; 16],
    last_msb_ch: Option<(u8, u8, Instant)>,
}

impl Cc14Tracker {
    fn new() -> Self {
        Self {
            msb: [[0; 32]; 16],
            has_lsb: [[false; 32]; 16],
            last_msb_ch: None,
        }
    }
}

struct MidiInner {
    profiles: Vec<MidiProfile>,
    active_profile_id: String,
    preferred_device: Option<String>,
    auto_connect_enabled: bool,
    connected_device: Option<String>,
    learning_action: Option<String>,
    last_message: Option<String>,
    last_error: Option<String>,
    cc14: Cc14Tracker,
    master_cue_prev_mix: f64,
    profiles_dir: Option<PathBuf>,
    ui_cb: Option<Arc<dyn Fn(MidiUiEvent) + Send + Sync>>,
}

impl MidiInner {
    fn active_profile(&self) -> &MidiProfile {
        self.profiles
            .iter()
            .find(|p| p.id == self.active_profile_id)
            .unwrap_or(&self.profiles[0])
    }

    fn status(&self, output_connected: bool) -> MidiStatus {
        let prof = self.active_profile();
        MidiStatus {
            connected: self.connected_device.is_some(),
            device_name: self.connected_device.clone(),
            output_connected,
            active_profile_id: prof.id.clone(),
            active_profile_name: prof.name.clone(),
            learning_action: self.learning_action.clone(),
            last_message: self.last_message.clone(),
            last_error: self.last_error.clone(),
        }
    }

    fn emit_ui(&self, ev: MidiUiEvent) {
        if let Some(cb) = &self.ui_cb {
            cb(ev);
        }
    }

    fn save_profile_to_disk(&self, profile: &MidiProfile) {
        let Some(dir) = &self.profiles_dir else {
            return;
        };
        let _ = fs::create_dir_all(dir);
        let safe_id: String = profile
            .id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        let path = dir.join(format!("{safe_id}.json"));
        if let Ok(json) = serde_json::to_string_pretty(profile) {
            let _ = fs::write(path, json);
        }
    }
}

pub struct MidiManager {
    engine: Arc<NativeAudioEngine>,
    inner: Arc<Mutex<MidiInner>>,
    in_conn: Arc<Mutex<Option<MidiInputConnection<()>>>>,
    out_conn: Arc<Mutex<Option<MidiOutputConnection>>>,
    running: Arc<AtomicBool>,
}

impl MidiManager {
    pub fn new(engine: Arc<NativeAudioEngine>, profiles_dir: Option<PathBuf>) -> Arc<Self> {
        let mut profiles = vec![ddj_flx4_preset(), generic_midi_preset()];
        if let Some(ref dir) = profiles_dir {
            if let Ok(entries) = fs::read_dir(dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) == Some("json") {
                        if let Ok(txt) = fs::read_to_string(&path) {
                            if let Ok(prof) = serde_json::from_str::<MidiProfile>(&txt) {
                                if let Some(existing) = profiles.iter_mut().find(|p| p.id == prof.id) {
                                    *existing = prof;
                                } else {
                                    profiles.push(prof);
                                }
                            }
                        }
                    }
                }
            }
        }

        let mgr = Arc::new(Self {
            engine,
            inner: Arc::new(Mutex::new(MidiInner {
                profiles,
                active_profile_id: "pioneer-ddj-flx4".to_string(),
                preferred_device: None,
                auto_connect_enabled: true,
                connected_device: None,
                learning_action: None,
                last_message: None,
                last_error: None,
                cc14: Cc14Tracker::new(),
                master_cue_prev_mix: 0.0,
                profiles_dir,
                ui_cb: None,
            })),
            in_conn: Arc::new(Mutex::new(None)),
            out_conn: Arc::new(Mutex::new(None)),
            running: Arc::new(AtomicBool::new(true)),
        });

        Self::spawn_hotplug_watcher(Arc::clone(&mgr));
        Self::spawn_led_feedback_loop(Arc::clone(&mgr));
        mgr
    }

    pub fn set_ui_notifier<F>(&self, cb: F)
    where
        F: Fn(MidiUiEvent) + Send + Sync + 'static,
    {
        self.inner.lock().ui_cb = Some(Arc::new(cb));
    }

    pub fn get_status(&self) -> MidiStatus {
        let out_ok = self.out_conn.lock().is_some();
        self.inner.lock().status(out_ok)
    }

    pub fn list_profiles(&self) -> Vec<MidiProfile> {
        self.inner.lock().profiles.clone()
    }

    pub fn set_active_profile(&self, profile_id: String) -> Result<MidiStatus, String> {
        let out_ok = self.out_conn.lock().is_some();
        let mut inner = self.inner.lock();
        if !inner.profiles.iter().any(|p| p.id == profile_id) {
            return Err(format!("MIDI-profiel '{profile_id}' niet gevonden."));
        }
        inner.active_profile_id = profile_id;
        let status = inner.status(out_ok);
        inner.emit_ui(MidiUiEvent::StatusChanged {
            status: status.clone(),
        });
        Ok(status)
    }

    pub fn save_profile(&self, mut profile: MidiProfile) -> Result<MidiProfile, String> {
        if profile.id.trim().is_empty() {
            return Err("Profiel-ID mag niet leeg zijn.".to_string());
        }
        profile.builtin = false;
        let mut inner = self.inner.lock();
        inner.save_profile_to_disk(&profile);
        if let Some(existing) = inner.profiles.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile.clone();
        } else {
            inner.profiles.push(profile.clone());
        }
        inner.active_profile_id = profile.id.clone();
        Ok(profile)
    }

    pub fn start_learn(&self, action: String) -> MidiStatus {
        let out_ok = self.out_conn.lock().is_some();
        let mut inner = self.inner.lock();
        inner.learning_action = Some(action);
        let status = inner.status(out_ok);
        inner.emit_ui(MidiUiEvent::StatusChanged {
            status: status.clone(),
        });
        status
    }

    pub fn cancel_learn(&self) -> MidiStatus {
        let out_ok = self.out_conn.lock().is_some();
        let mut inner = self.inner.lock();
        inner.learning_action = None;
        let status = inner.status(out_ok);
        inner.emit_ui(MidiUiEvent::StatusChanged {
            status: status.clone(),
        });
        status
    }

    pub fn disconnect(&self) -> MidiStatus {
        {
            self.in_conn.lock().take();
            self.out_conn.lock().take();
        }
        let mut inner = self.inner.lock();
        inner.auto_connect_enabled = false;
        inner.connected_device = None;
        inner.learning_action = None;
        inner.last_error = None;
        let status = inner.status(false);
        inner.emit_ui(MidiUiEvent::StatusChanged {
            status: status.clone(),
        });
        status
    }

    pub fn connect(self: &Arc<Self>, device_name: String) -> Result<MidiStatus, String> {
        // Close existing connections cleanly first
        {
            self.in_conn.lock().take();
            self.out_conn.lock().take();
        }

        let mut midi_in = MidiInput::new("deckarr-midi-in")
            .map_err(|e| format!("Kan Windows MIDI-in niet openen: {e}"))?;
        midi_in.ignore(Ignore::ActiveSense);

        let in_ports = midi_in.ports();
        let target_in_port = in_ports
            .iter()
            .find(|p| midi_in.port_name(p).ok().as_deref() == Some(device_name.as_str()))
            .or_else(|| {
                in_ports.iter().find(|p| {
                    midi_in
                        .port_name(p)
                        .ok()
                        .map(|n| n.to_lowercase().contains(&device_name.to_lowercase()))
                        .unwrap_or(false)
                })
            })
            .cloned()
            .ok_or_else(|| format!("MIDI-apparaat '{device_name}' niet gevonden."))?;

        let resolved_name = midi_in
            .port_name(&target_in_port)
            .unwrap_or_else(|_| device_name.clone());

        // Auto-select matching profile if one matches device name
        {
            let mut inner = self.inner.lock();
            let up = resolved_name.to_uppercase();
            if let Some(matched) = inner.profiles.iter().find(|p| {
                p.device_match
                    .iter()
                    .any(|pat| !pat.is_empty() && up.contains(&pat.to_uppercase()))
            }) {
                inner.active_profile_id = matched.id.clone();
            }
            inner.cc14 = Cc14Tracker::new();
        }

        let engine_cb = Arc::clone(&self.engine);
        let inner_cb = Arc::clone(&self.inner);
        let out_cb = Arc::clone(&self.out_conn);

        let conn_in = midi_in
            .connect(
                &target_in_port,
                "deckarr-dj-input",
                move |_stamp, msg, _| {
                    Self::handle_midi_packet(&engine_cb, &inner_cb, &out_cb, msg);
                },
                (),
            )
            .map_err(|e| format!("MIDI-in verbinding mislukt: {e}"))?;

        // Open matching MIDI Output for LED & Channel VU feedback (best-effort)
        let mut conn_out: Option<MidiOutputConnection> = None;
        if let Ok(midi_out) = MidiOutput::new("deckarr-midi-out") {
            let out_ports = midi_out.ports();
            let target_out = out_ports
                .iter()
                .find(|p| midi_out.port_name(p).ok().as_deref() == Some(resolved_name.as_str()))
                .or_else(|| {
                    out_ports.iter().find(|p| {
                        midi_out
                            .port_name(p)
                            .ok()
                            .map(|n| {
                                is_ddj_flx4_name(&resolved_name) && is_ddj_flx4_name(&n)
                            })
                            .unwrap_or(false)
                    })
                })
                .cloned();
            if let Some(p) = target_out {
                conn_out = midi_out.connect(&p, "deckarr-dj-output").ok();
            }
        }

        let output_ok = conn_out.is_some();
        *self.in_conn.lock() = Some(conn_in);
        *self.out_conn.lock() = conn_out;

        let status = {
            let mut inner = self.inner.lock();
            inner.auto_connect_enabled = true;
            inner.preferred_device = Some(resolved_name.clone());
            inner.connected_device = Some(resolved_name);
            inner.last_error = None;
            let s = inner.status(output_ok);
            inner.emit_ui(MidiUiEvent::StatusChanged { status: s.clone() });
            s
        };
        Ok(status)
    }

    fn handle_midi_packet(
        engine: &Arc<NativeAudioEngine>,
        inner_arc: &Arc<Mutex<MidiInner>>,
        out_arc: &Arc<Mutex<Option<MidiOutputConnection>>>,
        msg: &[u8],
    ) {
        if msg.len() < 3 {
            return;
        }
        let status_byte = msg[0];
        let msg_type = status_byte & 0xF0;
        let ch = status_byte & 0x0F;
        let d1 = msg[1] & 0x7F;
        let d2 = msg[2] & 0x7F;

        if msg_type != 0x80 && msg_type != 0x90 && msg_type != 0xB0 {
            return;
        }

        let is_note = msg_type == 0x90 || msg_type == 0x80;
        let note_pressed = msg_type == 0x90 && d2 > 0;

        // 1) Handle MIDI Learn capture mode
        {
            let mut inner = inner_arc.lock();
            inner.last_message = Some(format!(
                "{} Ch{} #{} (0x{:02X}) = {}",
                if is_note { "Note" } else { "CC" },
                ch + 1,
                d1,
                d1,
                d2
            ));

            if let Some(learn_action) = inner.learning_action.clone() {
                if is_note && !note_pressed {
                    return; // ignore Note-Off during learn
                }
                let (kind, ctrl, lsb) = if is_note {
                    (MidiInputKind::Note, d1, None)
                } else {
                    // Detect 14-bit CC pair automatically when LSB arrives right after MSB
                    if d1 >= 32 && d1 < 64 {
                        if let Some((prev_ch, prev_msb, ts)) = inner.cc14.last_msb_ch {
                            if prev_ch == ch && prev_msb == d1 - 32 && ts.elapsed() < Duration::from_millis(80) {
                                // Already captured MSB; upgrade previous binding? Just ignore stray LSB
                                return;
                            }
                        }
                    }
                    if d1 < 32 {
                        inner.cc14.last_msb_ch = Some((ch, d1, Instant::now()));
                        (MidiInputKind::Cc14, d1, Some(d1 + 32))
                    } else if learn_action.contains("jog") || learn_action.contains("browse_scroll") {
                        (MidiInputKind::Relative, d1, None)
                    } else {
                        (MidiInputKind::Cc7, d1, None)
                    }
                };

                let active_id = inner.active_profile_id.clone();
                let binding = MidiBinding {
                    action: learn_action.clone(),
                    kind,
                    channel: ch,
                    control: ctrl,
                    lsb_control: lsb,
                    invert: false,
                    label: learn_action.clone(),
                };
                if let Some(prof) = inner.profiles.iter_mut().find(|p| p.id == active_id) {
                    prof.bindings.retain(|b| b.action != learn_action);
                    prof.bindings.push(binding);
                    let prof_clone = prof.clone();
                    inner.save_profile_to_disk(&prof_clone);
                }
                inner.learning_action = None;
                let out_ok = out_arc.lock().is_some();
                let st = inner.status(out_ok);
                inner.emit_ui(MidiUiEvent::LearnCaptured {
                    action: learn_action,
                    input_kind: kind,
                    channel: ch,
                    control: ctrl,
                    lsb_control: lsb,
                    profile_id: active_id,
                });
                inner.emit_ui(MidiUiEvent::StatusChanged { status: st });
                return;
            }
        }

        // 2) Resolve matching binding(s) from active profile + compute normalized value
        enum ResolvedEvent {
            Button { action: String, pressed: bool },
            Continuous { action: String, norm: f64 },
            Relative { action: String, ticks: i32 },
        }

        let resolved: Option<ResolvedEvent> = {
            let mut inner = inner_arc.lock();
            if !is_note && d1 < 32 {
                inner.cc14.msb[ch as usize][d1 as usize] = d2;
            }
            if !is_note && d1 >= 32 && d1 < 64 {
                inner.cc14.has_lsb[ch as usize][(d1 - 32) as usize] = true;
            }

            let msb_val = if !is_note && d1 < 32 {
                Some(d2)
            } else if !is_note && d1 >= 32 && d1 < 64 {
                Some(inner.cc14.msb[ch as usize][(d1 - 32) as usize])
            } else {
                None
            };
            let seen_lsb = if !is_note && d1 < 32 {
                inner.cc14.has_lsb[ch as usize][d1 as usize]
            } else {
                false
            };

            let prof = inner.active_profile();
            if is_note {
                prof.bindings
                    .iter()
                    .find(|b| b.kind == MidiInputKind::Note && b.channel == ch && b.control == d1)
                    .map(|b| ResolvedEvent::Button {
                        action: b.action.clone(),
                        pressed: note_pressed,
                    })
            } else {
                // Check Relative encoder first
                if let Some(b) = prof
                    .bindings
                    .iter()
                    .find(|b| b.kind == MidiInputKind::Relative && b.channel == ch && b.control == d1)
                {
                    let raw = (d2 as i32) - 64;
                    let ticks = if b.invert { -raw } else { raw };
                    Some(ResolvedEvent::Relative {
                        action: b.action.clone(),
                        ticks,
                    })
                } else if let Some(b) = prof.bindings.iter().find(|b| {
                    b.kind == MidiInputKind::Cc14
                        && b.channel == ch
                        && (b.control == d1 || b.lsb_control == Some(d1))
                }) {
                    // If this is the MSB and we already know controller sends LSB pairs, wait ~0.2ms for LSB to avoid double-fire
                    if b.control == d1 && seen_lsb {
                        None
                    } else {
                        let val14: u16 = if b.lsb_control == Some(d1) {
                            ((msb_val.unwrap_or(0) as u16) << 7) | (d2 as u16)
                        } else {
                            (d2 as u16) << 7
                        };
                        let mut norm = (val14 as f64) / 16_383.0;
                        if b.invert {
                            norm = 1.0 - norm;
                        }
                        Some(ResolvedEvent::Continuous {
                            action: b.action.clone(),
                            norm: norm.clamp(0.0, 1.0),
                        })
                    }
                } else {
                    prof.bindings
                        .iter()
                        .find(|b| b.kind == MidiInputKind::Cc7 && b.channel == ch && b.control == d1)
                        .map(|b| {
                            let mut norm = (d2 as f64) / 127.0;
                            if b.invert {
                                norm = 1.0 - norm;
                            }
                            ResolvedEvent::Continuous {
                                action: b.action.clone(),
                                norm: norm.clamp(0.0, 1.0),
                            }
                        })
                }
            }
        };

        let Some(ev) = resolved else {
            return;
        };

        // 3) Sub-millisecond direct dispatch to NativeAudioEngine (or UI event for Browser/Load)
        match ev {
            ResolvedEvent::Button { action, pressed } => match action.as_str() {
                "deck_a_play" if pressed => {
                    engine.dj_deck_toggle_play(0);
                }
                "deck_b_play" if pressed => {
                    engine.dj_deck_toggle_play(1);
                }
                "deck_a_cue" => engine.dj_deck_cue(0, pressed),
                "deck_b_cue" => engine.dj_deck_cue(1, pressed),
                "deck_a_sync" if pressed => {
                    engine.dj_deck_beat_sync(0);
                }
                "deck_b_sync" if pressed => {
                    engine.dj_deck_beat_sync(1);
                }
                "deck_a_pfl" if pressed => {
                    engine.dj_deck_toggle_pfl(0);
                }
                "deck_b_pfl" if pressed => {
                    engine.dj_deck_toggle_pfl(1);
                }
                "deck_a_jog_touch" => engine.dj_deck_jog_touch(0, pressed),
                "deck_b_jog_touch" => engine.dj_deck_jog_touch(1, pressed),
                "master_cue_toggle" if pressed => {
                    let cur = engine.get_settings();
                    let mut inner = inner_arc.lock();
                    let next_mix = if cur.cue_mix > 0.45 {
                        inner.master_cue_prev_mix.min(0.4)
                    } else {
                        inner.master_cue_prev_mix = cur.cue_mix;
                        0.65
                    };
                    engine.dj_set_cue_mix(next_mix, cur.cue_volume);
                }
                "browse_select" if pressed => {
                    inner_arc.lock().emit_ui(MidiUiEvent::BrowseSelect);
                }
                "deck_a_load" if pressed => {
                    inner_arc.lock().emit_ui(MidiUiEvent::LoadTrack { deck: 0 });
                }
                "deck_b_load" if pressed => {
                    inner_arc.lock().emit_ui(MidiUiEvent::LoadTrack { deck: 1 });
                }
                a if pressed && a.starts_with("deck_a_pad_") => {
                    if let Ok(pad) = a.trim_start_matches("deck_a_pad_").parse::<u8>() {
                        inner_arc.lock().emit_ui(MidiUiEvent::HotCue { deck: 0, pad });
                    }
                }
                a if pressed && a.starts_with("deck_b_pad_") => {
                    if let Ok(pad) = a.trim_start_matches("deck_b_pad_").parse::<u8>() {
                        inner_arc.lock().emit_ui(MidiUiEvent::HotCue { deck: 1, pad });
                    }
                }
                _ => {}
            },
            ResolvedEvent::Continuous { action, norm } => {
                // Standard club EQ mapping: 0.0 -> -26 dB (full cut), 0.5 -> 0 dB (center detent), 1.0 -> +6 dB
                let eq_norm_to_db = |x: f64| -> f64 {
                    if (x - 0.5).abs() < 0.015 {
                        0.0
                    } else if x < 0.5 {
                        -26.0 * (1.0 - x / 0.5)
                    } else {
                        6.0 * ((x - 0.5) / 0.5)
                    }
                };
                let filter_norm = |x: f64| -> f64 {
                    let v = (x - 0.5) * 2.0;
                    if v.abs() < 0.03 { 0.0 } else { v }
                };
                let trim_norm_to_db = |x: f64| -> f64 {
                    let v = (x - 0.5) * 24.0;
                    if v.abs() < 0.35 { 0.0 } else { v }
                };
                // Tempo slider: center = 1.00, ±10% range (Pioneer FLX4 default ±10% feel, fine control!)
                let tempo_norm_to_rate = |x: f64| -> f64 {
                    let v = (x - 0.5) * 2.0;
                    if v.abs() < 0.006 {
                        1.0
                    } else {
                        1.0 + v * 0.10
                    }
                };

                match action.as_str() {
                    "deck_a_fader" => engine.dj_deck_set_fader(0, norm),
                    "deck_b_fader" => engine.dj_deck_set_fader(1, norm),
                    "crossfader" => engine.dj_set_crossfader((norm - 0.5) * 2.0),
                    "deck_a_eq_low" => engine.dj_deck_set_eq(0, "low", eq_norm_to_db(norm)),
                    "deck_a_eq_mid" => engine.dj_deck_set_eq(0, "mid", eq_norm_to_db(norm)),
                    "deck_a_eq_high" => engine.dj_deck_set_eq(0, "high", eq_norm_to_db(norm)),
                    "deck_b_eq_low" => engine.dj_deck_set_eq(1, "low", eq_norm_to_db(norm)),
                    "deck_b_eq_mid" => engine.dj_deck_set_eq(1, "mid", eq_norm_to_db(norm)),
                    "deck_b_eq_high" => engine.dj_deck_set_eq(1, "high", eq_norm_to_db(norm)),
                    "deck_a_filter" => engine.dj_deck_set_filter(0, filter_norm(norm)),
                    "deck_b_filter" => engine.dj_deck_set_filter(1, filter_norm(norm)),
                    "deck_a_trim" => engine.dj_deck_set_trim(0, trim_norm_to_db(norm)),
                    "deck_b_trim" => engine.dj_deck_set_trim(1, trim_norm_to_db(norm)),
                    "deck_a_tempo" => engine.dj_deck_set_rate(0, tempo_norm_to_rate(norm)),
                    "deck_b_tempo" => engine.dj_deck_set_rate(1, tempo_norm_to_rate(norm)),
                    "cue_mix" => {
                        let vol = engine.get_settings().cue_volume;
                        engine.dj_set_cue_mix(norm, vol);
                    }
                    "cue_volume" => {
                        let mix = engine.get_settings().cue_mix;
                        engine.dj_set_cue_mix(mix, norm);
                    }
                    "master_volume" => engine.dj_set_master_volume(norm),
                    _ => {}
                }
            }
            ResolvedEvent::Relative { action, ticks } => {
                if ticks == 0 {
                    return;
                }
                match action.as_str() {
                    "deck_a_jog" => engine.dj_deck_jog_delta(0, ticks),
                    "deck_b_jog" => engine.dj_deck_jog_delta(1, ticks),
                    "browse_scroll" => {
                        inner_arc.lock().emit_ui(MidiUiEvent::BrowseScroll { delta: ticks });
                    }
                    _ => {}
                }
            }
        }
    }

    fn spawn_hotplug_watcher(mgr: Arc<Self>) {
        thread::spawn(move || {
            // Brief initial wait so app finishes startup cleanly
            thread::sleep(Duration::from_millis(600));
            while mgr.running.load(Ordering::Relaxed) {
                let devices = list_midi_devices();
                let (currently_connected, auto_enabled, preferred) = {
                    let inner = mgr.inner.lock();
                    (
                        inner.connected_device.clone(),
                        inner.auto_connect_enabled,
                        inner.preferred_device.clone(),
                    )
                };

                if let Some(ref conn_name) = currently_connected {
                    let still_present = devices.iter().any(|d| d.has_input && d.name == *conn_name);
                    if !still_present {
                        mgr.in_conn.lock().take();
                        mgr.out_conn.lock().take();
                        let mut inner = mgr.inner.lock();
                        inner.connected_device = None;
                        inner.last_error = Some(format!("USB-MIDI '{conn_name}' losgekoppeld."));
                        let st = inner.status(false);
                        inner.emit_ui(MidiUiEvent::StatusChanged { status: st });
                    }
                } else if auto_enabled {
                    // Auto-connect preferred device or any Pioneer DDJ-FLX4 when plugged in!
                    let candidate = preferred
                        .as_ref()
                        .and_then(|pref| devices.iter().find(|d| d.has_input && d.name == *pref))
                        .or_else(|| devices.iter().find(|d| d.has_input && d.is_ddj_flx4));
                    if let Some(dev) = candidate {
                        let _ = mgr.connect(dev.name.clone());
                    }
                }

                thread::sleep(Duration::from_millis(1800));
            }
        });
    }

    fn spawn_led_feedback_loop(mgr: Arc<Self>) {
        thread::spawn(move || {
            let mut prev_state: [u8; 16] = [255; 16];
            while mgr.running.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(33));

                let is_out_open = mgr.out_conn.lock().is_some();
                if !is_out_open {
                    prev_state = [255; 16];
                    continue;
                }

                let snap = mgr.engine.snapshot();
                let db_to_vu = |db: f32| -> u8 {
                    let norm = ((db + 48.0) / 48.0).clamp(0.0, 1.0);
                    (norm * 127.0).round() as u8
                };

                let a = &snap.decks[0];
                let b = &snap.decks[1];
                let next_state: [u8; 16] = [
                    if a.playing { 0x7F } else { 0x00 },
                    if b.playing { 0x7F } else { 0x00 },
                    if a.loaded && !a.playing { 0x7F } else { 0x00 },
                    if b.loaded && !b.playing { 0x7F } else { 0x00 },
                    if a.sync_locked { 0x7F } else { 0x00 },
                    if b.sync_locked { 0x7F } else { 0x00 },
                    if a.pfl { 0x7F } else { 0x00 },
                    if b.pfl { 0x7F } else { 0x00 },
                    if snap.mixer.cue_mix > 0.45 { 0x7F } else { 0x00 },
                    db_to_vu(a.peak_l_db.max(a.peak_r_db)),
                    db_to_vu(b.peak_l_db.max(b.peak_r_db)),
                    0,
                    0,
                    0,
                    0,
                    0,
                ];

                let msgs: [(usize, [u8; 3]); 11] = [
                    (0, [0x90, 0x0B, next_state[0]]), // Deck A Play LED
                    (1, [0x91, 0x0B, next_state[1]]), // Deck B Play LED
                    (2, [0x90, 0x0C, next_state[2]]), // Deck A Cue LED
                    (3, [0x91, 0x0C, next_state[3]]), // Deck B Cue LED
                    (4, [0x90, 0x58, next_state[4]]), // Deck A Sync LED
                    (5, [0x91, 0x58, next_state[5]]), // Deck B Sync LED
                    (6, [0x90, 0x54, next_state[6]]), // Deck A PFL LED
                    (7, [0x91, 0x54, next_state[7]]), // Deck B PFL LED
                    (8, [0x96, 0x63, next_state[8]]), // Master Cue LED
                    (9, [0xB0, 0x02, next_state[9]]), // Deck A Channel VU
                    (10, [0xB1, 0x02, next_state[10]]), // Deck B Channel VU
                ];

                let mut guard = mgr.out_conn.lock();
                if let Some(conn) = guard.as_mut() {
                    for (idx, packet) in msgs {
                        if prev_state[idx] != next_state[idx] {
                            let _ = conn.send(&packet);
                            prev_state[idx] = next_state[idx];
                        }
                    }
                }
            }
        });
    }
}
