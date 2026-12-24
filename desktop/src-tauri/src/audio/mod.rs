pub mod decoder;
pub mod dsp;
pub mod engine;
pub mod wasapi_out;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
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
    pub limiter_gr_db: f32,
    pub bit_perfect_active: bool,
    pub output: OutputStatus,
    pub last_error: Option<String>,
}
