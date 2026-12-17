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

/// Full decoded stereo 32-bit float PCM track in RAM for zero-jitter,
/// sample-accurate Dual-Deck seeking and beatmatching.
pub struct DecodedTrack {
    /// Interleaved stereo samples: [L0, R0, L1, R1, ...]
    pub samples: Vec<f32>,
    pub sample_rate: u32,
    pub bit_depth: u16,
    pub total_frames: usize,
    pub duration_sec: f64,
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

/// Download an audio file from the Deckarr server over HTTP and decode it losslessly via Symphonia.
pub fn fetch_and_decode(url: &str, file_path_hint: &str) -> Result<Arc<DecodedTrack>, String> {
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

    decode_audio_bytes(bytes.to_vec(), file_path_hint)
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

    Ok(Arc::new(DecodedTrack {
        samples: stereo_samples,
        sample_rate,
        bit_depth,
        total_frames,
        duration_sec,
    }))
}
