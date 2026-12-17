use std::f64::consts::FRAC_PI_2;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;

use parking_lot::Mutex;

use super::decoder::{fetch_and_decode, DecodedTrack};
use super::dsp::{db_to_linear, linear_to_db, DeckStripDsp, MasterDsp};
use super::wasapi_out::{spawn_wasapi_stream, WasapiStreamHandle};
use super::{AudioSettings, EngineStateSnapshot, OutputStatus, TrackMeta};

#[derive(Debug, Clone)]
pub enum EngineNotification {
    NeedPreload { current_queue_index: i32 },
    TrackEnded { queue_index: i32 },
    ActiveDeckChanged { queue_index: i32, meta: TrackMeta },
    TransitionStatus { message: String },
}

struct Deck {
    track: Option<Arc<DecodedTrack>>,
    meta: Option<TrackMeta>,
    frame_pos: f64,
    playing: bool,
    rate: f64,          // tempo multiplier (1.0 = original BPM)
    target_rate: f64,   // smooth pitch recovery target after mix
    recovery_rate_per_sec: f64,
    strip: DeckStripDsp,
}

impl Deck {
    fn new() -> Self {
        Self {
            track: None,
            meta: None,
            frame_pos: 0.0,
            playing: false,
            rate: 1.0,
            target_rate: 1.0,
            recovery_rate_per_sec: 0.0,
            strip: DeckStripDsp::new(),
        }
    }

    fn position_sec(&self) -> f64 {
        match &self.track {
            Some(t) if t.sample_rate > 0 => self.frame_pos / (t.sample_rate as f64),
            _ => 0.0,
        }
    }

    fn duration_sec(&self) -> f64 {
        self.track.as_ref().map(|t| t.duration_sec).unwrap_or(0.0)
    }

    fn sample_rate(&self) -> u32 {
        self.track.as_ref().map(|t| t.sample_rate).unwrap_or(44_100)
    }

    fn bit_depth(&self) -> u16 {
        self.track.as_ref().map(|t| t.bit_depth).unwrap_or(16)
    }
}

#[derive(Debug, Clone)]
struct ActiveTransition {
    style: String,
    elapsed_sec: f64,
    duration_sec: f64,
    swap_sec: f64,
    swap_dur: f64,
    beat_sec: f64,
    matched_rate: f64,
    bass_swap: bool,
    hpf_sweep: bool,
    sync_label: String,
    next_label: String,
    swap_announced: bool,
    filter_update_counter: u32,
}

struct SharedState {
    decks: [Deck; 2],
    active_idx: usize,
    settings: AudioSettings,
    dsp: MasterDsp,
    loading: bool,
    standby_loading: bool,
    standby_ready: bool,
    preload_requested_for: i32,
    mix_now_requested: bool,
    last_automix_style: String,
    transition: Option<ActiveTransition>,
    transition_status: String,
    peak_l: f64,
    peak_r: f64,
    last_error: Option<String>,
    pending_reopen_rate: Option<u32>,
    notify_cb: Option<Arc<dyn Fn(EngineNotification) + Send + Sync>>,
}

impl SharedState {
    fn new(sample_rate: u32) -> Self {
        let mut decks = [Deck::new(), Deck::new()];
        decks[0].strip.xfade_gain = 1.0;
        decks[1].strip.xfade_gain = 0.0;
        Self {
            decks,
            active_idx: 0,
            settings: AudioSettings::default(),
            dsp: MasterDsp::new(sample_rate),
            loading: false,
            standby_loading: false,
            standby_ready: false,
            preload_requested_for: -999,
            mix_now_requested: false,
            last_automix_style: String::new(),
            transition: None,
            transition_status: String::new(),
            peak_l: 0.0,
            peak_r: 0.0,
            last_error: None,
            pending_reopen_rate: None,
            notify_cb: None,
        }
    }

    fn emit(&self, ev: EngineNotification) {
        if let Some(cb) = &self.notify_cb {
            cb(ev);
        }
    }

    fn apply_replay_gain_to_deck(&mut self, idx: usize) {
        let is_direct = self.settings.mode == "direct" || self.settings.dsp_bypass;
        if is_direct || self.settings.replay_gain == "off" {
            self.decks[idx].strip.rg_gain = 1.0;
            return;
        }
        let db = match &self.decks[idx].meta {
            Some(meta) => {
                if let Some(rg) = meta.replaygain_db {
                    let mut d = rg;
                    if self.settings.replay_gain == "lufs16" {
                        d -= 2.0;
                    }
                    if let Some(tp) = meta.true_peak_db {
                        if tp + d > -1.0 {
                            d = -1.0 - tp;
                        }
                    }
                    d.clamp(-14.0, 6.0)
                } else if self.settings.replay_gain == "lufs16" {
                    -3.5
                } else {
                    -2.0
                }
            }
            None => -2.0,
        };
        self.decks[idx].strip.rg_gain = db_to_linear(db);
    }

    fn refresh_dsp(&mut self) {
        let is_direct_single = (self.settings.mode == "direct" || self.settings.dsp_bypass)
            && self.transition.is_none();
        self.dsp.apply_eq_and_dsp(
            self.settings.preamp_db,
            &self.settings.eq_gains,
            self.settings.crossfeed,
            is_direct_single,
        );
        self.apply_replay_gain_to_deck(0);
        self.apply_replay_gain_to_deck(1);
    }

    fn effective_mode(&self) -> &str {
        let active = &self.decks[self.active_idx];
        if let Some(m) = &active.meta {
            if m.is_mixed_album {
                return "gapless";
            }
        }
        self.settings.mode.as_str()
    }

    fn compute_trigger_sec(&self) -> Option<(String, f64, f64, f64)> {
        let active = &self.decks[self.active_idx];
        let dur = active.duration_sec();
        if dur < 1.0 {
            return None;
        }
        let mode = self.effective_mode().to_string();
        if mode == "direct" || mode == "gapless" {
            // Direct and Gapless use 0.000 ms sample-exact handover at the final frame in render_audio()
            return Some((mode, dur, 0.0, 0.44));
        }
        if mode == "crossfade" {
            let cf = self.settings.crossfade_sec.clamp(2.0, 16.0).min(dur * 0.4);
            return Some((mode, (dur - cf).max(1.0), cf, 0.44));
        }

        // DJ Automix trigger calculation (uses smart mix_out_sec cuepoint if available)
        let bpm_a = active
            .meta
            .as_ref()
            .and_then(|m| m.bpm)
            .filter(|&b| b >= 60.0 && b <= 220.0)
            .unwrap_or(134.0);
        let beat_sec = 60.0 / bpm_a;
        let beats = self.settings.automix_beats.clamp(16, 64) as f64;
        let trans_sec = (beats * beat_sec).clamp(6.0, 32.0).min(dur * 0.35);

        let trigger = if self.settings.smart_cues {
            if let Some(mix_out) = active.meta.as_ref().and_then(|m| m.mix_out_sec) {
                if mix_out > 10.0 && mix_out < dur - 3.0 {
                    mix_out
                } else {
                    (dur - trans_sec - 2.0).max(dur * 0.65)
                }
            } else {
                (dur - trans_sec - 2.0).max(dur * 0.65)
            }
        } else {
            (dur - trans_sec - 1.0).max(dur * 0.65)
        };

        Some((mode, trigger, trans_sec, beat_sec))
    }

    fn pick_automix_style(&mut self, bpm_a: f64, bpm_b: Option<f64>, matched_rate: f64) -> String {
        let req = self.settings.automix_style.as_str();
        if req != "smart" {
            self.last_automix_style = req.to_string();
            return req.to_string();
        }
        let bpm_gap = bpm_b.map(|b| (bpm_a - b).abs()).unwrap_or(0.0);
        let rate_diff = (matched_rate - 1.0).abs();

        let pool: &[&str] = if bpm_gap > 7.5 || rate_diff > 0.065 {
            &["echo_out", "wash"]
        } else if bpm_gap <= 2.5 {
            &["bass_swap", "filter_blend", "wash", "echo_out"]
        } else {
            &["filter_blend", "bass_swap", "wash", "echo_out"]
        };

        // Deterministic rotating variety so back-to-back tracks never repeat the same style
        let next = pool
            .iter()
            .copied()
            .find(|&s| s != self.last_automix_style.as_str())
            .unwrap_or(pool[0]);
        self.last_automix_style = next.to_string();
        next.to_string()
    }

    /// Snap a given track position to the nearest clean downbeat or beatgrid phase.
    fn compute_phase_aligned_start(meta_a: &TrackMeta, pos_a: f64, meta_b: &TrackMeta, start_b: f64) -> f64 {
        let bpm_a = meta_a.bpm.filter(|&b| b >= 60.0 && b <= 220.0);
        let bpm_b = meta_b.bpm.filter(|&b| b >= 60.0 && b <= 220.0);
        let (Some(ba), Some(bb)) = (bpm_a, bpm_b) else {
            return start_b;
        };
        let beat_a = 60.0 / ba;
        let beat_b = 60.0 / bb;

        // Determine current beat phase of Deck A using AI downbeats if present
        let phase_a = if let Some(&db) = meta_a
            .downbeats
            .iter()
            .rev()
            .find(|&&t| t <= pos_a + 0.02)
        {
            ((pos_a - db) / beat_a).rem_euclid(4.0)
        } else {
            let off = meta_a.beat_offset_sec.unwrap_or(0.0);
            ((pos_a - off) / beat_a).rem_euclid(4.0)
        };

        // Find nearest downbeat in Deck B at or near start_b, then apply Deck A's exact fractional phase
        let anchor_b = if let Some(&db) = meta_b
            .downbeats
            .iter()
            .find(|&&t| t >= (start_b - 2.0).max(0.0))
        {
            db
        } else {
            let off = meta_b.beat_offset_sec.unwrap_or(0.0);
            let k = ((start_b - off) / (beat_b * 4.0)).round().max(0.0);
            off + k * beat_b * 4.0
        };

        (anchor_b + phase_a * beat_b).max(0.0)
    }

    fn start_transition_now(&mut self, mode: &str, planned_dur: f64) {
        if self.transition.is_some() || !self.standby_ready {
            return;
        }
        let a_idx = self.active_idx;
        let b_idx = 1 - a_idx;
        if self.decks[b_idx].track.is_none() {
            return;
        }

        let pos_a = self.decks[a_idx].position_sec();
        let dur_a = self.decks[a_idx].duration_sec();
        let rem_a = (dur_a - pos_a - 0.05).max(0.05);
        let meta_a = self.decks[a_idx].meta.clone().unwrap_or_default();
        let meta_b = self.decks[b_idx].meta.clone().unwrap_or_default();

        // Freeze any pitch recovery on Deck A so tempo stays 100% locked during transition
        self.decks[a_idx].recovery_rate_per_sec = 0.0;

        if mode != "automix" {
            let t_dur = if mode == "gapless" {
                0.025
            } else {
                planned_dur.clamp(2.0, 16.0).min(rem_a)
            };
            self.decks[b_idx].frame_pos = 0.0;
            self.decks[b_idx].rate = 1.0;
            self.decks[b_idx].target_rate = 1.0;
            self.decks[b_idx].recovery_rate_per_sec = 0.0;
            self.decks[b_idx].strip.reset_neutral(0.0);
            self.decks[b_idx].playing = true;

            let msg = if mode == "gapless" {
                "Gapless 0ms Handover".to_string()
            } else {
                format!("Crossfade ({:.0}s) → {}", t_dur, meta_b.label)
            };
            self.transition_status = msg.clone();
            self.emit(EngineNotification::TransitionStatus { message: msg });

            self.transition = Some(ActiveTransition {
                style: mode.to_string(),
                elapsed_sec: 0.0,
                duration_sec: t_dur,
                swap_sec: t_dur * 0.5,
                swap_dur: 0.5,
                beat_sec: 0.44,
                matched_rate: 1.0,
                bass_swap: false,
                hpf_sweep: false,
                sync_label: String::new(),
                next_label: meta_b.label.clone(),
                swap_announced: true,
                filter_update_counter: 0,
            });
            self.refresh_dsp();
            return;
        }

        // === SAMPLE-ACCURATE BEATGRID-LOCKED DJ AUTOMIX ===
        let bpm_a = meta_a
            .bpm
            .filter(|&b| b >= 60.0 && b <= 220.0)
            .unwrap_or(134.0)
            * self.decks[a_idx].rate;
        let bpm_b = meta_b.bpm.filter(|&b| b >= 60.0 && b <= 220.0);

        let mut matched_rate = 1.0;
        let mut can_beatmatch = false;
        if self.settings.beatmatch {
            if let Some(bb) = bpm_b {
                let mut ratio = bpm_a / bb;
                if ratio > 1.8 && ratio < 2.2 {
                    ratio /= 2.0;
                } else if ratio > 0.45 && ratio < 0.56 {
                    ratio *= 2.0;
                }
                if (0.90..=1.10).contains(&ratio) {
                    matched_rate = ratio;
                    can_beatmatch = true;
                }
            }
        }

        let beat_sec = 60.0 / bpm_a;
        let raw_t = planned_dur.clamp(6.0, 32.0).min((rem_a - 0.1).max(4.0));
        let bars = (raw_t / (beat_sec * 4.0)).round().max(2.0);
        let t_dur = (bars * beat_sec * 4.0).min(rem_a).max(4.0);
        let half_bars = (bars * 0.5).round().max(1.0);
        let swap_sec = (half_bars * beat_sec * 4.0).clamp(t_dur * 0.35, t_dur * 0.65);
        let swap_dur = (beat_sec * 2.0).clamp(0.75, 1.8);

        let mut style = self.pick_automix_style(bpm_a, bpm_b, matched_rate);
        if !can_beatmatch && bpm_b.is_some() && (style == "bass_swap" || style == "drop_swap") {
            style = if self.last_automix_style == "echo_out" {
                "wash".to_string()
            } else {
                "echo_out".to_string()
            };
        }

        // Compute exact Mix-In cue + phase-aligned sample frame on Deck B (0.0 ms jitter!)
        let raw_start_b = if self.settings.smart_cues {
            meta_b.mix_in_sec.unwrap_or(0.0).max(0.0)
        } else {
            0.0
        };
        let aligned_start_b = if can_beatmatch {
            Self::compute_phase_aligned_start(&meta_a, pos_a, &meta_b, raw_start_b)
        } else {
            raw_start_b
        };
        let sr_b = self.decks[b_idx].sample_rate() as f64;
        let max_start = (self.decks[b_idx].duration_sec() - t_dur - 2.0).max(0.0);
        let clamped_start = aligned_start_b.min(max_start);

        self.decks[b_idx].frame_pos = clamped_start * sr_b;
        self.decks[b_idx].rate = matched_rate;
        self.decks[b_idx].target_rate = matched_rate;
        self.decks[b_idx].recovery_rate_per_sec = 0.0;
        self.decks[b_idx].strip.reset_neutral(0.0);
        self.decks[b_idx].playing = true;

        // Configure tempo-synced 3/4-beat DJM echo delay
        self.dsp.echo.set_delay_sec((beat_sec * 0.75).clamp(0.18, 1.1));

        let pct = (matched_rate - 1.0) * 100.0;
        let sync_label = if !can_beatmatch && bpm_b.is_some() {
            format!("BPM Jump {:.1}→{:.1}", bpm_a, bpm_b.unwrap())
        } else if pct.abs() >= 0.1 {
            format!("Sample-Locked {:.1} BPM ({:+.1}%)", bpm_a, pct)
        } else {
            format!("Sample-Locked {:.1} BPM (0.0ms)", bpm_a)
        };

        let key_tag = meta_b
            .camelot_key
            .as_deref()
            .filter(|k| !k.is_empty())
            .map(|k| format!(" [{k}]"))
            .unwrap_or_default();

        let icon_name = match style.as_str() {
            "echo_out" => "🌊 Echo Out (3/4b DJM)",
            "filter_blend" => "🎚 Filter Blend",
            "drop_swap" => "⚡ Drop-Swap",
            "wash" => "✨ Breakdown Wash",
            _ => "🎛 Bass-Swap",
        };
        let msg = format!("{icon_name} ({sync_label}) → {}{key_tag}", meta_b.label);
        self.transition_status = msg.clone();
        self.emit(EngineNotification::TransitionStatus { message: msg });

        self.transition = Some(ActiveTransition {
            style,
            elapsed_sec: 0.0,
            duration_sec: t_dur,
            swap_sec,
            swap_dur,
            beat_sec,
            matched_rate,
            bass_swap: self.settings.bass_swap,
            hpf_sweep: self.settings.hpf_sweep,
            sync_label,
            next_label: format!("{}{key_tag}", meta_b.label),
            swap_announced: false,
            filter_update_counter: 0,
        });
        self.mix_now_requested = false;
        self.refresh_dsp();
    }

    fn update_transition_dsp(&mut self, out_sr: u32, dt_sec: f64) {
        let Some(mut tr) = self.transition.take() else {
            return;
        };

        tr.elapsed_sec += dt_sec;
        let a_idx = self.active_idx;
        let b_idx = 1 - a_idx;
        let prog = (tr.elapsed_sec / tr.duration_sec).clamp(0.0, 1.0);
        let sr = out_sr as f64;

        // Equal-Power S-curves
        let fade_in = (prog * FRAC_PI_2).sin();
        let fade_out = (prog * FRAC_PI_2).cos();

        tr.filter_update_counter = tr.filter_update_counter.wrapping_add(1);
        let update_filters = tr.filter_update_counter % 64 == 1;

        match tr.style.as_str() {
            "gapless" => {
                self.decks[a_idx].strip.xfade_gain = 1.0 - prog;
                self.decks[b_idx].strip.xfade_gain = prog;
            }
            "crossfade" => {
                self.decks[a_idx].strip.xfade_gain = fade_out;
                self.decks[b_idx].strip.xfade_gain = fade_in;
            }
            "echo_out" => {
                let p_in = (tr.elapsed_sec / (tr.duration_sec * 0.78)).clamp(0.0, 1.0);
                let p_out = (tr.elapsed_sec / (tr.duration_sec * 0.82)).clamp(0.0, 1.0);
                self.decks[b_idx].strip.xfade_gain = (p_in * FRAC_PI_2).sin();
                self.decks[a_idx].strip.xfade_gain = (p_out * FRAC_PI_2).cos();
                let echo_p = if tr.elapsed_sec <= tr.swap_sec {
                    (tr.elapsed_sec / tr.swap_sec).clamp(0.0, 1.0) * 0.65
                } else {
                    let rem = (tr.elapsed_sec - tr.swap_sec) / (tr.beat_sec * 4.0).max(0.5);
                    (1.0 - rem).clamp(0.0, 1.0) * 0.65
                };
                self.decks[a_idx].strip.echo_send = echo_p;
                self.dsp.echo.feedback = if prog < 0.78 { 0.48 } else { 0.48 * (1.0 - (prog - 0.78) / 0.22).max(0.0) };

                if update_filters {
                    let b_low = 190.0 * (20.0 / 190.0_f64).powf((tr.elapsed_sec / tr.swap_sec).clamp(0.0, 1.0));
                    self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                    let a_hpf = 20.0 * (1400.0 / 20.0_f64).powf((prog / 0.88).clamp(0.0, 1.0));
                    self.decks[a_idx].strip.hpf.set_highpass(sr, a_hpf, 0.85);
                }
            }
            "filter_blend" => {
                self.decks[b_idx].strip.xfade_gain = fade_in;
                self.decks[a_idx].strip.xfade_gain = fade_out;
                if update_filters {
                    let b_lpf = 520.0 * (22000.0 / 520.0_f64).powf((prog / 0.78).clamp(0.0, 1.0));
                    self.decks[b_idx].strip.lpf.set_lowpass(sr, b_lpf, 0.80);
                    let b_low = 190.0 * (20.0 / 190.0_f64).powf((tr.elapsed_sec / tr.swap_sec).clamp(0.0, 1.0));
                    self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                    let a_hpf = 20.0 * (1900.0 / 20.0_f64).powf(prog);
                    self.decks[a_idx].strip.hpf.set_highpass(sr, a_hpf, 0.85);
                    self.decks[a_idx].strip.mid_peak.set_peaking(sr, 1000.0, 0.7, -3.5 * prog);
                }
            }
            "drop_swap" => {
                let cut_dur = (tr.beat_sec * 0.85).max(0.32);
                let cut_start = (tr.swap_sec - cut_dur * 0.5).max(0.2);
                let cut_end = (tr.swap_sec + cut_dur * 0.5).min(tr.duration_sec);
                if tr.elapsed_sec < cut_start {
                    let p = (tr.elapsed_sec / cut_start).clamp(0.0, 1.0);
                    self.decks[b_idx].strip.xfade_gain = 0.68 * p;
                    self.decks[a_idx].strip.xfade_gain = 1.0 - 0.12 * p;
                } else {
                    let p = ((tr.elapsed_sec - cut_start) / (cut_end - cut_start).max(0.05)).clamp(0.0, 1.0);
                    self.decks[b_idx].strip.xfade_gain = 0.68 + 0.32 * p;
                    self.decks[a_idx].strip.xfade_gain = 0.88 * (1.0 - p);
                }
                let echo_p = if tr.elapsed_sec >= tr.swap_sec - tr.beat_sec * 2.0 && tr.elapsed_sec <= tr.swap_sec + tr.beat_sec * 1.2 {
                    0.65 * (1.0 - ((tr.elapsed_sec - tr.swap_sec).abs() / (tr.beat_sec * 2.0)).clamp(0.0, 1.0))
                } else {
                    0.0
                };
                self.decks[a_idx].strip.echo_send = echo_p;
                self.dsp.echo.feedback = if prog < 0.85 { 0.45 } else { 0.0 };
                if update_filters {
                    let p_low = ((tr.elapsed_sec - cut_start) / (cut_end - cut_start).max(0.05)).clamp(0.0, 1.0);
                    let b_low = 220.0 * (20.0 / 220.0_f64).powf(p_low);
                    self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                }
            }
            "wash" => {
                let p_in = (prog / 0.92).clamp(0.0, 1.0);
                let p_out = (prog / 0.88).clamp(0.0, 1.0);
                self.decks[b_idx].strip.xfade_gain = (p_in * FRAC_PI_2).sin();
                self.decks[a_idx].strip.xfade_gain = (p_out * FRAC_PI_2).cos();
                let rev_p = if tr.elapsed_sec <= tr.swap_sec {
                    (tr.elapsed_sec / tr.swap_sec).clamp(0.0, 1.0) * 0.62
                } else {
                    (1.0 - (tr.elapsed_sec - tr.swap_sec) / (tr.duration_sec - tr.swap_sec).max(0.5)).clamp(0.0, 1.0) * 0.62
                };
                self.decks[a_idx].strip.reverb_send = rev_p;
                if update_filters {
                    let b_lpf = 850.0 * (22000.0 / 850.0_f64).powf((prog / 0.72).clamp(0.0, 1.0));
                    self.decks[b_idx].strip.lpf.set_lowpass(sr, b_lpf, 0.80);
                    let a_hpf = 20.0 * (1900.0 / 20.0_f64).powf(p_in);
                    self.decks[a_idx].strip.hpf.set_highpass(sr, a_hpf, 0.85);
                    let p_swap = ((tr.elapsed_sec - (tr.swap_sec - tr.swap_dur * 0.5)) / tr.swap_dur).clamp(0.0, 1.0);
                    let b_low = 200.0 * (20.0 / 200.0_f64).powf(p_swap);
                    self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                }
            }
            _ => {
                // Classic Pioneer DJM Equal-Power Bass-Swap
                self.decks[b_idx].strip.xfade_gain = fade_in;
                self.decks[a_idx].strip.xfade_gain = fade_out;

                let swap_start = (tr.swap_sec - tr.swap_dur * 0.5).max(0.2);
                let swap_p = ((tr.elapsed_sec - swap_start) / tr.swap_dur).clamp(0.0, 1.0);

                if tr.bass_swap && !tr.swap_announced && tr.elapsed_sec >= tr.swap_sec {
                    tr.swap_announced = true;
                    let msg = format!("🔥 BASS-SWAP! ({}) → {}", tr.sync_label, tr.next_label);
                    self.transition_status = msg.clone();
                    self.emit(EngineNotification::TransitionStatus { message: msg });
                }

                if update_filters {
                    let b_hi = -2.5 * (1.0 - (prog / 0.45).clamp(0.0, 1.0));
                    self.decks[b_idx].strip.high_shelf.set_highshelf(sr, 5500.0, b_hi);
                    self.decks[a_idx].strip.mid_peak.set_peaking(sr, 1000.0, 0.7, -3.2 * prog);

                    if tr.bass_swap {
                        let b_low = 210.0 * (20.0 / 210.0_f64).powf(swap_p);
                        self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                        self.decks[b_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -14.0 * (1.0 - swap_p));

                        let a_low = 20.0 * (220.0 / 20.0_f64).powf(swap_p);
                        self.decks[a_idx].strip.low_cut.set_highpass(sr, a_low, 0.72);
                        self.decks[a_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -15.0 * swap_p);
                    }
                    if tr.hpf_sweep && tr.elapsed_sec >= tr.swap_sec {
                        let hp_p = ((tr.elapsed_sec - tr.swap_sec) / (tr.duration_sec - tr.swap_sec).max(0.5)).clamp(0.0, 1.0);
                        let a_hpf = 20.0 * (1400.0 / 20.0_f64).powf(hp_p);
                        self.decks[a_idx].strip.hpf.set_highpass(sr, a_hpf, 0.85);
                    }
                }
            }
        }

        if tr.elapsed_sec >= tr.duration_sec {
            // Complete handover cleanly!
            self.decks[a_idx].playing = false;
            self.decks[a_idx].strip.reset_neutral(0.0);
            self.decks[a_idx].rate = 1.0;

            self.decks[b_idx].strip.reset_neutral(1.0);
            // Smooth 12-second pitch recovery back to 1.000
            let diff = (1.0 - tr.matched_rate).abs();
            if diff > 0.0015 {
                self.decks[b_idx].target_rate = 1.0;
                self.decks[b_idx].recovery_rate_per_sec = diff / 12.0;
            } else {
                self.decks[b_idx].rate = 1.0;
                self.decks[b_idx].target_rate = 1.0;
                self.decks[b_idx].recovery_rate_per_sec = 0.0;
            }

            self.active_idx = b_idx;
            self.standby_ready = false;
            self.standby_loading = false;
            self.preload_requested_for = -999;
            self.transition_status.clear();
            self.dsp.echo.feedback = 0.0;

            if let Some(meta) = self.decks[b_idx].meta.clone() {
                let q_idx = meta.queue_index;
                self.emit(EngineNotification::ActiveDeckChanged {
                    queue_index: q_idx,
                    meta,
                });
            }
            self.emit(EngineNotification::TransitionStatus {
                message: String::new(),
            });

            // If in WASAPI Exclusive and the promoted track has a different sample rate, request clean reopen
            if self.settings.wasapi_exclusive {
                let new_sr = self.decks[b_idx].sample_rate();
                if new_sr != self.dsp.sample_rate {
                    self.pending_reopen_rate = Some(new_sr);
                }
            }
            self.refresh_dsp();
        } else {
            self.transition = Some(tr);
        }
    }

    fn render_audio(&mut self, out_sr: u32, out_frames: &mut [(f64, f64)]) {
        if self.dsp.sample_rate != out_sr {
            self.dsp = MasterDsp::new(out_sr);
            self.refresh_dsp();
        }

        let inv_out_sr = 1.0 / (out_sr.max(8_000) as f64);
        let dt_block = (out_frames.len() as f64) * inv_out_sr;

        // Check preload & transition triggers once per block
        if self.decks[self.active_idx].playing && self.transition.is_none() {
            if let Some((mode, trigger_sec, trans_sec, _)) = self.compute_trigger_sec() {
                let pos = self.decks[self.active_idx].position_sec();
                let cur_q = self.decks[self.active_idx]
                    .meta
                    .as_ref()
                    .map(|m| m.queue_index)
                    .unwrap_or(-1);

                // Eagerly preload Deck B as soon as Deck A has been playing for 1.5s (or immediately on Mix Now)
                // so even skipping near the end of a track or hitting Mix Now is ALWAYS 100% gapless!
                if !self.standby_ready
                    && !self.standby_loading
                    && self.preload_requested_for != cur_q
                    && (self.mix_now_requested || pos >= 1.5 || pos >= (trigger_sec - 30.0).max(0.0))
                {
                    self.preload_requested_for = cur_q;
                    self.emit(EngineNotification::NeedPreload {
                        current_queue_index: cur_q,
                    });
                }

                // Launch Crossfade or Beatgrid-Locked Automix when trigger_sec (or Mix Now) is reached.
                // (Gapless & Direct perform 0.000 ms sample-exact handover directly inside the sample loop below!)
                if self.standby_ready
                    && (mode == "crossfade" || mode == "automix")
                    && (self.mix_now_requested || pos >= trigger_sec)
                {
                    self.start_transition_now(&mode, trans_sec);
                }
            }
        }

        // Smooth pitch-ride recovery on active deck after an automix transition
        let a_idx = self.active_idx;
        if self.decks[a_idx].recovery_rate_per_sec > 0.0 && self.transition.is_none() {
            let step = self.decks[a_idx].recovery_rate_per_sec * dt_block;
            let cur = self.decks[a_idx].rate;
            let tgt = self.decks[a_idx].target_rate;
            if (tgt - cur).abs() <= step {
                self.decks[a_idx].rate = tgt;
                self.decks[a_idx].recovery_rate_per_sec = 0.0;
            } else if tgt > cur {
                self.decks[a_idx].rate += step;
            } else {
                self.decks[a_idx].rate -= step;
            }
        }

        let vol = if self.settings.muted {
            0.0
        } else {
            self.settings.volume.clamp(0.0, 1.0)
        };
        let bypass_dsp = (self.settings.mode == "direct" || self.settings.dsp_bypass)
            && self.transition.is_none();

        let mut block_peak_l = 0.0_f64;
        let mut block_peak_r = 0.0_f64;
        let mut ended_queue_idx: Option<i32> = None;

        for frame in out_frames.iter_mut() {
            if self.transition.is_some() {
                self.update_transition_dsp(out_sr, inv_out_sr);
            }

            // 0.000 ms sample-exact Gapless / Direct handover:
            // If the active deck reached its final sample and standby Deck B is already decoded in RAM,
            // switch active_idx on THIS EXACT SAMPLE with zero silent samples and zero overlap!
            if self.transition.is_none() {
                let a_idx = self.active_idx;
                let reached_end = self.decks[a_idx].playing
                    && self.decks[a_idx]
                        .track
                        .as_ref()
                        .map(|t| self.decks[a_idx].frame_pos >= (t.total_frames as f64))
                        .unwrap_or(false);

                if reached_end {
                    let b_idx = 1 - a_idx;
                    if self.standby_ready && self.decks[b_idx].track.is_some() {
                        let sr_a = self.decks[a_idx].sample_rate() as f64;
                        let total_a = self.decks[a_idx]
                            .track
                            .as_ref()
                            .map(|t| t.total_frames as f64)
                            .unwrap_or(0.0);
                        let overshoot_a = (self.decks[a_idx].frame_pos - total_a).max(0.0);
                        let sr_b = self.decks[b_idx].sample_rate() as f64;

                        self.decks[a_idx].playing = false;
                        self.decks[a_idx].strip.reset_neutral(0.0);
                        self.decks[a_idx].rate = 1.0;

                        self.decks[b_idx].frame_pos = overshoot_a * (sr_b / sr_a.max(1.0));
                        self.decks[b_idx].rate = 1.0;
                        self.decks[b_idx].target_rate = 1.0;
                        self.decks[b_idx].recovery_rate_per_sec = 0.0;
                        self.decks[b_idx].strip.reset_neutral(1.0);
                        self.decks[b_idx].playing = true;

                        self.active_idx = b_idx;
                        self.standby_ready = false;
                        self.standby_loading = false;
                        self.preload_requested_for = -999;
                        self.transition_status.clear();

                        if let Some(meta) = self.decks[b_idx].meta.clone() {
                            let q_idx = meta.queue_index;
                            self.emit(EngineNotification::ActiveDeckChanged {
                                queue_index: q_idx,
                                meta,
                            });
                        }
                        if self.settings.wasapi_exclusive {
                            let new_sr = self.decks[b_idx].sample_rate();
                            if new_sr != self.dsp.sample_rate {
                                self.pending_reopen_rate = Some(new_sr);
                            }
                        }
                        self.refresh_dsp();
                    } else {
                        self.decks[a_idx].playing = false;
                        ended_queue_idx = self.decks[a_idx]
                            .meta
                            .as_ref()
                            .map(|m| m.queue_index)
                            .or(Some(0));
                    }
                }
            }

            let mut sum_l = 0.0;
            let mut sum_r = 0.0;
            let mut echo_in_l = 0.0;
            let mut echo_in_r = 0.0;
            let mut rev_in_l = 0.0;
            let mut rev_in_r = 0.0;

            for d_idx in 0..2 {
                let deck = &mut self.decks[d_idx];
                if !deck.playing {
                    continue;
                }
                let Some(track) = &deck.track else {
                    deck.playing = false;
                    continue;
                };

                let (raw_l, raw_r) = track.sample_cubic(deck.frame_pos);
                let step = (track.sample_rate as f64 * inv_out_sr) * deck.rate;
                deck.frame_pos += step;

                if bypass_dsp && d_idx == self.active_idx {
                    sum_l += raw_l;
                    sum_r += raw_r;
                } else {
                    let ((dl, dr), (el, er), (rl, rr)) = deck.strip.process(raw_l, raw_r);
                    sum_l += dl;
                    sum_r += dr;
                    echo_in_l += el;
                    echo_in_r += er;
                    rev_in_l += rl;
                    rev_in_r += rr;
                }
            }

            if !bypass_dsp {
                let (el, er) = self.dsp.echo.process(echo_in_l, echo_in_r);
                let (rl, rr) = self.dsp.reverb.process(rev_in_l, rev_in_r);
                sum_l += el + rl;
                sum_r += er + rr;
            }

            let (proc_l, proc_r) = self.dsp.process(sum_l, sum_r, bypass_dsp);
            let final_l = proc_l * vol;
            let final_r = proc_r * vol;

            block_peak_l = block_peak_l.max(final_l.abs());
            block_peak_r = block_peak_r.max(final_r.abs());

            *frame = (final_l, final_r);
        }

        // Smooth decay peak meters for UI
        self.peak_l = block_peak_l.max(self.peak_l * 0.82);
        self.peak_r = block_peak_r.max(self.peak_r * 0.82);

        if let Some(q_idx) = ended_queue_idx {
            self.emit(EngineNotification::TrackEnded { queue_index: q_idx });
        }
    }
}

pub struct NativeAudioEngine {
    state: Arc<Mutex<SharedState>>,
    output_status: Arc<Mutex<OutputStatus>>,
    stream: Mutex<Option<WasapiStreamHandle>>,
    load_gen: Arc<AtomicU64>,
    preload_gen: Arc<AtomicU64>,
}

impl NativeAudioEngine {
    pub fn new() -> Self {
        let state = Arc::new(Mutex::new(SharedState::new(48_000)));
        let output_status = Arc::new(Mutex::new(OutputStatus::default()));
        let engine = Self {
            state,
            output_status,
            stream: Mutex::new(None),
            load_gen: Arc::new(AtomicU64::new(0)),
            preload_gen: Arc::new(AtomicU64::new(0)),
        };
        let _ = engine.reopen_output(44_100);
        engine
    }

    pub fn set_notifier<F>(&self, cb: F)
    where
        F: Fn(EngineNotification) + Send + Sync + 'static,
    {
        self.state.lock().notify_cb = Some(Arc::new(cb));
    }

    pub fn reopen_output(&self, preferred_sr: u32) -> Result<OutputStatus, String> {
        // Drop existing stream cleanly before opening the new device/mode
        {
            let mut guard = self.stream.lock();
            if let Some(old) = guard.take() {
                old.stop();
            }
        }

        let (device_id, exclusive) = {
            let st = self.state.lock();
            (st.settings.device_id.clone(), st.settings.wasapi_exclusive)
        };

        let state_cb = Arc::clone(&self.state);
        let status_arc = Arc::clone(&self.output_status);
        match spawn_wasapi_stream(device_id, exclusive, preferred_sr, status_arc, move |sr, buf| {
            state_cb.lock().render_audio(sr, buf);
        }) {
            Ok(handle) => {
                *self.stream.lock() = Some(handle);
                self.state.lock().last_error = None;
                Ok(self.output_status.lock().clone())
            }
            Err(e) => {
                self.state.lock().last_error = Some(e.clone());
                Err(e)
            }
        }
    }

    pub fn load_track_immediate(&self, url: String, start_sec: f64, meta: TrackMeta) {
        let gen = self.load_gen.fetch_add(1, Ordering::SeqCst) + 1;
        // Invalidate any pending preload
        self.preload_gen.fetch_add(1, Ordering::SeqCst);

        {
            let mut st = self.state.lock();
            st.loading = true;
            st.last_error = None;
            st.transition = None;
            st.transition_status.clear();
            st.standby_ready = false;
            st.standby_loading = false;
            st.preload_requested_for = -999;
            st.mix_now_requested = false;
            st.dsp.echo.clear();
            st.dsp.reverb.clear();
            st.dsp.limiter.reset();
            let a = st.active_idx;
            let b = 1 - a;
            st.decks[a].playing = false;
            st.decks[b].playing = false;
            st.decks[b].track = None;
            st.decks[b].meta = None;
            st.decks[b].strip.reset_neutral(0.0);
        }

        let state = Arc::clone(&self.state);
        let load_gen = Arc::clone(&self.load_gen);
        let output_status = Arc::clone(&self.output_status);
        let hint = meta.file_path.clone();

        // Spawn decoding on a background thread so UI stays 100% responsive
        thread::spawn(move || {
            match fetch_and_decode(&url, &hint) {
                Ok(decoded) => {
                    if load_gen.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    let sr = decoded.sample_rate;
                    let mut st = state.lock();
                    let a = st.active_idx;
                    st.decks[a].track = Some(Arc::clone(&decoded));
                    st.decks[a].meta = Some(meta);
                    st.decks[a].frame_pos = (start_sec.max(0.0) * (sr as f64))
                        .min((decoded.total_frames.saturating_sub(1)) as f64);
                    st.decks[a].rate = 1.0;
                    st.decks[a].target_rate = 1.0;
                    st.decks[a].recovery_rate_per_sec = 0.0;
                    st.decks[a].strip.reset_neutral(1.0);
                    st.decks[a].playing = true;
                    st.loading = false;
                    st.refresh_dsp();

                    // If WASAPI Exclusive is active and source sample rate differs, flag reopen
                    if st.settings.wasapi_exclusive && output_status.lock().sample_rate != sr {
                        st.pending_reopen_rate = Some(sr);
                    }
                }
                Err(err) => {
                    if load_gen.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    let mut st = state.lock();
                    st.loading = false;
                    st.last_error = Some(err);
                }
            }
        });
    }

    pub fn preload_standby_track(&self, url: String, meta: TrackMeta) {
        let gen = self.preload_gen.fetch_add(1, Ordering::SeqCst) + 1;
        {
            let mut st = self.state.lock();
            st.standby_loading = true;
            st.standby_ready = false;
        }
        let state = Arc::clone(&self.state);
        let preload_gen = Arc::clone(&self.preload_gen);
        let hint = meta.file_path.clone();

        thread::spawn(move || {
            if let Ok(decoded) = fetch_and_decode(&url, &hint) {
                if preload_gen.load(Ordering::SeqCst) != gen {
                    return;
                }
                let mut st = state.lock();
                let b = 1 - st.active_idx;
                st.decks[b].track = Some(decoded);
                st.decks[b].meta = Some(meta);
                st.decks[b].frame_pos = 0.0;
                st.decks[b].playing = false;
                st.decks[b].rate = 1.0;
                st.decks[b].strip.reset_neutral(0.0);
                st.apply_replay_gain_to_deck(b);
                st.standby_loading = false;
                st.standby_ready = true;
            } else {
                if preload_gen.load(Ordering::SeqCst) != gen {
                    return;
                }
                let mut st = state.lock();
                st.standby_loading = false;
                st.standby_ready = false;
            }
        });
    }

    pub fn update_active_meta(&self, meta: TrackMeta) {
        let mut st = self.state.lock();
        let a = st.active_idx;
        st.decks[a].meta = Some(meta);
        st.apply_replay_gain_to_deck(a);
    }

    pub fn update_standby_meta(&self, meta: TrackMeta) {
        let mut st = self.state.lock();
        let b = 1 - st.active_idx;
        if let Some(existing) = &st.decks[b].meta {
            if existing.file_path == meta.file_path {
                st.decks[b].meta = Some(meta);
                st.apply_replay_gain_to_deck(b);
                return;
            }
        }
        // If Deck B was promoted to Active while analysis was in flight, update Active instead!
        let a = st.active_idx;
        if let Some(existing) = &st.decks[a].meta {
            if existing.file_path == meta.file_path {
                st.decks[a].meta = Some(meta);
                st.apply_replay_gain_to_deck(a);
            }
        }
    }

    pub fn toggle_play_pause(&self) -> bool {
        let mut st = self.state.lock();
        let a = st.active_idx;
        if st.decks[a].track.is_none() {
            return false;
        }
        let next = !st.decks[a].playing;
        st.decks[a].playing = next;
        if !next {
            let b = 1 - a;
            st.decks[b].playing = false;
        } else if st.transition.is_some() {
            let b = 1 - a;
            st.decks[b].playing = true;
        }
        next
    }

    pub fn set_playing(&self, play: bool) {
        let mut st = self.state.lock();
        let a = st.active_idx;
        if st.decks[a].track.is_none() {
            return;
        }
        st.decks[a].playing = play;
        if !play {
            let b = 1 - a;
            st.decks[b].playing = false;
        }
    }

    pub fn seek_active(&self, sec: f64) {
        let mut st = self.state.lock();
        st.transition = None;
        st.transition_status.clear();
        let a = st.active_idx;
        let b = 1 - a;
        st.decks[b].playing = false;
        st.decks[b].strip.reset_neutral(0.0);
        st.decks[a].strip.reset_neutral(1.0);
        if let Some(track) = &st.decks[a].track {
            let max_f = track.total_frames.saturating_sub(1) as f64;
            st.decks[a].frame_pos = (sec.max(0.0) * (track.sample_rate as f64)).min(max_f);
        }
    }

    pub fn stop_all(&self) {
        self.load_gen.fetch_add(1, Ordering::SeqCst);
        self.preload_gen.fetch_add(1, Ordering::SeqCst);
        let mut st = self.state.lock();
        st.transition = None;
        st.transition_status.clear();
        st.loading = false;
        st.standby_ready = false;
        st.standby_loading = false;
        for d in &mut st.decks {
            d.playing = false;
            d.frame_pos = 0.0;
            d.strip.reset_neutral(0.0);
        }
        let a = st.active_idx;
        st.decks[a].strip.xfade_gain = 1.0;
        st.dsp.echo.clear();
        st.dsp.reverb.clear();
    }

    pub fn trigger_mix_now(&self) {
        let mut st = self.state.lock();
        if st.transition.is_some() {
            return;
        }
        st.settings.mode = "automix".to_string();
        st.mix_now_requested = true;
    }

    pub fn update_settings(&self, new_settings: AudioSettings) -> Result<OutputStatus, String> {
        let (device_changed, exclusive_changed, active_sr) = {
            let mut st = self.state.lock();
            let dev_ch = st.settings.device_id != new_settings.device_id;
            let excl_ch = st.settings.wasapi_exclusive != new_settings.wasapi_exclusive;
            st.settings = new_settings;
            st.refresh_dsp();
            let sr = st.decks[st.active_idx].sample_rate();
            (dev_ch, excl_ch, sr)
        };

        if device_changed || exclusive_changed {
            self.reopen_output(active_sr)
        } else {
            Ok(self.output_status.lock().clone())
        }
    }

    pub fn get_settings(&self) -> AudioSettings {
        self.state.lock().settings.clone()
    }

    pub fn snapshot(&self) -> EngineStateSnapshot {
        // Handle deferred sample-rate switch for WASAPI Exclusive cleanly on caller thread
        let reopen_sr = self.state.lock().pending_reopen_rate.take();
        if let Some(sr) = reopen_sr {
            let _ = self.reopen_output(sr);
        }

        let st = self.state.lock();
        let out = self.output_status.lock().clone();
        let active = &st.decks[st.active_idx];
        let src_sr = active.sample_rate();
        let src_bits = active.bit_depth();

        let bit_perfect_active = out.exclusive_active
            && (st.settings.dsp_bypass || st.settings.mode == "direct")
            && st.transition.is_none()
            && active.track.is_some()
            && out.sample_rate == src_sr
            && (active.rate - 1.0).abs() < 1e-6;

        EngineStateSnapshot {
            playing: active.playing,
            loading: st.loading,
            position_sec: active.position_sec(),
            duration_sec: active.duration_sec(),
            source_sample_rate: src_sr,
            source_bit_depth: src_bits,
            active_deck: st.active_idx,
            queue_index: active.meta.as_ref().map(|m| m.queue_index).unwrap_or(-1),
            standby_ready: st.standby_ready,
            is_transitioning: st.transition.is_some(),
            transition_status: st.transition_status.clone(),
            peak_l_db: linear_to_db(st.peak_l),
            peak_r_db: linear_to_db(st.peak_r),
            limiter_gr_db: st.dsp.limiter.last_gr_db,
            bit_perfect_active,
            output: out,
            last_error: st.last_error.clone(),
        }
    }
}
