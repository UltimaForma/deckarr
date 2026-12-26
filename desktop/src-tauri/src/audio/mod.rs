pub mod decoder;
pub mod dsp;
pub mod engine;
pub mod wasapi_out;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoutingMode {
    StereoOnly,
    Quad4ch,
    DualDevice,
    SplitMono,
}

impl Default for RoutingMode {
    fn default() -> Self {
        RoutingMode::StereoOnly
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DualBusFrame {
    pub master_l: f64,
    pub master_r: f64,
    pub cue_l: f64,
    pub cue_r: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    #[serde(default = "default_channels_2")]
    pub shared_channels: u16,
    #[serde(default)]
    pub supports_4ch: bool,
}

fn default_channels_2() -> u16 {
    2
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutputStatus {
    pub device_id: String,
    pub device_name: String,
    pub exclusive_requested: bool,
    pub exclusive_active: bool,
    pub sample_rate: u32,
    pub bit_depth: u16,
    pub is_float: bool,
    pub format_label: String,
    pub warning: Option<String>,
    #[serde(default = "default_channels_2")]
    pub channels: u16,
    #[serde(default)]
    pub routing_mode: RoutingMode,
    #[serde(default)]
    pub cue_device_name: Option<String>,
    #[serde(default)]
    pub cue_active: bool,
}

impl Default for OutputStatus {
    fn default() -> Self {
        Self {
            device_id: String::new(),
            device_name: "System Default".to_string(),
            exclusive_requested: false,
            exclusive_active: false,
            sample_rate: 48_000,
            bit_depth: 32,
            is_float: true,
            format_label: "Initializing WASAPI...".to_string(),
            warning: None,
            channels: 2,
            routing_mode: RoutingMode::StereoOnly,
            cue_device_name: None,
            cue_active: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AudioSettings {
    pub mode: String,           // direct | gapless | crossfade | automix
    pub auto_dj: bool,
    pub dsp_bypass: bool,
    pub replay_gain: String,    // off | lufs14 | lufs16
    pub crossfade_sec: f64,
    pub automix_beats: u32,     // 16 | 32 | 64
    pub automix_style: String,  // smart | bass_swap | echo_out | filter_blend | drop_swap | wash
    pub beatmatch: bool,
    pub bass_swap: bool,
    pub hpf_sweep: bool,
    pub smart_cues: bool,
    pub crossfeed: bool,
    pub eq_preset: String,
    pub preamp_db: f64,
    pub eq_gains: [f64; 10],
    pub volume: f64,
    pub muted: bool,
    pub device_id: String,      // "" = Windows Default
    pub wasapi_exclusive: bool, // true = bit-perfect Exclusive mode (falls back cleanly if unavailable)
    pub routing_mode: RoutingMode,
    pub cue_device_id: String,
    pub cue_mix: f64,           // 0.0 = 100% PFL Cue .. 1.0 = 100% Master
    pub cue_volume: f64,        // 0.0..1.0
    pub crossfader_curve: String, // constant_power | linear | sharp_cut
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            mode: "gapless".to_string(),
            auto_dj: true,
            dsp_bypass: false,
            replay_gain: "lufs14".to_string(),
            crossfade_sec: 8.0,
            automix_beats: 32,
            automix_style: "smart".to_string(),
            beatmatch: true,
            bass_swap: true,
            hpf_sweep: true,
            smart_cues: true,
            crossfeed: false,
            eq_preset: "flat".to_string(),
            preamp_db: 0.0,
            eq_gains: [0.0; 10],
            volume: 0.9,
            muted: false,
            device_id: String::new(),
            wasapi_exclusive: false,
            routing_mode: RoutingMode::StereoOnly,
            cue_device_id: String::new(),
            cue_mix: 0.0,
            cue_volume: 0.85,
            crossfader_curve: "constant_power".to_string(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct TrackSegment {
    pub start: f64,
    pub end: f64,
    pub label: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct TrackMeta {
    pub file_path: String,
    pub label: String,
    pub artist: String,
    pub title: String,
    pub album: String,
    pub cover_url: String,
    pub format: String,
    pub bpm: Option<f64>,
    pub camelot_key: Option<String>,
    pub musical_key: Option<String>,
    pub loudness_lufs: Option<f64>,
    pub replaygain_db: Option<f64>,
    pub true_peak_db: Option<f64>,
    pub beat_offset_sec: Option<f64>,
    pub mix_in_sec: Option<f64>,
    pub mix_out_sec: Option<f64>,
    pub is_mixed_album: bool,
    pub downbeats: Vec<f64>,
    pub segments: Vec<TrackSegment>,
    pub queue_index: i32,
    pub match_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransitionTelemetry {
    pub style: String,
    pub elapsed_sec: f64,
    pub duration_sec: f64,
    pub swap_sec: f64,
    pub bass_swap: bool,
    pub bass_swapped: bool,
    pub mix_start_a: f64,
    pub mix_end_a: f64,
    pub mix_start_b: f64,
    pub mix_end_b: f64,
    pub rate_a: f64,
    pub rate_b: f64,
    pub deck_b_position_sec: f64,
    pub deck_b_duration_sec: f64,
    pub deck_b_queue_index: i32,
    pub deck_b_label: String,
    pub deck_a_gain: f32,
    pub deck_b_gain: f32,
    pub deck_a_bass: f32,
    pub deck_b_bass: f32,
    pub deck_a_hpf_hz: f32,
    pub deck_b_lpf_hz: f32,
    pub deck_a_echo: f32,
    pub deck_a_reverb: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingSummary {
    pub title: String,
    pub folder: String,
    pub wav_path: String,
    pub cue_path: String,
    pub duration_sec: f64,
    pub track_count: usize,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DeckSnapshot {
    pub deck_index: usize,
    pub loaded: bool,
    pub loading: bool,
    pub playing: bool,
    pub position_sec: f64,
    pub duration_sec: f64,
    pub cue_sec: f64,
    pub rate: f64,
    pub base_bpm: Option<f64>,
    pub effective_bpm: Option<f64>,
    pub beat_phase: f32,
    pub bar_phase: f32,
    pub sync_locked: bool,
    pub fader: f32,
    pub trim_db: f32,
    pub effective_gain: f32,
    pub eq_low_db: f32,
    pub eq_mid_db: f32,
    pub eq_high_db: f32,
    pub kill_low: bool,
    pub kill_mid: bool,
    pub kill_high: bool,
    pub filter_val: f32,
    pub pfl: bool,
    pub peak_l_db: f32,
    pub peak_r_db: f32,
    pub file_path: String,
    pub label: String,
    pub camelot_key: Option<String>,
    pub queue_index: i32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MixerSnapshot {
    pub dj_manual_mode: bool,
    pub crossfader: f32,
    pub crossfader_curve: String,
    pub cue_mix: f32,
    pub cue_volume: f32,
    pub cue_output_active: bool,
    pub cue_output_label: String,
    pub routing_mode: RoutingMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineStateSnapshot {
    pub playing: bool,
    pub loading: bool,
    pub position_sec: f64,
    pub duration_sec: f64,
    pub source_sample_rate: u32,
    pub source_bit_depth: u16,
    pub active_deck: usize,
    pub queue_index: i32,
    pub standby_ready: bool,
    pub is_transitioning: bool,
    pub transition_status: String,
    pub transition_telemetry: Option<TransitionTelemetry>,
    pub recording: bool,
    pub recording_sec: f64,
    pub recording_tracks: usize,
    pub peak_l_db: f32,
    pub peak_r_db: f32,
    pub cue_peak_l_db: f32,
    pub cue_peak_r_db: f32,
    pub limiter_gr_db: f32,
    pub bit_perfect_active: bool,
    pub output: OutputStatus,
    pub decks: [DeckSnapshot; 2],
    pub mixer: MixerSnapshot,
    pub last_error: Option<String>,
}
