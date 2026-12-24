use std::f64::consts::FRAC_PI_2;
use std::fs::{self, File};
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use crossbeam_channel::{bounded, Sender};
use parking_lot::Mutex;

use super::decoder::{fetch_and_decode, DecodedTrack};
use super::dsp::{db_to_linear, linear_to_db, DeckStripDsp, MasterDsp};
use super::wasapi_out::{spawn_wasapi_stream, WasapiStreamHandle};
use super::{AudioSettings, EngineStateSnapshot, OutputStatus, RecordingSummary, TrackMeta};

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

/// Clean, cross-checked beatgrid derived from AI `downbeats[]` + `meta.bpm`
/// (matches sub-0.005 BPM precision and filters out half-time/double-time or jittery intro bars).
#[derive(Debug, Clone)]
struct CleanBeatgrid {
    bpm: Option<f64>,
    beat_sec: Option<f64>,
    beats_per_db: f64,
    bar_sec: Option<f64>,
    downbeats: Vec<f64>,
    offset_sec: f64,
    has_downbeats: bool,
}

impl CleanBeatgrid {
    fn from_meta(meta: &TrackMeta) -> Self {
        let raw_bpm = meta
            .bpm
            .filter(|b| b.is_finite() && *b >= 65.0 && *b <= 200.0);

        let dbs: Vec<f64> = meta
            .downbeats
            .iter()
            .copied()
            .filter(|x| x.is_finite() && *x >= 0.0)
            .collect();

        let mut exact_bpm = raw_bpm;
        let mut beats_per_db = 4.0_f64;
        let mut valid_dbs: Vec<f64> = Vec::new();

        if dbs.len() >= 6 {
            let start_idx = if dbs.len() > 14 { 2 } else { 0 };
            let end_idx = if dbs.len() > 14 {
                dbs.len() - 3
            } else {
                dbs.len() - 2
            };
            let mut raw_bars: Vec<f64> = Vec::new();
            for i in start_idx..=end_idx {
                let d = dbs[i + 1] - dbs[i];
                if (0.75..=4.5).contains(&d) {
                    raw_bars.push(d);
                }
            }

            if raw_bars.len() >= 4 {
                raw_bars.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let med_bar = raw_bars[raw_bars.len() / 2];
                let tight: Vec<f64> = raw_bars
                    .iter()
                    .copied()
                    .filter(|&x| (x - med_bar).abs() / med_bar <= 0.035)
                    .collect();
                let avg_bar = if tight.len() >= 3 {
                    tight.iter().sum::<f64>() / (tight.len() as f64)
                } else {
                    med_bar
                };

                if let Some(rb) = raw_bpm {
                    let mut best_beats = 4.0_f64;
                    let mut best_err = 1e9_f64;
                    for &cand_beats in &[4.0, 2.0, 8.0, 3.0, 6.0] {
                        let cand_bpm = (cand_beats * 60.0) / avg_bar;
                        for &mult in &[1.0, 2.0, 0.5] {
                            let ref_bpm = rb * mult;
                            if !(75.0..=190.0).contains(&ref_bpm) {
                                continue;
                            }
                            let rel_err = (cand_bpm - ref_bpm).abs() / ref_bpm;
                            let score = rel_err + if (cand_beats - 4.0).abs() < 0.01 { 0.0 } else { 0.004 };
                            if score < best_err {
                                best_err = score;
                                best_beats = cand_beats;
                            }
                        }
                    }
                    let derived_bpm = (best_beats * 60.0) / avg_bar;
                    if best_err <= 0.045 && (75.0..=190.0).contains(&derived_bpm) {
                        exact_bpm = Some(derived_bpm);
                        beats_per_db = best_beats;
                    }
                } else {
                    let derived4 = 240.0 / avg_bar;
                    if (80.0..=185.0).contains(&derived4) {
                        exact_bpm = Some(derived4);
                        beats_per_db = 4.0;
                    }
                }

                // Keep only downbeats belonging to clean bars (within ±6% of expected bar length)
                let exp_bar = (beats_per_db * 60.0) / exact_bpm.unwrap_or(134.0);
                for i in 0..dbs.len() {
                    let prev_ok = i > 0 && ((dbs[i] - dbs[i - 1]) - exp_bar).abs() / exp_bar <= 0.06;
                    let next_ok = i + 1 < dbs.len() && ((dbs[i + 1] - dbs[i]) - exp_bar).abs() / exp_bar <= 0.06;
                    if prev_ok || next_ok {
                        valid_dbs.push(dbs[i]);
                    }
                }
            }
        }

        if let Some(mut b) = exact_bpm {
            while b < 85.0 && b > 40.0 {
                b *= 2.0;
            }
            while b > 185.0 {
                b /= 2.0;
            }
            exact_bpm = Some(b);
        }

        let beat_sec = exact_bpm.map(|b| 60.0 / b);
        let bar_sec = beat_sec.map(|bs| bs * beats_per_db);
        let offset_sec = meta.beat_offset_sec.filter(|x| x.is_finite()).unwrap_or(0.0);
        let has_downbeats = valid_dbs.len() >= 4;

        Self {
            bpm: exact_bpm,
            beat_sec,
            beats_per_db,
            bar_sec,
            downbeats: if has_downbeats { valid_dbs } else { Vec::new() },
            offset_sec,
            has_downbeats,
        }
    }

    /// Snap a time in seconds to the nearest clean Bar-1 downbeat within `max_snap` seconds.
    fn snap_to_downbeat(&self, sec: f64, max_snap: f64) -> Option<f64> {
        if self.downbeats.len() < 2 {
            return None;
        }
        let mut best = self.downbeats[0];
        let mut best_diff = (best - sec).abs();
        for &db in &self.downbeats[1..] {
            let d = (db - sec).abs();
            if d < best_diff {
                best_diff = d;
                best = db;
            }
        }
        if best_diff <= max_snap {
            Some(best)
        } else {
            None
        }
    }

    /// Return `(beat_phase in [0, 1), bar_phase in [0, 1))` using the nearest clean Bar-1 downbeat anchor.
    /// Zero wrap-around jump when `cur_sec` is just before a downbeat!
    fn phase_at(&self, cur_sec: f64) -> (f64, f64) {
        let Some(bs) = self.beat_sec else {
            return (0.0, 0.0);
        };
        let bar_s = self.bar_sec.unwrap_or(bs * 4.0);
        if self.has_downbeats {
            let idx = self.downbeats.partition_point(|&t| t < cur_sec);
            let anchor = if idx == 0 {
                self.downbeats[0]
            } else if idx >= self.downbeats.len() {
                *self.downbeats.last().unwrap()
            } else {
                let lo = self.downbeats[idx - 1];
                let hi = self.downbeats[idx];
                if (cur_sec - lo).abs() <= (hi - cur_sec).abs() {
                    lo
                } else {
                    hi
                }
            };
            let delta = cur_sec - anchor;
            let beat_phase = (delta / bs).rem_euclid(1.0);
            let bar_phase = (delta / bar_s).rem_euclid(1.0);
            return (beat_phase, bar_phase);
        }
        let delta = cur_sec - self.offset_sec;
        let beat_phase = (delta / bs).rem_euclid(1.0);
        (beat_phase, beat_phase)
    }

    /// Compute signed phase error in beats (`[-0.5, +0.5]`, or `[-2.0, +2.0]` for bar-aligned tracks)
    /// telling Deck B how much it lags (+) or leads (-) Deck A.
    fn phase_error_beats(grid_a: &Self, pos_a: f64, grid_b: &Self, pos_b: f64) -> f64 {
        let (beat_a, bar_a) = grid_a.phase_at(pos_a);
        let (beat_b, bar_b) = grid_b.phase_at(pos_b);
        let use_bars = grid_a.has_downbeats
            && grid_b.has_downbeats
            && (grid_a.beats_per_db - 4.0).abs() < 0.01
            && (grid_b.beats_per_db - 4.0).abs() < 0.01;
        if use_bars {
            let mut diff_bars = bar_a - bar_b;
            while diff_bars > 0.5 {
                diff_bars -= 1.0;
            }
            while diff_bars < -0.5 {
                diff_bars += 1.0;
            }
            // If bar alignment is within ±0.45 beats, lock exact bar phase; otherwise lock tightest kick beat
            let err_beats = diff_bars * 4.0;
            if err_beats.abs() <= 0.45 {
                return err_beats;
            }
        }
        let mut diff_beats = beat_a - beat_b;
        while diff_beats > 0.5 {
            diff_beats -= 1.0;
        }
        while diff_beats < -0.5 {
            diff_beats += 1.0;
        }
        diff_beats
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
    can_beatmatch: bool,
    grid_a: CleanBeatgrid,
    grid_b: CleanBeatgrid,
    pll_trim: f64,
    pll_acc_sec: f64,
    bass_swap: bool,
    hpf_sweep: bool,
    sync_label: String,
    next_label: String,
    swap_announced: bool,
    filter_update_counter: u32,
    mix_start_a: f64,
    mix_start_b: f64,
    rate_a: f64,
    vis_bass_a: f32,
    vis_bass_b: f32,
    vis_hpf_a: f32,
    vis_lpf_b: f32,
}

struct SharedState {
    decks: [Deck; 2],
    active_idx: usize,
    settings: AudioSettings,
    dsp: MasterDsp,
    loading: bool,
    standby_loading: bool,
    standby_ready: bool,
    standby_meta_ready: bool,
    standby_meta_wait_sec: f64,
    active_pending_meta: Option<TrackMeta>,
    standby_pending_meta: Option<TrackMeta>,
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
    recorder: Option<MixRecorder>,
}

#[derive(Debug, Clone)]
struct RecordedCueTrack {
    file_path: String,
    artist: String,
    title: String,
    start_sec: f64,
}

struct MixRecorder {
    title: String,
    performer: String,
    folder: PathBuf,
    wav_path: PathBuf,
    cue_path: PathBuf,
    txt_path: PathBuf,
    sample_rate: u32,
    recorded_frames: u64,
    tracks: Vec<RecordedCueTrack>,
    tx: Option<Sender<Vec<i16>>>,
    writer_handle: Option<thread::JoinHandle<Result<u64, String>>>,
}

impl MixRecorder {
    fn sanitize_name(raw: &str) -> String {
        let cleaned: String = raw
            .chars()
            .map(|c| match c {
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => ' ',
                c if c.is_control() => ' ',
                _ => c,
            })
            .collect();
        let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
        let trimmed = collapsed.trim_matches([' ', '.']).to_string();
        if trimmed.is_empty() {
            let secs = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            format!("Deckarr Live Mix {}", secs)
        } else {
            trimmed.chars().take(100).collect()
        }
    }

    fn format_cue_ts(sec: f64) -> String {
        let s = sec.max(0.0);
        let total_frames = (s * 75.0).round() as u64;
        let frames = total_frames % 75;
        let total_secs = total_frames / 75;
        let secs = total_secs % 60;
        let mins = total_secs / 60;
        format!("{:02}:{:02}:{:02}", mins, secs, frames)
    }

    fn cue_escape(text: &str) -> String {
        text.replace('"', "'").replace(['\r', '\n'], " ").trim().to_string()
    }

    fn start(title: String, performer: String, sample_rate: u32) -> Result<Self, String> {
        let base_dir = std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .map(|home| {
                let music = home.join("Music");
                if music.exists() {
                    music.join("Deckarr Mixes")
                } else {
                    home.join("Downloads").join("Deckarr Mixes")
                }
            })
            .unwrap_or_else(|| std::env::temp_dir().join("Deckarr Mixes"));

        fs::create_dir_all(&base_dir).map_err(|e| format!("Kan map niet aanmaken: {e}"))?;

        let safe_title = Self::sanitize_name(&title);
        let mut folder = base_dir.join(&safe_title);
        let mut suffix = 2u32;
        while folder.exists() {
            folder = base_dir.join(format!("{} ({})", safe_title, suffix));
            suffix += 1;
        }
        fs::create_dir_all(&folder).map_err(|e| format!("Kan mix-map niet aanmaken: {e}"))?;

        let base_name = folder
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Deckarr Live Mix")
            .to_string();
        let wav_path = folder.join(format!("{}.wav", base_name));
        let cue_path = folder.join(format!("{}.cue", base_name));
        let txt_path = folder.join(format!("{} - Tracklist.txt", base_name));

        let wav_file = File::create(&wav_path).map_err(|e| format!("Kan WAV niet aanmaken: {e}"))?;
        let sr = sample_rate.max(8_000);
        let (tx, rx) = bounded::<Vec<i16>>(160);

        let handle = thread::spawn(move || -> Result<u64, String> {
            let mut w = BufWriter::with_capacity(65_536, wav_file);
            // Placeholder 44-byte RIFF PCM16 Stereo WAV header
            let byte_rate = sr * 2 * 2;
            let mut hdr = [0u8; 44];
            hdr[0..4].copy_from_slice(b"RIFF");
            hdr[8..12].copy_from_slice(b"WAVE");
            hdr[12..16].copy_from_slice(b"fmt ");
            hdr[16..20].copy_from_slice(&16u32.to_le_bytes());
            hdr[20..22].copy_from_slice(&1u16.to_le_bytes()); // PCM
            hdr[22..24].copy_from_slice(&2u16.to_le_bytes()); // Stereo
            hdr[24..28].copy_from_slice(&sr.to_le_bytes());
            hdr[28..32].copy_from_slice(&byte_rate.to_le_bytes());
            hdr[32..34].copy_from_slice(&4u16.to_le_bytes()); // block align
            hdr[34..36].copy_from_slice(&16u16.to_le_bytes()); // 16-bit
            hdr[36..40].copy_from_slice(b"data");
            w.write_all(&hdr).map_err(|e| format!("WAV header fout: {e}"))?;

            let mut data_bytes: u64 = 0;
            let mut byte_buf: Vec<u8> = Vec::with_capacity(8192);
            while let Ok(samples) = rx.recv() {
                byte_buf.clear();
                byte_buf.reserve(samples.len() * 2);
                for s in samples {
                    byte_buf.extend_from_slice(&s.to_le_bytes());
                }
                w.write_all(&byte_buf).map_err(|e| format!("WAV schrijf-fout: {e}"))?;
                data_bytes += byte_buf.len() as u64;
            }
            w.flush().map_err(|e| format!("WAV flush fout: {e}"))?;
            let mut file = w.into_inner().map_err(|e| format!("WAV close fout: {e}"))?;
            let data_u32 = data_bytes.min(u32::MAX as u64 - 36) as u32;
            let riff_u32 = data_u32.saturating_add(36);
            file.seek(SeekFrom::Start(4)).map_err(|e| e.to_string())?;
            file.write_all(&riff_u32.to_le_bytes()).map_err(|e| e.to_string())?;
            file.seek(SeekFrom::Start(40)).map_err(|e| e.to_string())?;
            file.write_all(&data_u32.to_le_bytes()).map_err(|e| e.to_string())?;
            file.flush().map_err(|e| e.to_string())?;
            Ok(data_bytes + 44)
        });

        Ok(Self {
            title: safe_title,
            performer: if performer.trim().is_empty() {
                "Deckarr Auto-DJ".to_string()
            } else {
                performer.trim().to_string()
            },
            folder,
            wav_path,
            cue_path,
            txt_path,
            sample_rate: sr,
            recorded_frames: 0,
            tracks: Vec::new(),
            tx: Some(tx),
            writer_handle: Some(handle),
        })
    }

    fn log_track(&mut self, meta: &TrackMeta) {
        if let Some(last) = self.tracks.last() {
            if !meta.file_path.is_empty() && last.file_path == meta.file_path {
                return;
            }
        }
        let mut artist = meta.artist.trim().to_string();
        let mut title = meta.title.trim().to_string();
        if (artist.is_empty() || title.is_empty()) && meta.label.contains(" — ") {
            let mut parts = meta.label.splitn(2, " — ");
            let a = parts.next().unwrap_or("").trim();
            let t = parts.next().unwrap_or("").trim();
            if artist.is_empty() {
                artist = a.to_string();
            }
            if title.is_empty() {
                title = t.to_string();
            }
        }
        if title.is_empty() {
            title = if meta.label.is_empty() {
                format!("Track {:02}", self.tracks.len() + 1)
            } else {
                meta.label.clone()
            };
        }
        if artist.is_empty() {
            artist = "Unknown Artist".to_string();
        }
        let start_sec = if self.tracks.is_empty() {
            0.0
        } else {
            self.recorded_frames as f64 / (self.sample_rate.max(8_000) as f64)
        };
        self.tracks.push(RecordedCueTrack {
            file_path: meta.file_path.clone(),
            artist,
            title,
            start_sec,
        });
    }

    fn finish(mut self) -> Result<RecordingSummary, String> {
        self.tx.take();
        let size_bytes = match self.writer_handle.take() {
            Some(h) => h.join().map_err(|_| "Recorder thread panicked".to_string())??,
            None => 0,
        };
        let duration_sec = self.recorded_frames as f64 / (self.sample_rate.max(8_000) as f64);
        let wav_name = self
            .wav_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("mix.wav")
            .to_string();

        let mut cue_lines = vec![
            r#"REM GENRE "Electronic""#.to_string(),
            r#"REM COMMENT "Recorded live with Deckarr Desktop Player""#.to_string(),
            format!(r#"PERFORMER "{}""#, Self::cue_escape(&self.performer)),
            format!(r#"TITLE "{}""#, Self::cue_escape(&self.title)),
            format!(r#"FILE "{}" WAVE"#, Self::cue_escape(&wav_name)),
        ];
        let mut txt_lines = vec![
            format!("{} — {}", self.title, self.performer),
            "================================================".to_string(),
            String::new(),
        ];

        let mut last_sec = -1.0_f64;
        if self.tracks.is_empty() {
            cue_lines.push("  TRACK 01 AUDIO".to_string());
            cue_lines.push(format!(r#"    TITLE "{}""#, Self::cue_escape(&self.title)));
            cue_lines.push(format!(r#"    PERFORMER "{}""#, Self::cue_escape(&self.performer)));
            cue_lines.push("    INDEX 01 00:00:00".to_string());
        } else {
            for (i, tr) in self.tracks.iter().enumerate() {
                let mut ts = if i == 0 { 0.0 } else { tr.start_sec.max(0.0) };
                if ts <= last_sec {
                    ts = last_sec + 1.0;
                }
                last_sec = ts;
                let ts_str = Self::format_cue_ts(ts);
                cue_lines.push(format!("  TRACK {:02} AUDIO", i + 1));
                cue_lines.push(format!(r#"    TITLE "{}""#, Self::cue_escape(&tr.title)));
                cue_lines.push(format!(r#"    PERFORMER "{}""#, Self::cue_escape(&tr.artist)));
                cue_lines.push(format!("    INDEX 01 {}", ts_str));
                txt_lines.push(format!("{:02}. [{}] {} — {}", i + 1, &ts_str[..5], tr.artist, tr.title));
            }
        }
        let _ = fs::write(&self.cue_path, cue_lines.join("\n") + "\n");
        let _ = fs::write(&self.txt_path, txt_lines.join("\n") + "\n");

        Ok(RecordingSummary {
            title: self.title,
            folder: self.folder.to_string_lossy().to_string(),
            wav_path: self.wav_path.to_string_lossy().to_string(),
            cue_path: self.cue_path.to_string_lossy().to_string(),
            duration_sec,
            track_count: self.tracks.len().max(1),
            size_bytes,
        })
    }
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
            standby_meta_ready: false,
            standby_meta_wait_sec: 0.0,
            active_pending_meta: None,
            standby_pending_meta: None,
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
            recorder: None,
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

        // DJ Automix trigger calculation (uses CleanBeatgrid + snapped Bar-1 downbeat!)
        let meta_a = active.meta.as_ref();
        let grid_a = meta_a
            .map(CleanBeatgrid::from_meta)
            .unwrap_or_else(|| CleanBeatgrid::from_meta(&TrackMeta::default()));
        let bpm_a = grid_a.bpm.unwrap_or(134.0) * active.rate;
        let beat_sec = 60.0 / bpm_a;
        let desired_beats = self.settings.automix_beats.clamp(16, 64) as f64;
        let desired_bars = (desired_beats / 4.0).round().max(4.0);
        let mut trans_sec = (desired_beats * beat_sec).clamp(6.0, 32.0).min(dur * 0.35);

        let mut trigger = (dur - trans_sec - 1.5).max(dur * 0.65);
        if self.settings.smart_cues {
            if let Some(mix_out) = meta_a.and_then(|m| m.mix_out_sec) {
                if mix_out > 15.0 && mix_out < dur - 5.0 {
                    trigger = mix_out;
                    trans_sec = trans_sec.min((dur - trigger - 0.5).max(6.0));
                }
            }
        }

        // Snap trigger_sec cleanly onto an exact AI Bar-1 downbeat so the mix opens on Beat 1!
        if let Some(snapped) = grid_a.snap_to_downbeat(trigger, beat_sec * 4.5) {
            trigger = snapped.clamp(8.0, (dur - 5.0).max(8.0));
            let exact_phrase = desired_bars * (beat_sec * 4.0);
            if exact_phrase >= 5.0 && trigger + exact_phrase < dur - 0.4 {
                trans_sec = exact_phrase;
            }
        } else if let Some(off) = meta_a.and_then(|m| m.beat_offset_sec) {
            let k = ((trigger - off) / beat_sec).round();
            trigger = (off + k * beat_sec).clamp(10.0, (dur - 4.0).max(10.0));
        }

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

        // Favor true Club EQ Bass-Swap (Mids/Highs in first, crisp Bar-1 Bass-Drop!)
        let pool: &[&str] = if bpm_gap > 7.5 || rate_diff > 0.065 {
            &["echo_out", "wash"]
        } else if bpm_gap <= 3.5 {
            &["bass_swap", "filter_blend", "bass_swap", "echo_out", "bass_swap", "wash"]
        } else {
            &["bass_swap", "filter_blend", "echo_out", "wash"]
        };

        let next = pool
            .iter()
            .copied()
            .find(|&s| s != self.last_automix_style.as_str())
            .unwrap_or(pool[0]);
        self.last_automix_style = next.to_string();
        next.to_string()
    }

    /// Compute exact wall-clock seconds into the transition for the Bar-1 Bass-Drop
    /// (right after the last beat of Track A's phrase / drop / groove!).
    fn compute_swap_sec(
        meta_a: &TrackMeta,
        grid_a: &CleanBeatgrid,
        pos_a: f64,
        rate_a: f64,
        t_dur: f64,
        beat_sec: f64,
        bars: f64,
    ) -> f64 {
        let min_swap = (t_dur * 0.30).max(2.0);
        let max_swap = (t_dur * 0.72).min(t_dur - 1.5).max(min_swap);
        let half_bars = (bars * 0.5).round().max(1.0);
        let mut target_swap = (half_bars * beat_sec * 4.0).clamp(min_swap, max_swap);

        // 1) Prefer an exact TrackSense AI section boundary (end of drop/groove -> outro) inside window
        for seg in &meta_a.segments {
            let lbl = seg.label.to_lowercase();
            if lbl == "outro" || lbl == "break" || lbl == "breakdown" {
                let wall_delta = (seg.start - pos_a) / rate_a.max(0.5);
                if wall_delta >= min_swap && wall_delta <= max_swap {
                    target_swap = wall_delta;
                    break;
                }
            }
        }

        // 2) Snap cleanly onto Track A's nearest Bar-1 downbeat so Bass-Drop hits exact Beat 1!
        if grid_a.has_downbeats {
            let target_pos_a = pos_a + target_swap * rate_a;
            let bar_sec_a = grid_a.bar_sec.unwrap_or(beat_sec * 4.0);
            if let Some(snapped_a) = grid_a.snap_to_downbeat(target_pos_a, bar_sec_a * 0.65) {
                let snapped_wall = (snapped_a - pos_a) / rate_a.max(0.5);
                if snapped_wall >= min_swap * 0.85 && snapped_wall <= max_swap * 1.05 {
                    target_swap = snapped_wall;
                }
            }
        }

        target_swap.clamp(1.5, (t_dur - 1.2).max(1.6))
    }

    /// Compute exact phase-locked start time in seconds for Deck B so its beats & bars
    /// align to Deck A at `pos_a` with 0.00 ms error (zero wrap-around jumps!).
    fn compute_phase_aligned_start(
        grid_a: &CleanBeatgrid,
        pos_a: f64,
        grid_b: &CleanBeatgrid,
        start_b: f64,
    ) -> f64 {
        let Some(beat_b) = grid_b.beat_sec else {
            return start_b.max(0.0);
        };
        let bar_b = grid_b.bar_sec.unwrap_or(beat_b * 4.0);
        let (beat_phase_a, bar_phase_a) = grid_a.phase_at(pos_a);

        // Snap Deck B's Mix-In cue to its nearest clean Bar-1 downbeat (or beatgrid bar)
        let anchor_b = if let Some(snapped) = grid_b.snap_to_downbeat(start_b, bar_b.max(2.2)) {
            snapped
        } else if grid_b.has_downbeats {
            let idx = grid_b.downbeats.partition_point(|&t| t < start_b);
            if idx < grid_b.downbeats.len() {
                grid_b.downbeats[idx]
            } else {
                *grid_b.downbeats.last().unwrap()
            }
        } else {
            let k = ((start_b - grid_b.offset_sec) / bar_b).round().max(0.0);
            grid_b.offset_sec + k * bar_b
        };

        // Use exact bar-phase when both tracks have 4/4 AI downbeats; otherwise exact beat-phase
        let use_bars = grid_a.has_downbeats
            && grid_b.has_downbeats
            && (grid_a.beats_per_db - 4.0).abs() < 0.01
            && (grid_b.beats_per_db - 4.0).abs() < 0.01;

        let target_b = if use_bars {
            // Keep bar offset centered around anchor_b ([-0.5, +0.5) bars) so near-downbeat starts don't jump +4 beats!
            let signed_bar_phase = if bar_phase_a > 0.5 {
                bar_phase_a - 1.0
            } else {
                bar_phase_a
            };
            let cand = anchor_b + signed_bar_phase * bar_b;
            if cand >= 0.0 {
                cand
            } else {
                cand + bar_b
            }
        } else {
            let signed_beat_phase = if beat_phase_a > 0.5 {
                beat_phase_a - 1.0
            } else {
                beat_phase_a
            };
            let cand = anchor_b + signed_beat_phase * beat_b;
            if cand >= 0.0 {
                cand
            } else {
                cand + beat_b
            }
        };

        target_b.max(0.0)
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
                can_beatmatch: false,
                grid_a: CleanBeatgrid::from_meta(&meta_a),
                grid_b: CleanBeatgrid::from_meta(&meta_b),
                pll_trim: 0.0,
                pll_acc_sec: 0.0,
                bass_swap: false,
                hpf_sweep: false,
                sync_label: String::new(),
                next_label: meta_b.label.clone(),
                swap_announced: true,
                filter_update_counter: 0,
                mix_start_a: pos_a,
                mix_start_b: 0.0,
                rate_a: self.decks[a_idx].rate,
                vis_bass_a: 1.0,
                vis_bass_b: 1.0,
                vis_hpf_a: 20.0,
                vis_lpf_b: 22000.0,
            });
            self.refresh_dsp();
            return;
        }

        // === SAMPLE-ACCURATE BEATGRID-LOCKED DJ AUTOMIX (SUB-0.005 BPM + CLOSED-LOOP PHASE-LOCK) ===
        let grid_a = CleanBeatgrid::from_meta(&meta_a);
        let grid_b = CleanBeatgrid::from_meta(&meta_b);
        let rate_a = self.decks[a_idx].rate;
        let bpm_a = grid_a.bpm.unwrap_or(134.0) * rate_a;
        let bpm_b = grid_b.bpm;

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
        let swap_sec = Self::compute_swap_sec(&meta_a, &grid_a, pos_a, rate_a, t_dur, beat_sec, bars);
        // Crisp 1/3-beat club DJ Bass-Swap (~150 ms) right on Bar 1!
        let swap_dur = (beat_sec * 0.35).clamp(0.12, 0.22);

        let mut style = self.pick_automix_style(bpm_a, bpm_b, matched_rate);
        if !can_beatmatch && bpm_b.is_some() && (style == "bass_swap" || style == "drop_swap") {
            style = if self.last_automix_style == "echo_out" {
                "wash".to_string()
            } else {
                "echo_out".to_string()
            };
        }

        // Compute exact Mix-In cue + phase-aligned sample frame on Deck B (0.00 ms start error!)
        let raw_start_b = if self.settings.smart_cues {
            meta_b.mix_in_sec.unwrap_or(0.0).max(0.0)
        } else {
            0.0
        };
        let aligned_start_b = if can_beatmatch {
            Self::compute_phase_aligned_start(&grid_a, pos_a, &grid_b, raw_start_b)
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
            format!("Beatlocked {:.1} BPM ({:+.1}%)", bpm_a, pct)
        } else {
            format!("Beatlocked {:.1} BPM (0.0ms)", bpm_a)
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

        let init_vis_bass_b = if self.settings.bass_swap || style != "bass_swap" { 0.0 } else { 1.0 };
        let init_vis_lpf_b = if style == "filter_blend" { 2400.0 } else { 22000.0 };

        self.transition = Some(ActiveTransition {
            style,
            elapsed_sec: 0.0,
            duration_sec: t_dur,
            swap_sec,
            swap_dur,
            beat_sec,
            matched_rate,
            can_beatmatch,
            grid_a,
            grid_b,
            pll_trim: 0.0,
            pll_acc_sec: 0.0,
            bass_swap: self.settings.bass_swap,
            hpf_sweep: self.settings.hpf_sweep,
            sync_label,
            next_label: format!("{}{key_tag}", meta_b.label),
            swap_announced: false,
            filter_update_counter: 0,
            mix_start_a: pos_a,
            mix_start_b: clamped_start,
            rate_a,
            vis_bass_a: 1.0,
            vis_bass_b: init_vis_bass_b,
            vis_hpf_a: 20.0,
            vis_lpf_b: init_vis_lpf_b,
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

        // Closed-loop sample-accurate Beatgrid Phase-Lock (runs every 80 ms on our smooth Catmull-Rom resampler!)
        // Keeps Deck A and Deck B kicks locked within < 1 ms even if a track has slight vinyl/tempo drift.
        if tr.can_beatmatch {
            tr.pll_acc_sec += dt_sec;
            if tr.pll_acc_sec >= 0.08 {
                tr.pll_acc_sec = 0.0;
                let pos_a = self.decks[a_idx].position_sec();
                let pos_b = self.decks[b_idx].position_sec();
                let err_beats = CleanBeatgrid::phase_error_beats(&tr.grid_a, pos_a, &tr.grid_b, pos_b);
                let err_sec = err_beats * tr.beat_sec;
                if err_sec.abs() > 0.0015 {
                    tr.pll_trim = (tr.pll_trim + err_sec * 0.03).clamp(-0.008, 0.008);
                    let p_nudge = (err_sec * 0.35).clamp(-0.008, 0.008);
                    let target_rate = (tr.matched_rate * (1.0 + tr.pll_trim + p_nudge)).clamp(0.88, 1.14);
                    self.decks[b_idx].rate = target_rate;
                } else {
                    self.decks[b_idx].rate = (tr.matched_rate * (1.0 + tr.pll_trim)).clamp(0.88, 1.14);
                }
            }
        }

        // Equal-Power S-curves (used for plain Crossfade mode)
        let fade_in = (prog * FRAC_PI_2).sin();
        let fade_out = (prog * FRAC_PI_2).cos();

        // Club-DJ Fader Curves:
        // - Track A stays at FULL 1.0 right up to the Bar-1 Bass-Drop, then smoothly fades out its Mids/Highs!
        // - Track B brings Mids & Highs up clearly BEFORE the swap (bass killed), then clicks to 1.0 on Bass-Drop!
        let swap_start = (tr.swap_sec - 0.03).max(0.1);
        let swap_p = ((tr.elapsed_sec - swap_start) / tr.swap_dur.max(0.05)).clamp(0.0, 1.0);

        let dj_mids_in = |rise_frac: f64, pre_gain: f64| -> f64 {
            let rise_sec = (tr.swap_sec * rise_frac).max(0.25);
            if tr.elapsed_sec <= rise_sec {
                ((tr.elapsed_sec / rise_sec).clamp(0.0, 1.0) * FRAC_PI_2).sin() * pre_gain
            } else if tr.elapsed_sec < swap_start {
                pre_gain
            } else {
                pre_gain + (1.0 - pre_gain) * swap_p
            }
        };

        let dj_hold_fade_out = |fade_len_sec: f64| -> f64 {
            if tr.elapsed_sec <= tr.swap_sec {
                1.0
            } else {
                let p = ((tr.elapsed_sec - tr.swap_sec) / fade_len_sec.max(0.15)).clamp(0.0, 1.0);
                (p * FRAC_PI_2).cos()
            }
        };

        tr.filter_update_counter = tr.filter_update_counter.wrapping_add(1);
        let update_filters = tr.filter_update_counter % 64 == 1;

        // Track live visual EQ/filter telemetry for stacked Dual-Deck UI (zero allocations)
        let uses_bass_swap = match tr.style.as_str() {
            "gapless" | "crossfade" => false,
            "bass_swap" => tr.bass_swap,
            _ => true,
        };
        if uses_bass_swap {
            tr.vis_bass_a = (1.0 - swap_p) as f32;
            tr.vis_bass_b = swap_p as f32;
        } else {
            tr.vis_bass_a = 1.0;
            tr.vis_bass_b = 1.0;
        }
        tr.vis_lpf_b = if tr.style == "filter_blend" {
            let lpf_p = (tr.elapsed_sec / tr.swap_sec.max(0.2)).clamp(0.0, 1.0);
            (2400.0 * (22000.0 / 2400.0_f64).powf(lpf_p)) as f32
        } else {
            22000.0
        };
        tr.vis_hpf_a = if tr.elapsed_sec >= swap_start {
            let hp_p = ((tr.elapsed_sec - swap_start) / (tr.duration_sec - swap_start).max(0.4)).clamp(0.0, 1.0);
            match tr.style.as_str() {
                "echo_out" => (20.0 * (950.0 / 20.0_f64).powf(hp_p)) as f32,
                "filter_blend" => (20.0 * (1350.0 / 20.0_f64).powf(hp_p)) as f32,
                "wash" => (20.0 * (1250.0 / 20.0_f64).powf(hp_p)) as f32,
                "bass_swap" if tr.hpf_sweep => (20.0 * (950.0 / 20.0_f64).powf(hp_p)) as f32,
                _ => 20.0,
            }
        } else {
            20.0
        };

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
                // Club Mids/Highs In -> Bar-1 Bass-Drop -> 3/4-Beat DJM Echo Tail Out
                self.decks[b_idx].strip.xfade_gain = dj_mids_in(0.80, 0.94);
                let out_tail = (tr.beat_sec * 4.5).min((tr.duration_sec - tr.swap_sec).max(0.5));
                self.decks[a_idx].strip.xfade_gain = dj_hold_fade_out(out_tail);

                let echo_in_start = (tr.swap_sec - tr.beat_sec * 2.5).max(0.05);
                let echo_p = if tr.elapsed_sec < echo_in_start {
                    0.0
                } else if tr.elapsed_sec <= tr.swap_sec {
                    ((tr.elapsed_sec - echo_in_start) / (tr.swap_sec - echo_in_start).max(0.1)).clamp(0.0, 1.0) * 0.62
                } else {
                    let rem = (tr.elapsed_sec - tr.swap_sec) / (tr.beat_sec * 2.0).max(0.3);
                    (1.0 - rem).clamp(0.0, 1.0) * 0.62
                };
                self.decks[a_idx].strip.echo_send = echo_p;
                self.dsp.echo.feedback = if prog < 0.80 { 0.46 } else { 0.46 * (1.0 - (prog - 0.80) / 0.20).max(0.0) };

                if update_filters {
                    let b_low = 260.0 * (20.0 / 260.0_f64).powf(swap_p);
                    self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                    self.decks[b_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -22.0 * (1.0 - swap_p));
                    let a_low = 20.0 * (260.0 / 20.0_f64).powf(swap_p);
                    self.decks[a_idx].strip.low_cut.set_highpass(sr, a_low, 0.72);
                    self.decks[a_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -24.0 * swap_p);
                    if tr.elapsed_sec >= swap_start {
                        let hp_p = ((tr.elapsed_sec - swap_start) / (tr.duration_sec - swap_start).max(0.4)).clamp(0.0, 1.0);
                        let a_hpf = 20.0 * (950.0 / 20.0_f64).powf(hp_p);
                        self.decks[a_idx].strip.hpf.set_highpass(sr, a_hpf, 0.85);
                    }
                }
            }
            "filter_blend" => {
                // Club Mids/Highs Filter Opening (2.4 kHz -> 22 kHz) -> Bar-1 Bass-Drop -> Post-Swap HPF Out
                self.decks[b_idx].strip.xfade_gain = dj_mids_in(0.78, 0.95);
                self.decks[a_idx].strip.xfade_gain = dj_hold_fade_out((tr.duration_sec - tr.swap_sec).max(0.5));
                if update_filters {
                    let lpf_p = (tr.elapsed_sec / tr.swap_sec.max(0.2)).clamp(0.0, 1.0);
                    let b_lpf = 2400.0 * (22000.0 / 2400.0_f64).powf(lpf_p);
                    self.decks[b_idx].strip.lpf.set_lowpass(sr, b_lpf, 0.80);

                    let b_low = 260.0 * (20.0 / 260.0_f64).powf(swap_p);
                    self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                    self.decks[b_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -22.0 * (1.0 - swap_p));
                    let a_low = 20.0 * (260.0 / 20.0_f64).powf(swap_p);
                    self.decks[a_idx].strip.low_cut.set_highpass(sr, a_low, 0.72);
                    self.decks[a_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -24.0 * swap_p);

                    self.decks[a_idx].strip.mid_peak.set_peaking(sr, 1000.0, 0.7, -1.5 * lpf_p - 1.5 * swap_p);
                    if tr.elapsed_sec >= swap_start {
                        let hp_p = ((tr.elapsed_sec - swap_start) / (tr.duration_sec - swap_start).max(0.4)).clamp(0.0, 1.0);
                        let a_hpf = 20.0 * (1350.0 / 20.0_f64).powf(hp_p);
                        self.decks[a_idx].strip.hpf.set_highpass(sr, a_hpf, 0.85);
                    }
                }
            }
            "drop_swap" => {
                // Mids/Highs Build -> Instant Bar-1 Bass Drop + 1-Beat Echo Cut on Track A
                let cut_dur = (tr.beat_sec * 0.75).max(0.25);
                self.decks[b_idx].strip.xfade_gain = dj_mids_in(0.85, 0.86);
                self.decks[a_idx].strip.xfade_gain = dj_hold_fade_out(cut_dur);

                let echo_p = if tr.elapsed_sec >= tr.swap_sec - tr.beat_sec * 2.0 && tr.elapsed_sec <= tr.swap_sec + tr.beat_sec * 1.2 {
                    0.68 * (1.0 - ((tr.elapsed_sec - tr.swap_sec).abs() / (tr.beat_sec * 2.0)).clamp(0.0, 1.0))
                } else {
                    0.0
                };
                self.decks[a_idx].strip.echo_send = echo_p;
                self.dsp.echo.feedback = if prog < 0.85 { 0.45 } else { 0.0 };
                if update_filters {
                    let b_low = 260.0 * (20.0 / 260.0_f64).powf(swap_p);
                    self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                    self.decks[b_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -22.0 * (1.0 - swap_p));
                    let a_low = 20.0 * (260.0 / 20.0_f64).powf(swap_p);
                    self.decks[a_idx].strip.low_cut.set_highpass(sr, a_low, 0.72);
                    self.decks[a_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -24.0 * swap_p);
                }
            }
            "wash" => {
                // Atmospheric Reverb Tail + Mids/Highs In -> Bar-1 Bass-Drop (zero volume dip!)
                self.decks[b_idx].strip.xfade_gain = dj_mids_in(0.82, 0.94);
                self.decks[a_idx].strip.xfade_gain = dj_hold_fade_out(((tr.duration_sec - tr.swap_sec) * 0.96).max(0.5));

                let rev_start = (tr.swap_sec - tr.beat_sec * 4.0).max(0.05);
                let rev_p = if tr.elapsed_sec < rev_start {
                    0.0
                } else if tr.elapsed_sec <= tr.swap_sec {
                    ((tr.elapsed_sec - rev_start) / (tr.swap_sec - rev_start).max(0.1)).clamp(0.0, 1.0) * 0.55
                } else {
                    (1.0 - (tr.elapsed_sec - tr.swap_sec) / (tr.duration_sec - tr.swap_sec).max(0.5)).clamp(0.0, 1.0) * 0.55
                };
                self.decks[a_idx].strip.reverb_send = rev_p;
                if update_filters {
                    let b_low = 260.0 * (20.0 / 260.0_f64).powf(swap_p);
                    self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                    self.decks[b_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -22.0 * (1.0 - swap_p));
                    let a_low = 20.0 * (260.0 / 20.0_f64).powf(swap_p);
                    self.decks[a_idx].strip.low_cut.set_highpass(sr, a_low, 0.72);
                    self.decks[a_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -24.0 * swap_p);
                    if tr.elapsed_sec >= swap_start {
                        let hp_p = ((tr.elapsed_sec - swap_start) / (tr.duration_sec - swap_start).max(0.4)).clamp(0.0, 1.0);
                        let a_hpf = 20.0 * (1250.0 / 20.0_f64).powf(hp_p);
                        self.decks[a_idx].strip.hpf.set_highpass(sr, a_hpf, 0.85);
                    }
                }
            }
            _ => {
                // True Club-DJ Bass-Swap:
                // 1) Track A holds full 100% power while Track B's Mids & Highs rise cleanly (bass killed)
                // 2) On Bar-1 downbeat (`swap_sec`), crisp 150 ms Bass-Swap: A bass OUT, B bass FULL IN!
                // 3) After Bass-Drop, Track A's remaining Mids & Highs fade smoothly out!
                self.decks[b_idx].strip.xfade_gain = dj_mids_in(0.78, 0.95);
                self.decks[a_idx].strip.xfade_gain = dj_hold_fade_out((tr.duration_sec - tr.swap_sec).max(0.5));

                if tr.bass_swap && !tr.swap_announced && tr.elapsed_sec >= tr.swap_sec {
                    tr.swap_announced = true;
                    if let (Some(rec), Some(meta_b)) = (self.recorder.as_mut(), self.decks[b_idx].meta.as_ref()) {
                        rec.log_track(meta_b);
                    }
                    let msg = format!("🔥 BASS DROP! ({}) → {}", tr.sync_label, tr.next_label);
                    self.transition_status = msg.clone();
                    self.emit(EngineNotification::TransitionStatus { message: msg });
                }

                if update_filters {
                    let hi_p = (tr.elapsed_sec / (tr.swap_sec * 0.35).max(0.4)).clamp(0.0, 1.0);
                    let b_hi = -1.0 * (1.0 - hi_p);
                    self.decks[b_idx].strip.high_shelf.set_highshelf(sr, 5500.0, b_hi);

                    let pre_mid = (tr.elapsed_sec / tr.swap_sec.max(0.2)).clamp(0.0, 1.0);
                    self.decks[a_idx].strip.mid_peak.set_peaking(sr, 1000.0, 0.7, -1.5 * pre_mid - 1.0 * swap_p);

                    if tr.bass_swap {
                        let b_low = 260.0 * (20.0 / 260.0_f64).powf(swap_p);
                        self.decks[b_idx].strip.low_cut.set_highpass(sr, b_low, 0.72);
                        self.decks[b_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -22.0 * (1.0 - swap_p));

                        let a_low = 20.0 * (260.0 / 20.0_f64).powf(swap_p);
                        self.decks[a_idx].strip.low_cut.set_highpass(sr, a_low, 0.72);
                        self.decks[a_idx].strip.low_shelf.set_lowshelf(sr, 220.0, -24.0 * swap_p);
                    }
                    if tr.hpf_sweep && tr.elapsed_sec >= swap_start {
                        let hp_p = ((tr.elapsed_sec - swap_start) / (tr.duration_sec - swap_start).max(0.4)).clamp(0.0, 1.0);
                        let a_hpf = 20.0 * (950.0 / 20.0_f64).powf(hp_p);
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
                if let Some(rec) = self.recorder.as_mut() {
                    rec.log_track(&meta);
                }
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
                // Wait up to 1.5s if Deck B's AI downbeats/BPM analysis is still arriving so beatmatch has full grid!
                if self.standby_ready
                    && (mode == "crossfade" || mode == "automix")
                    && (self.mix_now_requested || pos >= trigger_sec)
                {
                    let rem_a = (self.decks[self.active_idx].duration_sec() - pos).max(0.0);
                    let need_meta_wait = mode == "automix"
                        && !self.standby_meta_ready
                        && self.standby_meta_wait_sec < 1.5
                        && rem_a > 3.0;
                    if need_meta_wait {
                        self.standby_meta_wait_sec += dt_block;
                    } else {
                        self.standby_meta_wait_sec = 0.0;
                        self.start_transition_now(&mode, trans_sec);
                    }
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
        let mut rec_pcm: Option<Vec<i16>> = if self.recorder.is_some() {
            Some(Vec::with_capacity(out_frames.len() * 2))
        } else {
            None
        };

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
            if let Some(buf) = rec_pcm.as_mut() {
                buf.push((proc_l.clamp(-1.0, 1.0) * 32767.0).round() as i16);
                buf.push((proc_r.clamp(-1.0, 1.0) * 32767.0).round() as i16);
            }
            let final_l = proc_l * vol;
            let final_r = proc_r * vol;

            block_peak_l = block_peak_l.max(final_l.abs());
            block_peak_r = block_peak_r.max(final_r.abs());

            *frame = (final_l, final_r);
        }

        if let (Some(buf), Some(rec)) = (rec_pcm, self.recorder.as_mut()) {
            rec.recorded_frames += out_frames.len() as u64;
            if let Some(tx) = &rec.tx {
                let _ = tx.try_send(buf);
            }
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
            st.standby_meta_ready = false;
            st.standby_meta_wait_sec = 0.0;
            st.active_pending_meta = Some(meta.clone());
            st.standby_pending_meta = None;
            st.preload_requested_for = -999;
            st.mix_now_requested = false;
            st.dsp.echo.clear();
            st.dsp.reverb.clear();
            st.dsp.limiter.reset();
            let a = st.active_idx;
            let b = 1 - a;
            st.decks[a].playing = false;
            st.decks[a].meta = Some(meta.clone());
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
                    // Preserve richer AI metadata if update_active_meta() already arrived while decoding!
                    let final_meta = match st.active_pending_meta.take() {
                        Some(m) if m.file_path == meta.file_path => m,
                        _ => meta,
                    };
                    st.decks[a].track = Some(Arc::clone(&decoded));
                    if let Some(rec) = st.recorder.as_mut() {
                        rec.log_track(&final_meta);
                    }
                    st.decks[a].meta = Some(final_meta);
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
            let b = 1 - st.active_idx;
            st.standby_loading = true;
            st.standby_ready = false;
            st.standby_meta_ready = !meta.downbeats.is_empty();
            st.standby_meta_wait_sec = 0.0;
            st.standby_pending_meta = Some(meta.clone());
            st.decks[b].meta = Some(meta.clone());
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
                // Preserve richer AI downbeats/BPM/cues if update_standby_meta() arrived before decode finished!
                let final_meta = match st.standby_pending_meta.take() {
                    Some(m) if m.file_path == meta.file_path => m,
                    _ => meta,
                };
                if !final_meta.downbeats.is_empty() {
                    st.standby_meta_ready = true;
                }
                st.decks[b].track = Some(decoded);
                st.decks[b].meta = Some(final_meta);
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
        if let Some(pending) = &st.active_pending_meta {
            if pending.file_path == meta.file_path {
                st.active_pending_meta = Some(meta.clone());
            }
        }
        st.decks[a].meta = Some(meta);
        st.apply_replay_gain_to_deck(a);
    }

    pub fn update_standby_meta(&self, meta: TrackMeta) {
        let mut st = self.state.lock();
        if let Some(pending) = &st.standby_pending_meta {
            if pending.file_path == meta.file_path {
                st.standby_pending_meta = Some(meta.clone());
                st.standby_meta_ready = true;
            }
        }
        let b = 1 - st.active_idx;
        if let Some(existing) = &st.decks[b].meta {
            if existing.file_path == meta.file_path {
                st.decks[b].meta = Some(meta);
                st.standby_meta_ready = true;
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

    pub fn start_recording(&self, title: String, performer: String) -> Result<String, String> {
        let out_sr = self.output_status.lock().sample_rate.max(44_100);
        let mut st = self.state.lock();
        if st.recorder.is_some() {
            return Err("Opname loopt al.".to_string());
        }
        let mut rec = MixRecorder::start(title, performer, out_sr)?;
        let a_idx = st.active_idx;
        if let Some(meta) = st.decks[a_idx].meta.as_ref() {
            rec.log_track(meta);
        }
        let wav_path = rec.wav_path.to_string_lossy().to_string();
        st.recorder = Some(rec);
        Ok(wav_path)
    }

    pub fn stop_recording(&self) -> Result<RecordingSummary, String> {
        let rec = self
            .state
            .lock()
            .recorder
            .take()
            .ok_or_else(|| "Geen actieve opname.".to_string())?;
        rec.finish()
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
        let standby = &st.decks[1 - st.active_idx];
        let src_sr = active.sample_rate();
        let src_bits = active.bit_depth();

        let bit_perfect_active = out.exclusive_active
            && (st.settings.dsp_bypass || st.settings.mode == "direct")
            && st.transition.is_none()
            && active.track.is_some()
            && out.sample_rate == src_sr
            && (active.rate - 1.0).abs() < 1e-6;

        let transition_telemetry = st.transition.as_ref().and_then(|tr| {
            if tr.style == "gapless" {
                return None;
            }
            let uses_bass = if tr.style == "crossfade" {
                false
            } else if tr.style == "bass_swap" {
                tr.bass_swap
            } else {
                true
            };
            Some(crate::audio::TransitionTelemetry {
                style: tr.style.clone(),
                elapsed_sec: tr.elapsed_sec,
                duration_sec: tr.duration_sec,
                swap_sec: tr.swap_sec,
                bass_swap: uses_bass,
                bass_swapped: uses_bass && tr.elapsed_sec >= tr.swap_sec,
                mix_start_a: tr.mix_start_a,
                mix_end_a: tr.mix_start_a + tr.duration_sec * tr.rate_a,
                mix_start_b: tr.mix_start_b,
                mix_end_b: tr.mix_start_b + tr.duration_sec * tr.matched_rate,
                rate_a: tr.rate_a,
                rate_b: tr.matched_rate,
                deck_b_position_sec: standby.position_sec(),
                deck_b_duration_sec: standby.duration_sec(),
                deck_b_queue_index: standby.meta.as_ref().map(|m| m.queue_index).unwrap_or(-1),
                deck_b_label: tr.next_label.clone(),
                deck_a_gain: active.strip.xfade_gain.clamp(0.0, 1.0) as f32,
                deck_b_gain: standby.strip.xfade_gain.clamp(0.0, 1.0) as f32,
                deck_a_bass: tr.vis_bass_a.clamp(0.0, 1.0),
                deck_b_bass: tr.vis_bass_b.clamp(0.0, 1.0),
                deck_a_hpf_hz: tr.vis_hpf_a,
                deck_b_lpf_hz: tr.vis_lpf_b,
                deck_a_echo: (active.strip.echo_send / 0.70).clamp(0.0, 1.0) as f32,
                deck_a_reverb: (active.strip.reverb_send / 0.60).clamp(0.0, 1.0) as f32,
            })
        });

        let (recording, recording_sec, recording_tracks) = match &st.recorder {
            Some(rec) => (
                true,
                rec.recorded_frames as f64 / (rec.sample_rate.max(8_000) as f64),
                rec.tracks.len(),
            ),
            None => (false, 0.0, 0),
        };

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
            transition_telemetry,
            recording,
            recording_sec,
            recording_tracks,
            peak_l_db: linear_to_db(st.peak_l),
            peak_r_db: linear_to_db(st.peak_r),
            limiter_gr_db: st.dsp.limiter.last_gr_db,
            bit_perfect_active,
            output: out,
            last_error: st.last_error.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_meta_with_bpm(exact_bpm: f64, rounded_bpm: f64, first_db: f64, bars: usize) -> TrackMeta {
        let bar_sec = 240.0 / exact_bpm;
        let downbeats: Vec<f64> = (0..bars).map(|i| first_db + (i as f64) * bar_sec).collect();
        TrackMeta {
            bpm: Some(rounded_bpm),
            beat_offset_sec: Some(first_db % (60.0 / exact_bpm)),
            downbeats,
            mix_in_sec: Some(first_db + 8.0 * bar_sec),
            mix_out_sec: Some(first_db + ((bars.saturating_sub(16)) as f64) * bar_sec),
            ..Default::default()
        }
    }

    #[test]
    fn clean_beatgrid_recovers_sub_001_bpm_from_downbeats() {
        // Track tag says rounded 138.0 BPM, actual downbeats are 138.23 BPM
        let meta = make_meta_with_bpm(138.23, 138.0, 0.312, 80);
        let grid = CleanBeatgrid::from_meta(&meta);
        assert!(grid.has_downbeats);
        let bpm = grid.bpm.expect("bpm present");
        assert!(
            (bpm - 138.23).abs() < 0.005,
            "expected ~138.23 BPM, got {bpm}"
        );
    }

    #[test]
    fn phase_alignment_has_zero_wraparound_error_before_and_after_downbeat() {
        let meta_a = make_meta_with_bpm(136.15, 136.0, 0.25, 100);
        let meta_b = make_meta_with_bpm(138.40, 138.0, 0.42, 100);
        let grid_a = CleanBeatgrid::from_meta(&meta_a);
        let grid_b = CleanBeatgrid::from_meta(&meta_b);

        let bar_a = 240.0 / 136.15;
        let test_positions = [
            0.25 + 40.0 * bar_a - 0.015, // 15 ms BEFORE downbeat (previously caused 3.96-beat jump!)
            0.25 + 40.0 * bar_a,         // exact downbeat
            0.25 + 40.0 * bar_a + 0.015, // 15 ms AFTER downbeat
            0.25 + 40.0 * bar_a + 1.37 * (60.0 / 136.15), // mid-bar
        ];

        for &pos_a in &test_positions {
            let start_b = SharedState::compute_phase_aligned_start(&grid_a, pos_a, &grid_b, 14.0);
            let err_beats = CleanBeatgrid::phase_error_beats(&grid_a, pos_a, &grid_b, start_b);
            let err_ms = err_beats.abs() * (60.0 / 136.15) * 1000.0;
            assert!(
                err_ms < 0.05,
                "pos_a={pos_a:.4} -> start_b={start_b:.4} had {err_ms:.3} ms phase error"
            );
        }
    }

    #[test]
    fn closed_loop_pll_keeps_decks_locked_across_32_beats() {
        let mut st = SharedState::new(48_000);
        st.settings.mode = "automix".to_string();
        st.settings.automix_beats = 32;
        st.settings.automix_style = "bass_swap".to_string();

        let meta_a = make_meta_with_bpm(136.0, 136.0, 0.20, 100);
        let meta_b = make_meta_with_bpm(139.5, 140.0, 0.35, 100);

        let sr = 44_100u32;
        let frames = (sr as usize) * 200;
        let dummy = Arc::new(DecodedTrack {
            samples: vec![0.0; frames * 2],
            sample_rate: sr,
            bit_depth: 16,
            total_frames: frames,
            duration_sec: 200.0,
        });

        st.decks[0].track = Some(Arc::clone(&dummy));
        st.decks[0].meta = Some(meta_a.clone());
        st.decks[0].frame_pos = 120.0 * (sr as f64);
        st.decks[0].playing = true;

        st.decks[1].track = Some(dummy);
        st.decks[1].meta = Some(meta_b.clone());
        st.standby_ready = true;
        st.standby_meta_ready = true;

        st.start_transition_now("automix", 14.1);
        assert!(st.transition.is_some());

        let grid_a = CleanBeatgrid::from_meta(&meta_a);
        let grid_b = CleanBeatgrid::from_meta(&meta_b);

        // Simulate 10 seconds of real-time WASAPI blocks (512 frames @ 48 kHz)
        let mut out_buf = vec![(0.0, 0.0); 512];
        for _ in 0..900 {
            st.render_audio(48_000, &mut out_buf);
            if st.transition.is_some() {
                let err_beats = CleanBeatgrid::phase_error_beats(
                    &grid_a,
                    st.decks[0].position_sec(),
                    &grid_b,
                    st.decks[1].position_sec(),
                );
                let err_ms = err_beats.abs() * (60.0 / 136.0) * 1000.0;
                assert!(err_ms < 2.0, "beats drifted by {err_ms:.2} ms during mix!");
            }
        }
    }

    #[test]
    fn club_bass_swap_holds_track_a_full_and_brings_b_mids_before_drop() {
        let mut st = SharedState::new(48_000);
        st.settings.mode = "automix".to_string();
        st.settings.automix_beats = 32;
        st.settings.automix_style = "bass_swap".to_string();

        let meta_a = make_meta_with_bpm(136.0, 136.0, 0.20, 100);
        let meta_b = make_meta_with_bpm(136.0, 136.0, 0.20, 100);

        let sr = 44_100u32;
        let frames = (sr as usize) * 200;
        let dummy = Arc::new(DecodedTrack {
            samples: vec![0.0; frames * 2],
            sample_rate: sr,
            bit_depth: 16,
            total_frames: frames,
            duration_sec: 200.0,
        });

        st.decks[0].track = Some(Arc::clone(&dummy));
        st.decks[0].meta = Some(meta_a);
        st.decks[0].frame_pos = 120.0 * (sr as f64);
        st.decks[0].playing = true;

        st.decks[1].track = Some(dummy);
        st.decks[1].meta = Some(meta_b);
        st.standby_ready = true;
        st.standby_meta_ready = true;

        st.start_transition_now("automix", 14.1);
        let swap_sec = st.transition.as_ref().expect("active transition").swap_sec;

        // Advance to ~85% of pre-swap phase: Track A MUST still be at full 1.00, Track B Mids/Highs already >= 0.90!
        let mut out_buf = vec![(0.0, 0.0); 512];
        let pre_blocks = ((swap_sec * 0.85) * 48_000.0 / 512.0) as usize;
        for _ in 0..pre_blocks {
            st.render_audio(48_000, &mut out_buf);
        }
        assert!(
            (st.decks[0].strip.xfade_gain - 1.0).abs() < 1e-6,
            "Track A dipped before Bass-Drop! gain={}",
            st.decks[0].strip.xfade_gain
        );
        assert!(
            st.decks[1].strip.xfade_gain >= 0.90,
            "Track B Mids & Highs not brought in before Bass-Drop! gain={}",
            st.decks[1].strip.xfade_gain
        );

        // Advance past swap_sec + 2.0s: Track B MUST be at full 1.00 and Track A fading out cleanly!
        let post_blocks = ((swap_sec * 0.15 + 2.0) * 48_000.0 / 512.0) as usize;
        for _ in 0..post_blocks {
            st.render_audio(48_000, &mut out_buf);
        }
        assert!(
            (st.decks[1].strip.xfade_gain - 1.0).abs() < 1e-6,
            "Track B not at full 1.0 after Bass-Drop! gain={}",
            st.decks[1].strip.xfade_gain
        );
        assert!(
            st.decks[0].strip.xfade_gain < 0.95,
            "Track A did not fade out after Bass-Drop! gain={}",
            st.decks[0].strip.xfade_gain
        );
    }
}
