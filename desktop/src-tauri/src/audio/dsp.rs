use std::f64::consts::PI;

pub const EQ_BANDS: [f64; 10] = [
    32.0, 64.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

#[inline]
pub fn db_to_linear(db: f64) -> f64 {
    10.0_f64.powf(db / 20.0)
}

#[inline]
pub fn linear_to_db(lin: f64) -> f32 {
    if lin <= 1e-9 {
        -96.0
    } else {
        (20.0 * lin.log10()) as f32
    }
}

/// 64-bit float stereo biquad filter (Audio EQ Cookbook) for noise-free sub-bass precision.
#[derive(Debug, Clone)]
pub struct StereoBiquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1_l: f64,
    z2_l: f64,
    z1_r: f64,
    z2_r: f64,
    bypass: bool,
}

impl StereoBiquad {
    pub fn new_bypass() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1_l: 0.0,
            z2_l: 0.0,
            z1_r: 0.0,
            z2_r: 0.0,
            bypass: true,
        }
    }

    pub fn reset(&mut self) {
        self.z1_l = 0.0;
        self.z2_l = 0.0;
        self.z1_r = 0.0;
        self.z2_r = 0.0;
    }

    pub fn set_bypass(&mut self) {
        self.bypass = true;
        self.b0 = 1.0;
        self.b1 = 0.0;
        self.b2 = 0.0;
        self.a1 = 0.0;
        self.a2 = 0.0;
    }

    pub fn set_highpass(&mut self, sr: f64, freq: f64, q: f64) {
        if freq <= 21.0 {
            self.set_bypass();
            return;
        }
        let f = freq.clamp(15.0, sr * 0.45);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha;
        self.b0 = ((1.0 + cos_w) * 0.5) / a0;
        self.b1 = -(1.0 + cos_w) / a0;
        self.b2 = ((1.0 + cos_w) * 0.5) / a0;
        self.a1 = (-2.0 * cos_w) / a0;
        self.a2 = (1.0 - alpha) / a0;
        self.bypass = false;
    }

    pub fn set_lowpass(&mut self, sr: f64, freq: f64, q: f64) {
        if freq >= (sr * 0.46).min(21_000.0) {
            self.set_bypass();
            return;
        }
        let f = freq.clamp(40.0, sr * 0.45);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha;
        self.b0 = ((1.0 - cos_w) * 0.5) / a0;
        self.b1 = (1.0 - cos_w) / a0;
        self.b2 = ((1.0 - cos_w) * 0.5) / a0;
        self.a1 = (-2.0 * cos_w) / a0;
        self.a2 = (1.0 - alpha) / a0;
        self.bypass = false;
    }

    pub fn set_peaking(&mut self, sr: f64, freq: f64, q: f64, gain_db: f64) {
        if gain_db.abs() < 0.02 {
            self.set_bypass();
            return;
        }
        let f = freq.clamp(20.0, sr * 0.45);
        let a = 10.0_f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha / a;
        self.b0 = (1.0 + alpha * a) / a0;
        self.b1 = (-2.0 * cos_w) / a0;
        self.b2 = (1.0 - alpha * a) / a0;
        self.a1 = (-2.0 * cos_w) / a0;
        self.a2 = (1.0 - alpha / a) / a0;
        self.bypass = false;
    }

    pub fn set_lowshelf(&mut self, sr: f64, freq: f64, gain_db: f64) {
        if gain_db.abs() < 0.02 {
            self.set_bypass();
            return;
        }
        let f = freq.clamp(20.0, sr * 0.45);
        let a = 10.0_f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / 2.0 * ((a + 1.0 / a) * (1.0 / 0.9 - 1.0) + 2.0).max(0.01).sqrt();
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
        let a0 = (a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha;
        self.b0 = (a * ((a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha)) / a0;
        self.b1 = (2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w)) / a0;
        self.b2 = (a * ((a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha)) / a0;
        self.a1 = (-2.0 * ((a - 1.0) + (a + 1.0) * cos_w)) / a0;
        self.a2 = ((a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha) / a0;
        self.bypass = false;
    }

    pub fn set_highshelf(&mut self, sr: f64, freq: f64, gain_db: f64) {
        if gain_db.abs() < 0.02 {
            self.set_bypass();
            return;
        }
        let f = freq.clamp(20.0, sr * 0.45);
        let a = 10.0_f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / 2.0 * ((a + 1.0 / a) * (1.0 / 0.9 - 1.0) + 2.0).max(0.01).sqrt();
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
        let a0 = (a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha;
        self.b0 = (a * ((a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha)) / a0;
        self.b1 = (-2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w)) / a0;
        self.b2 = (a * ((a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha)) / a0;
        self.a1 = (2.0 * ((a - 1.0) - (a + 1.0) * cos_w)) / a0;
        self.a2 = ((a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha) / a0;
        self.bypass = false;
    }

    #[inline]
    pub fn process(&mut self, l: f64, r: f64) -> (f64, f64) {
        if self.bypass {
            return (l, r);
        }
        // Transposed Direct Form II (excellent numerical stability in f64)
        let out_l = self.b0 * l + self.z1_l;
        self.z1_l = self.b1 * l - self.a1 * out_l + self.z2_l;
        self.z2_l = self.b2 * l - self.a2 * out_l;

        let out_r = self.b0 * r + self.z1_r;
        self.z1_r = self.b1 * r - self.a1 * out_r + self.z2_r;
        self.z2_r = self.b2 * r - self.a2 * out_r;

        (out_l, out_r)
    }
}

/// Per-deck DJ Channel Strip (Isolator Low-Cut, 3-band EQ, Pioneer DJM HPF & LPF, Trim + PFL tap)
pub struct DeckStripDsp {
    pub low_cut: StereoBiquad,
    pub low_shelf: StereoBiquad,
    pub mid_peak: StereoBiquad,
    pub high_shelf: StereoBiquad,
    pub hpf: StereoBiquad,
    pub lpf: StereoBiquad,
    pub rg_gain: f64,
    pub trim_gain: f64,
    pub xfade_gain: f64,
    pub echo_send: f64,
    pub reverb_send: f64,
}

impl DeckStripDsp {
    pub fn new() -> Self {
        Self {
            low_cut: StereoBiquad::new_bypass(),
            low_shelf: StereoBiquad::new_bypass(),
            mid_peak: StereoBiquad::new_bypass(),
            high_shelf: StereoBiquad::new_bypass(),
            hpf: StereoBiquad::new_bypass(),
            lpf: StereoBiquad::new_bypass(),
            rg_gain: 1.0,
            trim_gain: 1.0,
            xfade_gain: 1.0,
            echo_send: 0.0,
            reverb_send: 0.0,
        }
    }

    pub fn reset_neutral(&mut self, xfade_gain: f64) {
        self.low_cut.set_bypass();
        self.low_cut.reset();
        self.low_shelf.set_bypass();
        self.low_shelf.reset();
        self.mid_peak.set_bypass();
        self.mid_peak.reset();
        self.high_shelf.set_bypass();
        self.high_shelf.reset();
        self.hpf.set_bypass();
        self.hpf.reset();
        self.lpf.set_bypass();
        self.lpf.reset();
        self.trim_gain = 1.0;
        self.xfade_gain = xfade_gain;
        self.echo_send = 0.0;
        self.reverb_send = 0.0;
    }

    /// Returns (dry_post_fader, pfl_pre_fader, echo_send, reverb_send)
    #[inline]
    pub fn process(&mut self, l: f64, r: f64) -> ((f64, f64), (f64, f64), (f64, f64), (f64, f64)) {
        let (l, r) = self.low_cut.process(l, r);
        let (l, r) = self.low_shelf.process(l, r);
        let (l, r) = self.mid_peak.process(l, r);
        let (l, r) = self.high_shelf.process(l, r);
        let (l, r) = self.hpf.process(l, r);
        let (l, r) = self.lpf.process(l, r);

        let pre_scale = self.rg_gain * self.trim_gain;
        let pfl_l = l * pre_scale;
        let pfl_r = r * pre_scale;

        let dry = (pfl_l * self.xfade_gain, pfl_r * self.xfade_gain);
        let pfl = (pfl_l, pfl_r);
        let echo = (pfl_l * self.echo_send, pfl_r * self.echo_send);
        let rev = (pfl_l * self.reverb_send, pfl_r * self.reverb_send);
        (dry, pfl, echo, rev)
    }
}

/// Shared Pioneer DJM 3/4-Beat Tempo-Synced Stereo Echo Bus
pub struct StereoEchoBus {
    buf_l: Vec<f64>,
    buf_r: Vec<f64>,
    write_pos: usize,
    delay_samples: usize,
    pub feedback: f64,
    pub out_gain: f64,
    tone_hp: StereoBiquad,
    tone_lp: StereoBiquad,
    sample_rate: f64,
}

impl StereoEchoBus {
    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000) as f64;
        let max_len = (sr * 2.5) as usize + 16;
        let mut tone_hp = StereoBiquad::new_bypass();
        let mut tone_lp = StereoBiquad::new_bypass();
        tone_hp.set_highpass(sr, 320.0, 0.707);
        tone_lp.set_lowpass(sr, 5200.0, 0.707);
        Self {
            buf_l: vec![0.0; max_len],
            buf_r: vec![0.0; max_len],
            write_pos: 0,
            delay_samples: (sr * 0.34) as usize,
            feedback: 0.0,
            out_gain: 0.56,
            tone_hp,
            tone_lp,
            sample_rate: sr,
        }
    }

    pub fn set_delay_sec(&mut self, sec: f64) {
        let clamped = sec.clamp(0.12, 2.2);
        self.delay_samples = ((clamped * self.sample_rate) as usize).min(self.buf_l.len() - 2);
    }

    pub fn clear(&mut self) {
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.feedback = 0.0;
        self.tone_hp.reset();
        self.tone_lp.reset();
    }

    #[inline]
    pub fn process(&mut self, in_l: f64, in_r: f64) -> (f64, f64) {
        if self.feedback <= 1e-5 && in_l.abs() < 1e-7 && in_r.abs() < 1e-7 {
            let len = self.buf_l.len();
            let read_pos = (self.write_pos + len - self.delay_samples) % len;
            let dl = self.buf_l[read_pos];
            let dr = self.buf_r[read_pos];
            if dl.abs() < 1e-7 && dr.abs() < 1e-7 {
                return (0.0, 0.0);
            }
        }
        let len = self.buf_l.len();
        let read_pos = (self.write_pos + len - self.delay_samples) % len;
        let delayed_l = self.buf_l[read_pos];
        let delayed_r = self.buf_r[read_pos];

        let (flt_l, flt_r) = self.tone_hp.process(delayed_l, delayed_r);
        let (flt_l, flt_r) = self.tone_lp.process(flt_l, flt_r);

        self.buf_l[self.write_pos] = in_l + flt_l * self.feedback;
        self.buf_r[self.write_pos] = in_r + flt_r * self.feedback;
        self.write_pos = (self.write_pos + 1) % len;

        (flt_l * self.out_gain, flt_r * self.out_gain)
    }
}

/// Warm Stereo Hall Reverb (Schroeder/Freeverb comb + allpass topology) for Breakdown Wash
struct CombFilter {
    buf: Vec<f64>,
    idx: usize,
    lp: f64,
    feedback: f64,
    damp: f64,
}

impl CombFilter {
    fn new(len: usize, feedback: f64, damp: f64) -> Self {
        Self {
            buf: vec![0.0; len.max(16)],
            idx: 0,
            lp: 0.0,
            feedback,
            damp,
        }
    }
    #[inline]
    fn process(&mut self, input: f64) -> f64 {
        let out = self.buf[self.idx];
        self.lp = out * (1.0 - self.damp) + self.lp * self.damp;
        self.buf[self.idx] = input + self.lp * self.feedback;
        self.idx = (self.idx + 1) % self.buf.len();
        out
    }
    fn clear(&mut self) {
        self.buf.fill(0.0);
        self.lp = 0.0;
    }
}

struct AllPassFilter {
    buf: Vec<f64>,
    idx: usize,
}

impl AllPassFilter {
    fn new(len: usize) -> Self {
        Self {
            buf: vec![0.0; len.max(8)],
            idx: 0,
        }
    }
    #[inline]
    fn process(&mut self, input: f64) -> f64 {
        let buf_out = self.buf[self.idx];
        let out = -input + buf_out;
        self.buf[self.idx] = input + buf_out * 0.5;
        self.idx = (self.idx + 1) % self.buf.len();
        out
    }
    fn clear(&mut self) {
        self.buf.fill(0.0);
    }
}

pub struct StereoReverbBus {
    combs_l: [CombFilter; 4],
    combs_r: [CombFilter; 4],
    ap_l: [AllPassFilter; 2],
    ap_r: [AllPassFilter; 2],
    tone_hp: StereoBiquad,
    out_gain: f64,
    tail_energy: f64,
}

impl StereoReverbBus {
    pub fn new(sample_rate: u32) -> Self {
        let scale = (sample_rate.max(8_000) as f64) / 44_100.0;
        let s = |n: usize| ((n as f64) * scale).round() as usize;
        let mut tone_hp = StereoBiquad::new_bypass();
        tone_hp.set_highpass(sample_rate as f64, 280.0, 0.707);
        Self {
            combs_l: [
                CombFilter::new(s(1116), 0.84, 0.28),
                CombFilter::new(s(1188), 0.84, 0.28),
                CombFilter::new(s(1277), 0.84, 0.28),
                CombFilter::new(s(1356), 0.84, 0.28),
            ],
            combs_r: [
                CombFilter::new(s(1116 + 23), 0.84, 0.28),
                CombFilter::new(s(1188 + 23), 0.84, 0.28),
                CombFilter::new(s(1277 + 23), 0.84, 0.28),
                CombFilter::new(s(1356 + 23), 0.84, 0.28),
            ],
            ap_l: [AllPassFilter::new(s(556)), AllPassFilter::new(s(441))],
            ap_r: [AllPassFilter::new(s(556 + 23)), AllPassFilter::new(s(441 + 23))],
            tone_hp,
            out_gain: 0.22,
            tail_energy: 0.0,
        }
    }

    pub fn clear(&mut self) {
        for c in &mut self.combs_l {
            c.clear();
        }
        for c in &mut self.combs_r {
            c.clear();
        }
        for a in &mut self.ap_l {
            a.clear();
        }
        for a in &mut self.ap_r {
            a.clear();
        }
        self.tone_hp.reset();
        self.tail_energy = 0.0;
    }

    #[inline]
    pub fn process(&mut self, in_l: f64, in_r: f64) -> (f64, f64) {
        let inp_mag = in_l.abs() + in_r.abs();
        self.tail_energy = self.tail_energy * 0.9997 + inp_mag;
        if self.tail_energy < 1e-6 {
            return (0.0, 0.0);
        }
        let mono = (in_l + in_r) * 0.5;
        let mut out_l = 0.0;
        let mut out_r = 0.0;
        for c in &mut self.combs_l {
            out_l += c.process(mono);
        }
        for c in &mut self.combs_r {
            out_r += c.process(mono);
        }
        for a in &mut self.ap_l {
            out_l = a.process(out_l);
        }
        for a in &mut self.ap_r {
            out_r = a.process(out_r);
        }
        let (out_l, out_r) = self.tone_hp.process(out_l, out_r);
        (out_l * self.out_gain, out_r * self.out_gain)
    }
}

/// Bauer-style Headphone Stereo Crossfeed (280 us interaural delay + 700 Hz LPF bleed)
pub struct BauerCrossfeed {
    delay_l: Vec<f64>,
    delay_r: Vec<f64>,
    pos: usize,
    lp_l: StereoBiquad,
    lp_r: StereoBiquad,
    pub enabled: bool,
}

impl BauerCrossfeed {
    pub fn new(sample_rate: u32) -> Self {
        let delay_samples = ((sample_rate as f64) * 0.00028).round().max(1.0) as usize;
        let mut lp_l = StereoBiquad::new_bypass();
        let mut lp_r = StereoBiquad::new_bypass();
        lp_l.set_lowpass(sample_rate as f64, 700.0, 0.707);
        lp_r.set_lowpass(sample_rate as f64, 700.0, 0.707);
        Self {
            delay_l: vec![0.0; delay_samples],
            delay_r: vec![0.0; delay_samples],
            pos: 0,
            lp_l,
            lp_r,
            enabled: false,
        }
    }

    #[inline]
    pub fn process(&mut self, l: f64, r: f64) -> (f64, f64) {
        if !self.enabled {
            return (l, r);
        }
        let (flt_l, _) = self.lp_l.process(l, 0.0);
        let (_, flt_r) = self.lp_r.process(0.0, r);

        let bleed_l_to_r = self.delay_l[self.pos] * 0.28;
        let bleed_r_to_l = self.delay_r[self.pos] * 0.28;
        self.delay_l[self.pos] = flt_l;
        self.delay_r[self.pos] = flt_r;
        self.pos = (self.pos + 1) % self.delay_l.len();

        ((l + bleed_r_to_l) * 0.85, (r + bleed_l_to_r) * 0.85)
    }
}

/// 5 ms Lookahead True-Peak Brickwall Limiter (-0.3 dBTP ceiling).
/// 100% transparent below threshold; guarantees zero digital clipping even on simultaneous kicks.
pub struct TruePeakLimiter {
    delay_l: Vec<f64>,
    delay_r: Vec<f64>,
    pos: usize,
    prev_l: [f64; 3],
    prev_r: [f64; 3],
    gain: f64,
    ceiling: f64,
    attack_coeff: f64,
    release_coeff: f64,
    pub last_gr_db: f32,
}

impl TruePeakLimiter {
    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000) as f64;
        let lookahead = ((sr * 0.005).round() as usize).max(16); // 5 ms lookahead
        Self {
            delay_l: vec![0.0; lookahead],
            delay_r: vec![0.0; lookahead],
            pos: 0,
            prev_l: [0.0; 3],
            prev_r: [0.0; 3],
            gain: 1.0,
            ceiling: db_to_linear(-0.3), // 0.96605 (-0.3 dBTP)
            attack_coeff: (-1.0 / (sr * 0.002)).exp(),
            release_coeff: (-1.0 / (sr * 0.075)).exp(),
            last_gr_db: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.delay_l.fill(0.0);
        self.delay_r.fill(0.0);
        self.prev_l = [0.0; 3];
        self.prev_r = [0.0; 3];
        self.gain = 1.0;
        self.last_gr_db = 0.0;
    }

    /// Estimate 4x inter-sample True-Peak using midpoint Catmull-Rom interpolation
    #[inline]
    fn true_peak_4x(prev: &mut [f64; 3], x: f64) -> f64 {
        let y0 = prev[0];
        let y1 = prev[1];
        let y2 = prev[2];
        let y3 = x;
        prev[0] = y1;
        prev[1] = y2;
        prev[2] = y3;

        let mid = 0.5625 * (y1 + y2) - 0.0625 * (y0 + y3);
        let q1 = (-0.0703125 * y0) + (0.8671875 * y1) + (0.2265625 * y2) - (0.0234375 * y3);
        let q3 = (-0.0234375 * y0) + (0.2265625 * y1) + (0.8671875 * y2) - (0.0703125 * y3);

        y2.abs().max(x.abs()).max(mid.abs()).max(q1.abs()).max(q3.abs())
    }

    #[inline]
    pub fn process(&mut self, in_l: f64, in_r: f64) -> (f64, f64) {
        let tp_l = Self::true_peak_4x(&mut self.prev_l, in_l);
        let tp_r = Self::true_peak_4x(&mut self.prev_r, in_r);
        let peak = tp_l.max(tp_r);

        let target_gain = if peak > self.ceiling {
            self.ceiling / peak
        } else {
            1.0
        };

        if target_gain < self.gain {
            self.gain = target_gain + self.attack_coeff * (self.gain - target_gain);
        } else {
            self.gain = target_gain + self.release_coeff * (self.gain - target_gain);
        }

        let dl = self.delay_l[self.pos];
        let dr = self.delay_r[self.pos];
        self.delay_l[self.pos] = in_l;
        self.delay_r[self.pos] = in_r;
        self.pos = (self.pos + 1) % self.delay_l.len();

        let mut out_l = dl * self.gain;
        let mut out_r = dr * self.gain;

        // Safety micro-ceiling soft-clip so even a sudden step transient can never exceed -0.3 dBFS
        let c = self.ceiling;
        if out_l.abs() > c {
            out_l = out_l.signum() * (c * (out_l.abs() / c).tanh().max(0.99));
        }
        if out_r.abs() > c {
            out_r = out_r.signum() * (c * (out_r.abs() / c).tanh().max(0.99));
        }

        self.last_gr_db = if self.gain < 0.999 {
            linear_to_db(self.gain)
        } else {
            0.0
        };

        (out_l, out_r)
    }
}

/// Complete Master DSP Rack (10-Band EQ + Auto-Headroom + Bauer Crossfeed + 5 ms Lookahead True-Peak Limiter)
pub struct MasterDsp {
    pub sample_rate: u32,
    pub master_trim: f64,
    pub preamp_gain: f64,
    pub eq: Vec<StereoBiquad>,
    pub crossfeed: BauerCrossfeed,
    pub limiter: TruePeakLimiter,
    pub echo: StereoEchoBus,
    pub reverb: StereoReverbBus,
}

impl MasterDsp {
    pub fn new(sample_rate: u32) -> Self {
        let eq = (0..10).map(|_| StereoBiquad::new_bypass()).collect();
        Self {
            sample_rate,
            master_trim: db_to_linear(-1.2),
            preamp_gain: 1.0,
            eq,
            crossfeed: BauerCrossfeed::new(sample_rate),
            limiter: TruePeakLimiter::new(sample_rate),
            echo: StereoEchoBus::new(sample_rate),
            reverb: StereoReverbBus::new(sample_rate),
        }
    }

    pub fn apply_eq_and_dsp(
        &mut self,
        preamp_db: f64,
        eq_gains: &[f64; 10],
        crossfeed: bool,
        is_direct_single: bool,
    ) {
        let sr = self.sample_rate as f64;
        self.master_trim = if is_direct_single {
            1.0
        } else {
            db_to_linear(-1.2)
        };

        let max_boost = eq_gains
            .iter()
            .copied()
            .fold(0.0_f64, |acc, g| acc.max(g));
        let effective_preamp = preamp_db.min(-(max_boost * 0.65));
        self.preamp_gain = db_to_linear(effective_preamp);

        for (i, &freq) in EQ_BANDS.iter().enumerate() {
            let g = eq_gains[i].clamp(-12.0, 12.0);
            if i == 0 {
                self.eq[i].set_lowshelf(sr, freq, g);
            } else if i == EQ_BANDS.len() - 1 {
                self.eq[i].set_highshelf(sr, freq, g);
            } else {
                self.eq[i].set_peaking(sr, freq, 1.4, g);
            }
        }
        self.crossfeed.enabled = crossfeed;
    }

    #[inline]
    pub fn process(&mut self, sum_l: f64, sum_r: f64, bypass_dsp: bool) -> (f64, f64) {
        if bypass_dsp {
            self.limiter.last_gr_db = 0.0;
            return (sum_l, sum_r);
        }

        let mut l = sum_l * self.master_trim * self.preamp_gain;
        let mut r = sum_r * self.master_trim * self.preamp_gain;

        for band in &mut self.eq {
            let (nl, nr) = band.process(l, r);
            l = nl;
            r = nr;
        }

        let (l, r) = self.crossfeed.process(l, r);
        self.limiter.process(l, r)
    }
}
