use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use parking_lot::Mutex;
use wasapi::{
    initialize_mta, Device, DeviceCollection, Direction, SampleType, ShareMode, WaveFormat,
};

use super::{AudioDeviceInfo, OutputStatus};

/// Enumerate all active Windows WASAPI playback (Render) devices.
pub fn list_output_devices() -> Vec<AudioDeviceInfo> {
    let _ = initialize_mta();
    let default_id = wasapi::get_default_device(&Direction::Render)
        .ok()
        .and_then(|d| d.get_id().ok())
        .unwrap_or_default();

    let mut result = Vec::new();
    if let Ok(collection) = DeviceCollection::new(&Direction::Render) {
        if let Ok(count) = collection.get_nbr_devices() {
            for idx in 0..count {
                if let Ok(dev) = collection.get_device_at_index(idx) {
                    let id = dev.get_id().unwrap_or_default();
                    let name = dev
                        .get_friendlyname()
                        .unwrap_or_else(|_| format!("Audio Device {}", idx + 1));
                    let is_default = !default_id.is_empty() && id == default_id;
                    result.push(AudioDeviceInfo {
                        id,
                        name,
                        is_default,
                    });
                }
            }
        }
    }
    // Sort default device first, then alphabetical
    result.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    result
}

fn find_device(device_id: &str) -> Result<Device, String> {
    if !device_id.is_empty() {
        if let Ok(collection) = DeviceCollection::new(&Direction::Render) {
            if let Ok(count) = collection.get_nbr_devices() {
                for idx in 0..count {
                    if let Ok(dev) = collection.get_device_at_index(idx) {
                        if dev.get_id().unwrap_or_default() == device_id {
                            return Ok(dev);
                        }
                    }
                }
            }
        }
    }
    wasapi::get_default_device(&Direction::Render)
        .map_err(|e| format!("Could not open default Windows audio device: {e}"))
}

#[derive(Debug, Clone, Copy)]
enum SampleEncoding {
    Float32,
    Int32,
    Int24In32,
    Int24Packed,
    Int16,
}

impl SampleEncoding {
    fn from_wave_format(wf: &WaveFormat) -> Self {
        let bits = wf.get_bitspersample();
        let valid = wf.get_validbitspersample();
        match wf.get_subformat() {
            Ok(SampleType::Float) => SampleEncoding::Float32,
            _ => match bits {
                16 => SampleEncoding::Int16,
                24 => SampleEncoding::Int24Packed,
                32 if valid <= 24 => SampleEncoding::Int24In32,
                32 => SampleEncoding::Int32,
                _ => SampleEncoding::Float32,
            },
        }
    }

    fn label_bits(&self) -> (u16, bool) {
        match self {
            SampleEncoding::Float32 => (32, true),
            SampleEncoding::Int32 => (32, false),
            SampleEncoding::Int24In32 | SampleEncoding::Int24Packed => (24, false),
            SampleEncoding::Int16 => (16, false),
        }
    }
}

/// Write stereo f64 frames (-1.0..1.0) into a WASAPI byte buffer matching device channel count & encoding.
fn encode_frames_to_bytes(
    stereo_frames: &[(f64, f64)],
    out_bytes: &mut [u8],
    channels: usize,
    encoding: SampleEncoding,
) {
    let ch = channels.max(1);
    let mut offset = 0usize;

    for &(raw_l, raw_r) in stereo_frames {
        let l = raw_l.clamp(-1.0, 1.0);
        let r = raw_r.clamp(-1.0, 1.0);

        for c in 0..ch {
            let sample = match c {
                0 => l,
                1 => r,
                _ => 0.0,
            };
            match encoding {
                SampleEncoding::Float32 => {
                    let b = (sample as f32).to_le_bytes();
                    if offset + 4 <= out_bytes.len() {
                        out_bytes[offset..offset + 4].copy_from_slice(&b);
                    }
                    offset += 4;
                }
                SampleEncoding::Int16 => {
                    let v = (sample * 32767.0).round().clamp(-32768.0, 32767.0) as i16;
                    let b = v.to_le_bytes();
                    if offset + 2 <= out_bytes.len() {
                        out_bytes[offset..offset + 2].copy_from_slice(&b);
                    }
                    offset += 2;
                }
                SampleEncoding::Int24Packed => {
                    let v = (sample * 8388607.0).round().clamp(-8388608.0, 8388607.0) as i32;
                    let b = v.to_le_bytes();
                    if offset + 3 <= out_bytes.len() {
                        out_bytes[offset] = b[0];
                        out_bytes[offset + 1] = b[1];
                        out_bytes[offset + 2] = b[2];
                    }
                    offset += 3;
                }
                SampleEncoding::Int24In32 => {
                    // 24-bit left-justified in 32-bit container (standard Windows WASAPI Exclusive DAC format)
                    let v24 = (sample * 8388607.0).round().clamp(-8388608.0, 8388607.0) as i32;
                    let b = (v24 << 8).to_le_bytes();
                    if offset + 4 <= out_bytes.len() {
                        out_bytes[offset..offset + 4].copy_from_slice(&b);
                    }
                    offset += 4;
                }
                SampleEncoding::Int32 => {
                    let v = (sample * 2147483647.0)
                        .round()
                        .clamp(-2147483648.0, 2147483647.0) as i32;
                    let b = v.to_le_bytes();
                    if offset + 4 <= out_bytes.len() {
                        out_bytes[offset..offset + 4].copy_from_slice(&b);
                    }
                    offset += 4;
                }
            }
        }
    }
}

/// Handle to a live Windows WASAPI render stream thread.
pub struct WasapiStreamHandle {
    stop_flag: Arc<AtomicBool>,
    join_handle: Option<JoinHandle<()>>,
}

impl WasapiStreamHandle {
    pub fn stop(mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(jh) = self.join_handle.take() {
            let _ = jh.join();
        }
    }
}

impl Drop for WasapiStreamHandle {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(jh) = self.join_handle.take() {
            let _ = jh.join();
        }
    }
}

/// Start an event-driven WASAPI output stream (Shared or Exclusive) that calls `render_cb`
/// to pull stereo `f64` audio frames.
pub fn spawn_wasapi_stream<F>(
    device_id: String,
    exclusive_requested: bool,
    preferred_sample_rate: u32,
    status_out: Arc<Mutex<OutputStatus>>,
    mut render_cb: F,
) -> Result<WasapiStreamHandle, String>
where
    F: FnMut(u32, &mut [(f64, f64)]) + Send + 'static,
{
    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_clone = Arc::clone(&stop_flag);
    let (init_tx, init_rx) = crossbeam_channel::bounded::<Result<OutputStatus, String>>(1);

    let jh = thread::Builder::new()
        .name("deckarr-wasapi-render".to_string())
        .spawn(move || {
            let _ = initialize_mta();
            let device = match find_device(&device_id) {
                Ok(d) => d,
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };

            let resolved_id = device.get_id().unwrap_or_default();
            let device_name = device
                .get_friendlyname()
                .unwrap_or_else(|_| "Windows Audio Output".to_string());

            let mut audio_client = match device.get_iaudioclient() {
                Ok(c) => c,
                Err(e) => {
                    let _ = init_tx.send(Err(format!("Failed to get IAudioClient: {e}")));
                    return;
                }
            };

            let (def_period, min_period) = audio_client.get_periods().unwrap_or((100_000, 30_000));
            let mut active_format: Option<WaveFormat> = None;
            let mut exclusive_active = false;
            let mut warning: Option<String> = None;

            // 1. Try WASAPI Exclusive (Bit-Perfect) if requested
            if exclusive_requested {
                let target_sr = preferred_sample_rate.max(44_100) as usize;
                let candidate_rates: Vec<usize> = if target_sr == 48_000 {
                    vec![48_000, 44_100]
                } else {
                    vec![target_sr, 48_000, 44_100]
                };

                // Prefer 24-in-32 -> 32-int -> 32-float -> 24-packed -> 16-int for DAC compatibility (e.g. Schiit)
                let candidates: Vec<(usize, usize, SampleType)> = vec![
                    (32, 24, SampleType::Int),
                    (32, 32, SampleType::Int),
                    (32, 32, SampleType::Float),
                    (24, 24, SampleType::Int),
                    (16, 16, SampleType::Int),
                ];

                'outer: for &sr in &candidate_rates {
                    for &(store_bits, valid_bits, stype) in &candidates {
                        let wf = WaveFormat::new(store_bits, valid_bits, &stype, sr, 2, None);
                        if audio_client
                            .is_supported_exclusive_with_quirks(&wf)
                            .is_ok()
                        {
                            let buf_period = min_period.max(def_period).max(100_000); // ~10ms+
                            if audio_client
                                .initialize_client(
                                    &wf,
                                    buf_period,
                                    &Direction::Render,
                                    &ShareMode::Exclusive,
                                    false,
                                )
                                .is_ok()
                            {
                                active_format = Some(wf);
                                exclusive_active = true;
                                break 'outer;
                            }
                            // Re-create client cleanly after a failed initialize attempt
                            if let Ok(fresh) = device.get_iaudioclient() {
                                audio_client = fresh;
                            }
                        }
                    }
                }

                if !exclusive_active {
                    warning = Some(
                        "WASAPI Exclusive is niet beschikbaar of bezet op dit apparaat — automatisch teruggevallen op WASAPI Shared."
                            .to_string(),
                    );
                    if let Ok(fresh) = device.get_iaudioclient() {
                        audio_client = fresh;
                    }
                }
            }

            // 2. Shared Mode (default or fallback)
            if active_format.is_none() {
                let mix_fmt = match audio_client.get_mixformat() {
                    Ok(wf) => wf,
                    Err(e) => {
                        let _ = init_tx.send(Err(format!("Failed to get WASAPI mix format: {e}")));
                        return;
                    }
                };
                if let Err(e) = audio_client.initialize_client(
                    &mix_fmt,
                    def_period.max(200_000), // >= 20ms smooth shared buffer
                    &Direction::Render,
                    &ShareMode::Shared,
                    true, // autoconvert if needed
                ) {
                    let _ = init_tx.send(Err(format!("Failed to initialize WASAPI Shared client: {e}")));
                    return;
                }
                active_format = Some(mix_fmt);
                exclusive_active = false;
            }

            let wf = active_format.unwrap();
            let sample_rate = wf.get_samplespersec();
            let channels = wf.get_nchannels() as usize;
            let block_align = wf.get_blockalign() as usize;
            let encoding = SampleEncoding::from_wave_format(&wf);
            let (bit_depth, is_float) = encoding.label_bits();

            let mode_str = if exclusive_active {
                "WASAPI Exclusive"
            } else {
                "WASAPI Shared"
            };
            let sr_khz = (sample_rate as f64) / 1000.0;
            let fmt_suffix = if is_float {
                format!("{bit_depth}-bit Float")
            } else {
                format!("{bit_depth}-bit PCM")
            };
            let format_label = format!("{mode_str} • {sr_khz:.1} kHz / {fmt_suffix}");

            let out_status = OutputStatus {
                device_id: resolved_id,
                device_name,
                exclusive_requested,
                exclusive_active,
                sample_rate,
                bit_depth,
                is_float,
                format_label,
                warning,
            };

            let h_event = match audio_client.set_get_eventhandle() {
                Ok(h) => h,
                Err(e) => {
                    let _ = init_tx.send(Err(format!("Failed to bind WASAPI event handle: {e}")));
                    return;
                }
            };

            let render_client = match audio_client.get_audiorenderclient() {
                Ok(rc) => rc,
                Err(e) => {
                    let _ = init_tx.send(Err(format!("Failed to get IAudioRenderClient: {e}")));
                    return;
                }
            };

            let buffer_frames = audio_client.get_bufferframecount().unwrap_or(1024) as usize;
            let mut stereo_buf: Vec<(f64, f64)> = vec![(0.0, 0.0); buffer_frames];
            let mut byte_buf: Vec<u8> = vec![0u8; buffer_frames * block_align];

            // Pre-fill initial silence to avoid start pop
            let _ = render_client.write_to_device(buffer_frames, &byte_buf, None);

            if let Err(e) = audio_client.start_stream() {
                let _ = init_tx.send(Err(format!("Failed to start WASAPI stream: {e}")));
                return;
            }

            *status_out.lock() = out_status.clone();
            let _ = init_tx.send(Ok(out_status));

            // Real-time event-driven audio loop
            while !stop_clone.load(Ordering::Relaxed) {
                let _ = h_event.wait_for_event(50);
                if stop_clone.load(Ordering::Relaxed) {
                    break;
                }

                let avail_frames = if exclusive_active {
                    buffer_frames
                } else {
                    let pad = audio_client.get_current_padding().unwrap_or(0) as usize;
                    buffer_frames.saturating_sub(pad)
                };

                if avail_frames == 0 {
                    continue;
                }

                let n = avail_frames.min(buffer_frames);
                let frames_slice = &mut stereo_buf[..n];
                render_cb(sample_rate, frames_slice);

                let bytes_len = n * block_align;
                encode_frames_to_bytes(frames_slice, &mut byte_buf[..bytes_len], channels, encoding);

                if render_client
                    .write_to_device(n, &byte_buf[..bytes_len], None)
                    .is_err()
                {
                    // Device invalidated/unplugged — wait briefly and retry or stop cleanly
                    thread::sleep(std::time::Duration::from_millis(20));
                }
            }

            let _ = audio_client.stop_stream();
        })
        .map_err(|e| format!("Failed spawning WASAPI thread: {e}"))?;

    match init_rx.recv() {
        Ok(Ok(_)) => Ok(WasapiStreamHandle {
            stop_flag,
            join_handle: Some(jh),
        }),
        Ok(Err(e)) => {
            stop_flag.store(true, Ordering::SeqCst);
            let _ = jh.join();
            Err(e)
        }
        Err(_) => {
            stop_flag.store(true, Ordering::SeqCst);
            let _ = jh.join();
            Err("WASAPI audio thread terminated unexpectedly during init".to_string())
        }
    }
}
