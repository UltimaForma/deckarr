use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use parking_lot::Mutex;
use wasapi::{
    initialize_mta, Device, DeviceCollection, Direction, SampleType, ShareMode, WaveFormat,
};

use super::{AudioDeviceInfo, DualBusFrame, OutputStatus, RoutingMode};

const KSAUDIO_SPEAKER_QUAD: u32 = 0x33; // FL | FR | BL | BR (standard 4-channel DJ interface mask)
const CUE_RING_CAP: usize = 16_384; // Power of 2 (~340ms @ 48 kHz)
const CUE_RING_MASK: usize = CUE_RING_CAP - 1;

/// Lock-free single-producer / single-consumer ring buffer for stereo Cue audio between Master & Cue WASAPI threads.
struct CueRingBuffer {
    buf: Box<[UnsafeCell<(f32, f32)>]>,
    write_pos: AtomicUsize,
    read_pos: AtomicUsize,
}

// SAFETY: Single producer (Master WASAPI thread) only writes at write_pos; single consumer (Cue thread) only reads at read_pos.
unsafe impl Sync for CueRingBuffer {}
unsafe impl Send for CueRingBuffer {}

impl CueRingBuffer {
    fn new() -> Self {
        let mut v = Vec::with_capacity(CUE_RING_CAP);
        for _ in 0..CUE_RING_CAP {
            v.push(UnsafeCell::new((0.0_f32, 0.0_f32)));
        }
        Self {
            buf: v.into_boxed_slice(),
            write_pos: AtomicUsize::new(0),
            read_pos: AtomicUsize::new(0),
        }
    }

    #[inline]
    fn available(&self) -> usize {
        let w = self.write_pos.load(Ordering::Acquire);
        let r = self.read_pos.load(Ordering::Acquire);
        w.wrapping_sub(r)
    }

    /// Non-blocking push from Master WASAPI thread (silently drops oldest/overflow if Cue device stalls so Master NEVER glitches).
    #[inline]
    fn push_slice(&self, frames: &[DualBusFrame]) {
        let mut w = self.write_pos.load(Ordering::Relaxed);
        let r = self.read_pos.load(Ordering::Acquire);
        let free = CUE_RING_CAP.saturating_sub(w.wrapping_sub(r));
        let to_write = frames.len().min(free);
        for f in &frames[..to_write] {
            let slot = w & CUE_RING_MASK;
            unsafe {
                *self.buf[slot].get() = (f.cue_l as f32, f.cue_r as f32);
            }
            w = w.wrapping_add(1);
        }
        self.write_pos.store(w, Ordering::Release);
    }

    #[inline]
    fn peek_at(&self, offset: usize) -> (f32, f32) {
        let r = self.read_pos.load(Ordering::Relaxed);
        let slot = r.wrapping_add(offset) & CUE_RING_MASK;
        unsafe { *self.buf[slot].get() }
    }

    #[inline]
    fn advance_read(&self, count: usize) {
        let r = self.read_pos.load(Ordering::Relaxed);
        self.read_pos.store(r.wrapping_add(count), Ordering::Release);
    }
}

fn probe_device_channels(dev: &Device) -> (u16, bool) {
    let mut shared_ch = 2u16;
    let mut supports_4ch = false;
    if let Ok(ac) = dev.get_iaudioclient() {
        if let Ok(mix) = ac.get_mixformat() {
            shared_ch = mix.get_nchannels();
            if shared_ch >= 4 {
                supports_4ch = true;
            }
        }
        if !supports_4ch {
            // Quick probe for 4-channel Exclusive support (e.g. Pioneer DDJ-FLX4, Focusrite 4i4)
            'probe: for &sr in &[48_000usize, 44_100] {
                for &(store, valid, stype) in &[
                    (32usize, 24usize, SampleType::Int),
                    (32, 32, SampleType::Float),
                    (16, 16, SampleType::Int),
                ] {
                    let wf = WaveFormat::new(store, valid, &stype, sr, 4, Some(KSAUDIO_SPEAKER_QUAD));
                    if ac.is_supported_exclusive_with_quirks(&wf).is_ok() {
                        supports_4ch = true;
                        break 'probe;
                    }
                }
            }
        }
    }
    (shared_ch, supports_4ch)
}

/// Enumerate all active Windows WASAPI playback (Render) devices with 4-channel capability info.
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
                    let (shared_channels, supports_4ch) = probe_device_channels(&dev);
                    result.push(AudioDeviceInfo {
                        id,
                        name,
                        is_default,
                        shared_channels,
                        supports_4ch,
                    });
                }
            }
        }
    }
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

#[inline]
fn write_sample(sample: f64, encoding: SampleEncoding, out_bytes: &mut [u8], offset: &mut usize) {
    let s = sample.clamp(-1.0, 1.0);
    match encoding {
        SampleEncoding::Float32 => {
            let b = (s as f32).to_le_bytes();
            if *offset + 4 <= out_bytes.len() {
                out_bytes[*offset..*offset + 4].copy_from_slice(&b);
            }
            *offset += 4;
        }
        SampleEncoding::Int16 => {
            let v = (s * 32767.0).round().clamp(-32768.0, 32767.0) as i16;
            let b = v.to_le_bytes();
            if *offset + 2 <= out_bytes.len() {
                out_bytes[*offset..*offset + 2].copy_from_slice(&b);
            }
            *offset += 2;
        }
        SampleEncoding::Int24Packed => {
            let v = (s * 8388607.0).round().clamp(-8388608.0, 8388607.0) as i32;
            let b = v.to_le_bytes();
            if *offset + 3 <= out_bytes.len() {
                out_bytes[*offset] = b[0];
                out_bytes[*offset + 1] = b[1];
                out_bytes[*offset + 2] = b[2];
            }
            *offset += 3;
        }
        SampleEncoding::Int24In32 => {
            let v24 = (s * 8388607.0).round().clamp(-8388608.0, 8388607.0) as i32;
            let b = (v24 << 8).to_le_bytes();
            if *offset + 4 <= out_bytes.len() {
                out_bytes[*offset..*offset + 4].copy_from_slice(&b);
            }
            *offset += 4;
        }
        SampleEncoding::Int32 => {
            let v = (s * 2147483647.0).round().clamp(-2147483648.0, 2147483647.0) as i32;
            let b = v.to_le_bytes();
            if *offset + 4 <= out_bytes.len() {
                out_bytes[*offset..*offset + 4].copy_from_slice(&b);
            }
            *offset += 4;
        }
    }
}

/// Encode DualBusFrame slice into WASAPI output bytes according to active RoutingMode and device channels.
fn encode_dual_bus_to_bytes(
    frames: &[DualBusFrame],
    out_bytes: &mut [u8],
    channels: usize,
    routing: RoutingMode,
    encoding: SampleEncoding,
) {
    let ch = channels.max(1);
    let mut offset = 0usize;

    for f in frames {
        for c in 0..ch {
            let sample = match routing {
                RoutingMode::Quad4ch if ch >= 4 => match c {
                    0 => f.master_l,
                    1 => f.master_r,
                    2 => f.cue_l,
                    3 => f.cue_r,
                    _ => 0.0,
                },
                RoutingMode::SplitMono => match c {
                    0 => (f.master_l + f.master_r) * 0.5,
                    1 => (f.cue_l + f.cue_r) * 0.5,
                    _ => 0.0,
                },
                _ => match c {
                    0 => f.master_l,
                    1 => f.master_r,
                    _ => 0.0,
                },
            };
            write_sample(sample, encoding, out_bytes, &mut offset);
        }
    }
}

/// Encode stereo Cue frames for the secondary WASAPI device in DualDevice mode.
fn encode_stereo_cue_to_bytes(
    frames: &[(f64, f64)],
    out_bytes: &mut [u8],
    channels: usize,
    encoding: SampleEncoding,
) {
    let ch = channels.max(1);
    let mut offset = 0usize;
    for &(l, r) in frames {
        for c in 0..ch {
            let sample = match c {
                0 => l,
                1 => r,
                _ => 0.0,
            };
            write_sample(sample, encoding, out_bytes, &mut offset);
        }
    }
}

/// Handle to live Windows WASAPI stream(s): Master + optional secondary Headphone Cue stream.
pub struct WasapiStreamHandle {
    stop_flag: Arc<AtomicBool>,
    master_join: Option<JoinHandle<()>>,
    cue_join: Option<JoinHandle<()>>,
}

impl WasapiStreamHandle {
    pub fn stop(mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(jh) = self.cue_join.take() {
            let _ = jh.join();
        }
        if let Some(jh) = self.master_join.take() {
            let _ = jh.join();
        }
    }
}

impl Drop for WasapiStreamHandle {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(jh) = self.cue_join.take() {
            let _ = jh.join();
        }
        if let Some(jh) = self.master_join.take() {
            let _ = jh.join();
        }
    }
}

/// Spawn secondary WASAPI Shared stream for Headphone Cue (DualDevice mode) with PI clock-drift resampler.
fn spawn_cue_device_thread(
    cue_device_id: String,
    stop_flag: Arc<AtomicBool>,
    master_sr_atomic: Arc<AtomicU32>,
    ring: Arc<CueRingBuffer>,
) -> Result<(JoinHandle<()>, String), String> {
    let (tx, rx) = crossbeam_channel::bounded::<Result<String, String>>(1);

    let jh = thread::Builder::new()
        .name("deckarr-wasapi-cue".to_string())
        .spawn(move || {
            let _ = initialize_mta();
            let device = match find_device(&cue_device_id) {
                Ok(d) => d,
                Err(e) => {
                    let _ = tx.send(Err(e));
                    return;
                }
            };
            let cue_name = device
                .get_friendlyname()
                .unwrap_or_else(|_| "Headphone Cue Output".to_string());

            let mut audio_client = match device.get_iaudioclient() {
                Ok(c) => c,
                Err(e) => {
                    let _ = tx.send(Err(format!("Cue IAudioClient fout: {e}")));
                    return;
                }
            };
            let (def_period, _) = audio_client.get_periods().unwrap_or((100_000, 30_000));
            let mix_fmt = match audio_client.get_mixformat() {
                Ok(wf) => wf,
                Err(e) => {
                    let _ = tx.send(Err(format!("Cue mixformat fout: {e}")));
                    return;
                }
            };
            if let Err(e) = audio_client.initialize_client(
                &mix_fmt,
                def_period.max(200_000),
                &Direction::Render,
                &ShareMode::Shared,
                true,
            ) {
                let _ = tx.send(Err(format!("Cue Shared init fout: {e}")));
                return;
            }

            let cue_sr = mix_fmt.get_samplespersec().max(8_000);
            let channels = mix_fmt.get_nchannels() as usize;
            let block_align = mix_fmt.get_blockalign() as usize;
            let encoding = SampleEncoding::from_wave_format(&mix_fmt);

            let h_event = match audio_client.set_get_eventhandle() {
                Ok(h) => h,
                Err(e) => {
                    let _ = tx.send(Err(format!("Cue event fout: {e}")));
                    return;
                }
            };
            let render_client = match audio_client.get_audiorenderclient() {
                Ok(rc) => rc,
                Err(e) => {
                    let _ = tx.send(Err(format!("Cue renderclient fout: {e}")));
                    return;
                }
            };

            let buffer_frames = audio_client.get_bufferframecount().unwrap_or(1024) as usize;
            let mut stereo_buf: Vec<(f64, f64)> = vec![(0.0, 0.0); buffer_frames];
            let mut byte_buf: Vec<u8> = vec![0u8; buffer_frames * block_align];
            let _ = render_client.write_to_device(buffer_frames, &byte_buf, None);

            if let Err(e) = audio_client.start_stream() {
                let _ = tx.send(Err(format!("Cue start_stream fout: {e}")));
                return;
            }
            let _ = tx.send(Ok(cue_name));

            // PI clock-drift controller keeping ringbuffer centered around ~30ms fill
            let mut frac_pos = 0.0_f64;
            let mut integral = 0.0_f64;
            let mut smooth_err = 0.0_f64;

            while !stop_flag.load(Ordering::Relaxed) {
                let _ = h_event.wait_for_event(50);
                if stop_flag.load(Ordering::Relaxed) {
                    break;
                }
                let pad = audio_client.get_current_padding().unwrap_or(0) as usize;
                let avail_out = buffer_frames.saturating_sub(pad);
                if avail_out == 0 {
                    continue;
                }
                let n = avail_out.min(buffer_frames);
                let master_sr = master_sr_atomic.load(Ordering::Relaxed).max(8_000) as f64;
                let base_ratio = master_sr / (cue_sr as f64);
                let target_fill = (master_sr * 0.032).clamp(256.0, (CUE_RING_CAP / 3) as f64);
                let mut ring_avail = ring.available();

                // Guard against extreme lag (>180ms) by jumping cleanly closer to target
                if ring_avail > (target_fill as usize * 5).max(4096) {
                    let drop_n = ring_avail.saturating_sub(target_fill as usize);
                    ring.advance_read(drop_n);
                    frac_pos = 0.0;
                    ring_avail = ring.available();
                }

                let raw_err = ((ring_avail as f64) - target_fill) / target_fill.max(1.0);
                smooth_err = smooth_err * 0.92 + raw_err * 0.08;
                integral = (integral + smooth_err * 0.00012).clamp(-0.004, 0.004);
                let trim = (smooth_err * 0.004 + integral).clamp(-0.005, 0.005);
                let step = base_ratio * (1.0 + trim);

                let out_slice = &mut stereo_buf[..n];
                let mut consumed = 0usize;
                for frame in out_slice.iter_mut() {
                    let idx0 = consumed + (frac_pos as usize);
                    if idx0 + 1 < ring_avail {
                        let t = frac_pos - (frac_pos as usize as f64);
                        let (l0, r0) = ring.peek_at(idx0);
                        let (l1, r1) = ring.peek_at(idx0 + 1);
                        let l = (l0 as f64) + ((l1 - l0) as f64) * t;
                        let r = (r0 as f64) + ((r1 - r0) as f64) * t;
                        *frame = (l, r);
                        frac_pos += step;
                        let adv = frac_pos as usize;
                        if adv > 0 {
                            consumed += adv;
                            frac_pos -= adv as f64;
                        }
                    } else {
                        *frame = (0.0, 0.0);
                    }
                }
                if consumed > 0 {
                    ring.advance_read(consumed.min(ring_avail));
                }

                let bytes_len = n * block_align;
                encode_stereo_cue_to_bytes(out_slice, &mut byte_buf[..bytes_len], channels, encoding);
                if render_client
                    .write_to_device(n, &byte_buf[..bytes_len], None)
                    .is_err()
                {
                    thread::sleep(std::time::Duration::from_millis(20));
                }
            }
            let _ = audio_client.stop_stream();
        })
        .map_err(|e| format!("Cue thread fout: {e}"))?;

    match rx.recv() {
        Ok(Ok(name)) => Ok((jh, name)),
        Ok(Err(e)) => {
            let _ = jh.join();
            Err(e)
        }
        Err(_) => {
            let _ = jh.join();
            Err("Cue WASAPI thread gestopt tijdens init".to_string())
        }
    }
}

/// Start an event-driven WASAPI output router (StereoOnly / Quad4ch / DualDevice / SplitMono)
/// that calls `render_cb` to pull `DualBusFrame` audio frames.
pub fn spawn_wasapi_stream<F>(
    device_id: String,
    exclusive_requested: bool,
    preferred_sample_rate: u32,
    routing_requested: RoutingMode,
    cue_device_id: String,
    status_out: Arc<Mutex<OutputStatus>>,
    mut render_cb: F,
) -> Result<WasapiStreamHandle, String>
where
    F: FnMut(u32, &mut [DualBusFrame]) + Send + 'static,
{
    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_clone = Arc::clone(&stop_flag);
    let master_sr_atomic = Arc::new(AtomicU32::new(preferred_sample_rate.max(44_100)));
    let master_sr_for_master = Arc::clone(&master_sr_atomic);

    let want_dual_cue = routing_requested == RoutingMode::DualDevice && !cue_device_id.is_empty();
    let cue_ring: Option<Arc<CueRingBuffer>> = if want_dual_cue {
        Some(Arc::new(CueRingBuffer::new()))
    } else {
        None
    };
    let cue_ring_for_master = cue_ring.clone();

    let (init_tx, init_rx) = crossbeam_channel::bounded::<Result<OutputStatus, String>>(1);
    let status_for_master = Arc::clone(&status_out);

    let master_jh = thread::Builder::new()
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
            let want_4ch = routing_requested == RoutingMode::Quad4ch;

            // 1. Try WASAPI Exclusive if requested (or when 4ch Quad mode is requested and Shared mixformat < 4ch)
            let shared_ch_hint = audio_client
                .get_mixformat()
                .map(|m| m.get_nchannels())
                .unwrap_or(2);
            let try_exclusive = exclusive_requested || (want_4ch && shared_ch_hint < 4);

            if try_exclusive {
                let req_channels: usize = if want_4ch { 4 } else { 2 };
                let ch_mask: Option<u32> = if want_4ch {
                    Some(KSAUDIO_SPEAKER_QUAD)
                } else {
                    None
                };
                let target_sr = preferred_sample_rate.max(44_100) as usize;
                let candidate_rates: Vec<usize> = if target_sr == 48_000 {
                    vec![48_000, 44_100]
                } else {
                    vec![target_sr, 48_000, 44_100]
                };

                let candidates: Vec<(usize, usize, SampleType)> = vec![
                    (32, 24, SampleType::Int),
                    (32, 32, SampleType::Int),
                    (32, 32, SampleType::Float),
                    (24, 24, SampleType::Int),
                    (16, 16, SampleType::Int),
                ];

                'outer: for &sr in &candidate_rates {
                    for &(store_bits, valid_bits, stype) in &candidates {
                        let wf = WaveFormat::new(store_bits, valid_bits, &stype, sr, req_channels, ch_mask);
                        if let Ok(accepted_wf) = audio_client.is_supported_exclusive_with_quirks(&wf) {
                            let raw_period = min_period.max(def_period).max(100_000);
                            let buf_period = audio_client
                                .calculate_aligned_period_near(raw_period, Some(128), &accepted_wf)
                                .unwrap_or(raw_period);
                            if audio_client
                                .initialize_client(
                                    &accepted_wf,
                                    buf_period,
                                    &Direction::Render,
                                    &ShareMode::Exclusive,
                                    false,
                                )
                                .is_ok()
                            {
                                active_format = Some(accepted_wf);
                                exclusive_active = true;
                                break 'outer;
                            }
                            if let Ok(fresh) = device.get_iaudioclient() {
                                audio_client = fresh;
                            }
                        }
                    }
                }

                if !exclusive_active && exclusive_requested {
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
                if let Ok(fresh) = device.get_iaudioclient() {
                    audio_client = fresh;
                }
                let mix_fmt = match audio_client.get_mixformat() {
                    Ok(wf) => wf,
                    Err(e) => {
                        let _ = init_tx.send(Err(format!("Failed to get WASAPI mix format: {e}")));
                        return;
                    }
                };
                if let Err(e) = audio_client.initialize_client(
                    &mix_fmt,
                    def_period.max(200_000),
                    &Direction::Render,
                    &ShareMode::Shared,
                    true,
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
            master_sr_for_master.store(sample_rate, Ordering::Relaxed);

            let effective_routing = if routing_requested == RoutingMode::Quad4ch && channels < 4 {
                warning = Some(
                    "4-kanaals Quad modus vereist een 4-kanaals audio-interface (zoals DDJ-FLX4 in 4ch-modus). Teruggevallen op Stereo — kies Dual-Device of Split-Mono voor koptelefoon Cue."
                        .to_string(),
                );
                RoutingMode::StereoOnly
            } else {
                routing_requested
            };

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
            let routing_suffix = match effective_routing {
                RoutingMode::Quad4ch => " • 4ch Master+Cue",
                RoutingMode::SplitMono => " • Split-Mono Cue",
                RoutingMode::DualDevice => " • Dual-Device Cue",
                RoutingMode::StereoOnly => "",
            };
            let format_label = format!("{mode_str} • {sr_khz:.1} kHz / {fmt_suffix}{routing_suffix}");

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
                channels: channels as u16,
                routing_mode: effective_routing,
                cue_device_name: None,
                cue_active: matches!(effective_routing, RoutingMode::Quad4ch | RoutingMode::SplitMono),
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
            let mut dual_buf: Vec<DualBusFrame> = vec![DualBusFrame::default(); buffer_frames];
            let mut byte_buf: Vec<u8> = vec![0u8; buffer_frames * block_align];

            let _ = render_client.write_to_device(buffer_frames, &byte_buf, None);

            if let Err(e) = audio_client.start_stream() {
                let _ = init_tx.send(Err(format!("Failed to start WASAPI stream: {e}")));
                return;
            }

            *status_for_master.lock() = out_status.clone();
            let _ = init_tx.send(Ok(out_status));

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
                let frames_slice = &mut dual_buf[..n];
                render_cb(sample_rate, frames_slice);

                // Push Headphone Cue frames non-blocking to secondary device if DualDevice is active
                if let Some(ring) = &cue_ring_for_master {
                    ring.push_slice(frames_slice);
                }

                let bytes_len = n * block_align;
                encode_dual_bus_to_bytes(
                    frames_slice,
                    &mut byte_buf[..bytes_len],
                    channels,
                    effective_routing,
                    encoding,
                );

                if render_client
                    .write_to_device(n, &byte_buf[..bytes_len], None)
                    .is_err()
                {
                    thread::sleep(std::time::Duration::from_millis(20));
                }
            }

            let _ = audio_client.stop_stream();
        })
        .map_err(|e| format!("Failed spawning WASAPI thread: {e}"))?;

    match init_rx.recv() {
        Ok(Ok(mut st)) => {
            // Spawn optional secondary Headphone Cue stream for DualDevice mode
            let mut cue_join: Option<JoinHandle<()>> = None;
            if let Some(ring) = cue_ring {
                match spawn_cue_device_thread(
                    cue_device_id,
                    Arc::clone(&stop_flag),
                    Arc::clone(&master_sr_atomic),
                    ring,
                ) {
                    Ok((jh, cue_name)) => {
                        cue_join = Some(jh);
                        st.cue_device_name = Some(cue_name);
                        st.cue_active = true;
                        *status_out.lock() = st;
                    }
                    Err(err) => {
                        st.cue_active = false;
                        st.warning = Some(format!("Headphone Cue-apparaat kon niet worden geopend: {err}"));
                        *status_out.lock() = st;
                    }
                }
            }
            Ok(WasapiStreamHandle {
                stop_flag,
                master_join: Some(master_jh),
                cue_join,
            })
        }
        Ok(Err(e)) => {
            stop_flag.store(true, Ordering::SeqCst);
            let _ = master_jh.join();
            Err(e)
        }
        Err(_) => {
            stop_flag.store(true, Ordering::SeqCst);
            let _ = master_jh.join();
            Err("WASAPI audio thread terminated unexpectedly during init".to_string())
        }
    }
}
