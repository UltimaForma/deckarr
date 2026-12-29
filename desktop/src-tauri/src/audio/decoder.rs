use std::io::Cursor;
use std::sync::Arc;
use std::time::Duration;

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

use crate::audio::dsp::StereoBiquad;
use crate::audio::TrackMeta;
use crate::cache::OfflineCacheManager;

/// Full decoded stereo 32-bit float PCM track in RAM for zero-jitter,
/// sample-accurate Dual-Deck seeking, beatmatching, and instant client-side loudness/peaks.
pub struct DecodedTrack {
    /// Interleaved stereo samples: [L0, R0, L1, R1, ...]
    pub samples: Vec<f32>,
    pub sample_rate: u32,
    pub bit_depth: u16,
    pub total_frames: usize,
    pub duration_sec: f64,
    /// Client-side ITU-R BS.1770-4 / EBU R128 integrated loudness (LUFS) fallback
    pub client_loudness_lufs: Option<f64>,
    /// Client-side ReplayGain to -14.0 LUFS (dB)
    pub client_replaygain_db: Option<f64>,
    /// Client-side 4x oversampled True Peak (dBTP)
    pub client_true_peak_db: Option<f64>,
    /// Client-side 480-bin normalized waveform envelope (used immediately offline)
    pub client_peaks: Vec<f32>,
}

impl DecodedTrack {
    /// Sample stereo pair at fractional frame index using 4-point Catmull-Rom cubic interpolation.
    /// When `frame_pos` is an exact integer (e.g. bit-perfect 1:1 WASAPI Exclusive), returns exact sample.
    #[inline]
    pub fn sample_cubic(&self, frame_pos: f64) -> (f64, f64) {
        if self.total_frames == 0 || frame_pos < 0.0 {
            return (0.0, 0.0);
        }
        let i1 = frame_pos.floor() as usize;
        if i1 >= self.total_frames {
            return (0.0, 0.0);
        }
        let frac = frame_pos - (i1 as f64);
        if frac.abs() < 1e-9 {
            let idx = i1 * 2;
            return (self.samples[idx] as f64, self.samples[idx + 1] as f64);
        }

        let max_idx = self.total_frames - 1;
        let i0 = i1.saturating_sub(1);
        let i2 = (i1 + 1).min(max_idx);
        let i3 = (i1 + 2).min(max_idx);

        let l = catmull_rom(
            self.samples[i0 * 2] as f64,
            self.samples[i1 * 2] as f64,
            self.samples[i2 * 2] as f64,
            self.samples[i3 * 2] as f64,
            frac,
        );
        let r = catmull_rom(
            self.samples[i0 * 2 + 1] as f64,
            self.samples[i1 * 2 + 1] as f64,
            self.samples[i2 * 2 + 1] as f64,
            self.samples[i3 * 2 + 1] as f64,
            frac,
        );
        (l, r)
    }
}

#[inline]
fn catmull_rom(y0: f64, y1: f64, y2: f64, y3: f64, t: f64) -> f64 {
    let t2 = t * t;
    let t3 = t2 * t;
    0.5 * ((2.0 * y1)
        + (-y0 + y2) * t
        + (2.0 * y0 - 5.0 * y1 + 4.0 * y2 - y3) * t2
        + (-y0 + 3.0 * y1 - 3.0 * y2 + y3) * t3)
}

/// Fast client-side ITU-R BS.1770-4 / EBU R128 gated loudness, 4x True-Peak, and 480-bar waveform peaks.
/// Runs in <10 ms in release builds so unanalyzed tracks & offline tracks never have volume jumps!
pub fn analyze_pcm_client_side(
    samples: &[f32],
    sample_rate: u32,
) -> (Option<f64>, Option<f64>, Option<f64>, Vec<f32>) {
    let total_frames = samples.len() / 2;
    if total_frames < 256 || sample_rate < 8_000 {
        return (None, None, None, Vec::new());
    }

    let sr = sample_rate as f64;
    // ITU-R BS.1770-4 K-weighting: +4 dB high-shelf @ 1682 Hz + 38 Hz RLB high-pass
    let mut k_shelf = StereoBiquad::new_bypass();
    k_shelf.set_highshelf(sr, 1681.97, 4.0);
    let mut k_hpf = StereoBiquad::new_bypass();
    k_hpf.set_highpass(sr, 38.135, 0.5003);

    // 100 ms hop sub-blocks; 4 consecutive 100 ms sub-blocks = 400 ms gating block (75% overlap)
    let hop_frames = ((sr * 0.1).round() as usize).max(64);
    let mut sub_energies: Vec<f64> = Vec::with_capacity((total_frames / hop_frames) + 2);
    let mut acc_energy = 0.0_f64;
    let mut acc_count = 0usize;

    let num_bins = 480usize;
    let mut raw_peaks = vec![0.0_f32; num_bins];
    let mut max_tp = 0.0_f64;

    let mut prev_l = [0.0_f64; 3];
    let mut prev_r = [0.0_f64; 3];

    for f in 0..total_frames {
        let l = samples[f * 2] as f64;
        let r = samples[f * 2 + 1] as f64;

        // Waveform envelope bin
        let bin = (f * num_bins) / total_frames;
        let amp = (l.abs().max(r.abs())) as f32;
        if amp > raw_peaks[bin] {
            raw_peaks[bin] = amp;
        }

        // Fast 4x True-Peak (check inter-sample Catmull-Rom peaks whenever signal is loud)
        let cur_abs = l.abs().max(r.abs());
        if cur_abs > max_tp {
            max_tp = cur_abs;
        }
        if cur_abs > 0.25 && f >= 3 {
            for &t in &[0.25_f64, 0.5, 0.75] {
                let il = catmull_rom(prev_l[0], prev_l[1], prev_l[2], l, t).abs();
                let ir = catmull_rom(prev_r[0], prev_r[1], prev_r[2], r, t).abs();
                if il > max_tp {
                    max_tp = il;
                }
                if ir > max_tp {
                    max_tp = ir;
                }
            }
        }
        prev_l = [prev_l[1], prev_l[2], l];
        prev_r = [prev_r[1], prev_r[2], r];

        // K-weighted energy accumulation
        let (sl, sr_v) = k_shelf.process(l, r);
        let (kl, kr) = k_hpf.process(sl, sr_v);
        acc_energy += kl * kl + kr * kr;
        acc_count += 1;
        if acc_count >= hop_frames {
            sub_energies.push(acc_energy / (acc_count as f64));
            acc_energy = 0.0;
            acc_count = 0;
        }
    }
    if acc_count >= hop_frames / 2 {
        sub_energies.push(acc_energy / (acc_count as f64));
    }

    // Normalize waveform peaks cleanly to 0.06..1.0
    let max_bin = raw_peaks.iter().copied().fold(0.001_f32, f32::max);
    let peaks: Vec<f32> = raw_peaks
        .into_iter()
        .map(|v| ((v / max_bin).powf(0.85)).clamp(0.06, 1.0))
        .collect();

    let true_peak_db = Some(20.0 * max_tp.max(1e-6).log10());

    // Build 400 ms sliding blocks (4 * 100 ms sub-blocks) & apply BS.1770-4 dual-stage gating
    let mut block_z: Vec<f64> = Vec::with_capacity(sub_energies.len());
    if sub_energies.len() >= 4 {
        for w in sub_energies.windows(4) {
            block_z.push((w[0] + w[1] + w[2] + w[3]) * 0.25);
        }
    } else if !sub_energies.is_empty() {
        let mean = sub_energies.iter().sum::<f64>() / (sub_energies.len() as f64);
        block_z.push(mean);
    }

    // Stage 1: Absolute gate > -70 LUFS
    let abs_passed: Vec<f64> = block_z
        .iter()
        .copied()
        .filter(|&z| z > 1e-10 && (-0.691 + 10.0 * z.log10()) > -70.0)
        .collect();

    if abs_passed.is_empty() {
        return (None, None, true_peak_db, peaks);
    }

    let z_abs = abs_passed.iter().sum::<f64>() / (abs_passed.len() as f64);
    let gamma_r = -0.691 + 10.0 * z_abs.log10() - 10.0;

    // Stage 2: Relative gate > gamma_r
    let rel_passed: Vec<f64> = abs_passed
        .iter()
        .copied()
        .filter(|&z| (-0.691 + 10.0 * z.log10()) > gamma_r)
        .collect();

    let z_final = if !rel_passed.is_empty() {
        rel_passed.iter().sum::<f64>() / (rel_passed.len() as f64)
    } else {
        z_abs
    };

    let lufs = (-0.691 + 10.0 * z_final.max(1e-10).log10()).clamp(-50.0, 0.0);
    let rg_db = (-14.0 - lufs).clamp(-14.0, 12.0);
    (Some(lufs), Some(rg_db), true_peak_db, peaks)
}

/// Load from Offline Smart Cache when present; otherwise fetch from Deckarr server, cache if enabled, and decode!
pub fn fetch_and_decode_cached(
    cache: Option<&Arc<OfflineCacheManager>>,
    url: &str,
    meta: &TrackMeta,
) -> Result<Arc<DecodedTrack>, String> {
    if let Some(c) = cache {
        if let Some(local_bytes) = c.read_cached_audio(&meta.file_path) {
            return decode_audio_bytes(local_bytes, &meta.file_path);
        }
        if c.get_settings().offline_mode {
            return Err("Offline Mode actief — deze track is nog niet lokaal gecached.".to_string());
        }
    }

    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let resp = client
        .get(url)
        .send()
        .map_err(|e| format!("Failed to fetch audio stream: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("Server returned HTTP {} for audio stream", resp.status()));
    }

    let bytes = resp
        .bytes()
        .map_err(|e| format!("Failed reading audio stream bytes: {e}"))?;

    if let Some(c) = cache {
        c.store_played_if_enabled(meta, &bytes);
    }

    decode_audio_bytes(bytes.to_vec(), &meta.file_path)
}

pub fn decode_audio_bytes(data: Vec<u8>, file_path_hint: &str) -> Result<Arc<DecodedTrack>, String> {
    let cursor = Cursor::new(data);
    let mss = MediaSourceStream::new(Box::new(cursor), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = file_path_hint.rsplit('.').next() {
        let ext_low = ext.to_ascii_lowercase();
        if ext_low.len() <= 5 {
            hint.with_extension(&ext_low);
        }
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("Unsupported or invalid audio format: {e}"))?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| "No playable audio track found".to_string())?;

    let track_id = track.id;
    let sample_rate = track.codec_params.sample_rate.unwrap_or(44_100);
    let bit_depth = track
        .codec_params
        .bits_per_sample
        .or(track.codec_params.bits_per_coded_sample)
        .unwrap_or(16) as u16;
    let estimated_frames = track.codec_params.n_frames.unwrap_or(0) as usize;

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("Failed to initialize audio decoder: {e}"))?;

    let mut stereo_samples: Vec<f32> = if estimated_frames > 0 && estimated_frames < 80_000_000 {
        Vec::with_capacity(estimated_frames * 2)
    } else {
        Vec::with_capacity(sample_rate as usize * 2 * 60)
    };

    let mut sample_buf: Option<SampleBuffer<f32>> = None;

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(_) => break,
        };

        if packet.track_id() != track_id {
            continue;
        }

        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(SymphoniaError::IoError(_)) => break,
            Err(_) => continue,
        };

        let spec = *decoded.spec();
        let ch_count = spec.channels.count().max(1);
        let frames = decoded.frames();
        if frames == 0 {
            continue;
        }

        let need_new = match &sample_buf {
            None => true,
            Some(buf) => buf.capacity() < frames * ch_count,
        };
        if need_new {
            sample_buf = Some(SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
        }

        if let Some(buf) = sample_buf.as_mut() {
            buf.copy_interleaved_ref(decoded);
            let src = buf.samples();
            if ch_count == 2 {
                stereo_samples.extend_from_slice(src);
            } else if ch_count == 1 {
                for &s in src {
                    stereo_samples.push(s);
                    stereo_samples.push(s);
                }
            } else {
                for chunk in src.chunks_exact(ch_count) {
                    stereo_samples.push(chunk[0]);
                    stereo_samples.push(chunk[1]);
                }
            }
        }
    }

    let total_frames = stereo_samples.len() / 2;
    if total_frames == 0 {
        return Err("Decoded audio stream was empty".to_string());
    }

    let duration_sec = total_frames as f64 / (sample_rate.max(1) as f64);
    let (client_loudness_lufs, client_replaygain_db, client_true_peak_db, client_peaks) =
        analyze_pcm_client_side(&stereo_samples, sample_rate);

    Ok(Arc::new(DecodedTrack {
        samples: stereo_samples,
        sample_rate,
        bit_depth,
        total_frames,
        duration_sec,
        client_loudness_lufs,
        client_replaygain_db,
        client_true_peak_db,
        client_peaks,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_side_ebu_r128_loudness_and_peak_match_reference_sine() {
        // Stereo 1 kHz sine at -12 dBFS amplitude (0.2512):
        // Stereo BS.1770-4 sum of L^2+R^2 gives ~ -12.0 LUFS (+~0.6 dB K-shelf @ 1 kHz -> ~-11.3 LUFS)
        let sr = 48_000u32;
        let frames = (sr as usize) * 2;
        let amp = 10.0_f64.powf(-12.0 / 20.0) as f32;
        let mut samples = vec![0.0_f32; frames * 2];
        for i in 0..frames {
            let v = (2.0 * std::f64::consts::PI * 1000.0 * (i as f64) / (sr as f64)).sin() as f32 * amp;
            samples[i * 2] = v;
            samples[i * 2 + 1] = v;
        }
        let (lufs, rg, tp, peaks) = analyze_pcm_client_side(&samples, sr);
        let lufs_v = lufs.expect("lufs computed");
        let rg_v = rg.expect("replaygain computed");
        let tp_v = tp.expect("true peak computed");
        assert!(
            (-13.5..=-9.5).contains(&lufs_v),
            "expected ~-11.3 LUFS for -12 dBFS stereo 1 kHz sine, got {lufs_v:.2}"
        );
        assert!(
            (rg_v - (-14.0 - lufs_v)).abs() < 0.05,
            "replaygain_db mismatch: {rg_v:.2} vs lufs {lufs_v:.2}"
        );
        assert!(
            (tp_v - (-12.0)).abs() < 0.25,
            "expected ~-12.0 dBTP true peak, got {tp_v:.2}"
        );
        assert_eq!(peaks.len(), 480);
    }
}
