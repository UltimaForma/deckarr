use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::audio::TrackMeta;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct CacheSettings {
    pub enabled: bool,
    pub keep_played: bool,
    pub max_gb: f64,
    pub offline_mode: bool,
}

impl Default for CacheSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            keep_played: true,
            max_gb: 20.0,
            offline_mode: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct CachedTrackEntry {
    pub file_path: String,
    pub local_file: String,
    pub size_bytes: u64,
    pub pinned: bool,
    pub pin_groups: Vec<String>,
    pub last_played_ts: u64,
    pub added_ts: u64,
    pub has_analysis: bool,
    pub meta: TrackMeta,
}

impl Default for CachedTrackEntry {
    fn default() -> Self {
        Self {
            file_path: String::new(),
            local_file: String::new(),
            size_bytes: 0,
            pinned: false,
            pin_groups: Vec::new(),
            last_played_ts: 0,
            added_ts: 0,
            has_analysis: false,
            meta: TrackMeta::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct PinnedCollection {
    pub id: String,
    pub kind: String, // crate | album | djset
    pub name: String,
    pub track_paths: Vec<String>,
    pub created_ts: u64,
}

impl Default for PinnedCollection {
    fn default() -> Self {
        Self {
            id: String::new(),
            kind: "crate".to_string(),
            name: String::new(),
            track_paths: Vec::new(),
            created_ts: 0,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct CacheIndex {
    settings: CacheSettings,
    entries: HashMap<String, CachedTrackEntry>,
    collections: Vec<PinnedCollection>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PinJobStatus {
    pub running: bool,
    pub collection_id: String,
    pub collection_name: String,
    pub total: usize,
    pub done: usize,
    pub skipped: usize,
    pub failed: usize,
    pub bytes_downloaded: u64,
    pub current_track: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CacheOverview {
    pub cache_dir: String,
    pub settings: CacheSettings,
    pub total_tracks: usize,
    pub pinned_tracks: usize,
    pub auto_cached_tracks: usize,
    pub total_bytes: u64,
    pub pinned_bytes: u64,
    pub auto_bytes: u64,
    pub max_bytes: u64,
    pub collections: Vec<PinnedCollection>,
    pub tracks: Vec<CachedTrackEntry>,
    pub pin_job: PinJobStatus,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PinTrackSpec {
    pub url: String,
    pub analysis_url: Option<String>,
    pub meta: TrackMeta,
}

fn now_ts() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Deterministic FNV-1a 64-bit hash (zero extra crate dependencies) for safe cache filenames.
fn stable_key_hash(key: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in key.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let mut h2: u64 = 0x8422_2325_cbf2_9ce4;
    for b in key.as_bytes().iter().rev() {
        h2 ^= *b as u64;
        h2 = h2.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}{h2:016x}")
}

fn safe_audio_ext(file_path: &str) -> String {
    let raw = file_path.rsplit('.').next().unwrap_or("bin").to_ascii_lowercase();
    if raw.len() <= 5 && raw.chars().all(|c| c.is_ascii_alphanumeric()) {
        raw
    } else {
        "bin".to_string()
    }
}

pub struct OfflineCacheManager {
    base_dir: PathBuf,
    files_dir: PathBuf,
    analysis_dir: PathBuf,
    index_path: PathBuf,
    index: Mutex<CacheIndex>,
    pin_job: Mutex<PinJobStatus>,
    pin_cancel: Arc<AtomicBool>,
}

impl OfflineCacheManager {
    pub fn new() -> Arc<Self> {
        let base_dir = std::env::var_os("LOCALAPPDATA")
            .or_else(|| std::env::var_os("APPDATA"))
            .map(PathBuf::from)
            .map(|d| d.join("Deckarr").join("OfflineCache"))
            .unwrap_or_else(|| std::env::temp_dir().join("DeckarrOfflineCache"));
        Self::at_dir(base_dir)
    }

    pub fn at_dir(base_dir: PathBuf) -> Arc<Self> {
        let files_dir = base_dir.join("files");
        let analysis_dir = base_dir.join("analysis");
        let index_path = base_dir.join("index.json");
        let _ = fs::create_dir_all(&files_dir);
        let _ = fs::create_dir_all(&analysis_dir);

        let mut loaded: CacheIndex = fs::read_to_string(&index_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();

        // Prune index entries whose local files were externally removed
        loaded.entries.retain(|_, e| Path::new(&e.local_file).exists());

        Arc::new(Self {
            base_dir,
            files_dir,
            analysis_dir,
            index_path,
            index: Mutex::new(loaded),
            pin_job: Mutex::new(PinJobStatus::default()),
            pin_cancel: Arc::new(AtomicBool::new(false)),
        })
    }

    fn persist_index_locked(&self, idx: &CacheIndex) {
        if let Ok(json) = serde_json::to_string_pretty(idx) {
            let tmp = self.index_path.with_extension("json.tmp");
            if fs::write(&tmp, &json).is_ok() {
                let _ = fs::rename(&tmp, &self.index_path);
            } else {
                let _ = fs::write(&self.index_path, &json);
            }
        }
    }

    pub fn get_settings(&self) -> CacheSettings {
        self.index.lock().settings.clone()
    }

    pub fn update_settings(&self, mut next: CacheSettings) -> CacheOverview {
        next.max_gb = next.max_gb.clamp(1.0, 250.0);
        {
            let mut idx = self.index.lock();
            idx.settings = next;
            self.enforce_budget_locked(&mut idx);
            self.persist_index_locked(&idx);
        }
        self.overview()
    }

    pub fn is_cached(&self, file_path: &str) -> bool {
        if file_path.is_empty() {
            return false;
        }
        let idx = self.index.lock();
        idx.entries
            .get(file_path)
            .map(|e| Path::new(&e.local_file).exists())
            .unwrap_or(false)
    }

    /// Return cached raw audio bytes if available locally and touch `last_played_ts`.
    pub fn read_cached_audio(&self, file_path: &str) -> Option<Vec<u8>> {
        if file_path.is_empty() {
            return None;
        }
        let local_path = {
            let mut idx = self.index.lock();
            if !idx.settings.enabled {
                return None;
            }
            let entry = idx.entries.get_mut(file_path)?;
            if !Path::new(&entry.local_file).exists() {
                return None;
            }
            entry.last_played_ts = now_ts();
            let p = entry.local_file.clone();
            self.persist_index_locked(&idx);
            p
        };
        fs::read(&local_path).ok()
    }

    /// Store freshly downloaded audio bytes in the Smart Cache (auto-cached or pinned) and enforce GB budget.
    pub fn store_audio(
        &self,
        meta: &TrackMeta,
        bytes: &[u8],
        pin_group: Option<&str>,
    ) -> Result<PathBuf, String> {
        if meta.file_path.is_empty() || bytes.is_empty() {
            return Err("Leeg bestand of pad.".to_string());
        }
        let hash = stable_key_hash(&meta.file_path);
        let ext = safe_audio_ext(&meta.file_path);
        let dest = self.files_dir.join(format!("{hash}.{ext}"));

        // Atomic write so interrupted writes never corrupt cached audio
        let tmp = self.files_dir.join(format!("{hash}.{ext}.part"));
        fs::write(&tmp, bytes).map_err(|e| format!("Cache schrijf-fout: {e}"))?;
        fs::rename(&tmp, &dest).map_err(|e| format!("Cache rename-fout: {e}"))?;

        let ts = now_ts();
        let size = bytes.len() as u64;
        let has_ana = self.analysis_file_path(&meta.file_path).exists();

        {
            let mut idx = self.index.lock();
            let entry = idx
                .entries
                .entry(meta.file_path.clone())
                .or_insert_with(|| CachedTrackEntry {
                    file_path: meta.file_path.clone(),
                    local_file: dest.to_string_lossy().to_string(),
                    size_bytes: size,
                    pinned: false,
                    pin_groups: Vec::new(),
                    last_played_ts: ts,
                    added_ts: ts,
                    has_analysis: has_ana,
                    meta: meta.clone(),
                });
            entry.local_file = dest.to_string_lossy().to_string();
            entry.size_bytes = size;
            entry.last_played_ts = ts;
            entry.has_analysis = has_ana;
            entry.meta = merge_richer_meta(&entry.meta, meta);
            if let Some(grp) = pin_group {
                entry.pinned = true;
                if !entry.pin_groups.iter().any(|g| g == grp) {
                    entry.pin_groups.push(grp.to_string());
                }
            }
            self.enforce_budget_locked(&mut idx);
            self.persist_index_locked(&idx);
        }

        Ok(dest)
    }

    /// Store audio only if "Keep Played Music" auto-caching is enabled.
    pub fn store_played_if_enabled(&self, meta: &TrackMeta, bytes: &[u8]) {
        let should = {
            let idx = self.index.lock();
            idx.settings.enabled && idx.settings.keep_played
        };
        if should {
            let _ = self.store_audio(meta, bytes, None);
        }
    }

    pub fn update_cached_meta(&self, meta: &TrackMeta) {
        if meta.file_path.is_empty() {
            return;
        }
        let mut idx = self.index.lock();
        if let Some(entry) = idx.entries.get_mut(&meta.file_path) {
            entry.meta = merge_richer_meta(&entry.meta, meta);
            self.persist_index_locked(&idx);
        }
    }

    fn analysis_file_path(&self, file_path: &str) -> PathBuf {
        let hash = stable_key_hash(file_path);
        self.analysis_dir.join(format!("{hash}.json"))
    }

    pub fn save_analysis_json(&self, file_path: &str, analysis: &Value) {
        if file_path.is_empty() {
            return;
        }
        let dest = self.analysis_file_path(file_path);
        if let Ok(text) = serde_json::to_string(analysis) {
            if fs::write(&dest, text).is_ok() {
                let mut idx = self.index.lock();
                if let Some(entry) = idx.entries.get_mut(file_path) {
                    entry.has_analysis = true;
                    self.persist_index_locked(&idx);
                }
            }
        }
    }

    pub fn load_analysis_json(&self, file_path: &str) -> Option<Value> {
        if file_path.is_empty() {
            return None;
        }
        let dest = self.analysis_file_path(file_path);
        let text = fs::read_to_string(&dest).ok()?;
        serde_json::from_str(&text).ok()
    }

    pub fn set_track_pinned(&self, file_path: &str, pinned: bool) -> CacheOverview {
        {
            let mut idx = self.index.lock();
            if let Some(entry) = idx.entries.get_mut(file_path) {
                entry.pinned = pinned;
                if pinned {
                    if !entry.pin_groups.iter().any(|g| g == "manual") {
                        entry.pin_groups.push("manual".to_string());
                    }
                } else {
                    entry.pin_groups.clear();
                }
                self.enforce_budget_locked(&mut idx);
                self.persist_index_locked(&idx);
            }
        }
        self.overview()
    }

    pub fn unpin_collection(&self, collection_id: &str, delete_unpinned_files: bool) -> CacheOverview {
        {
            let mut idx = self.index.lock();
            idx.collections.retain(|c| c.id != collection_id);
            let mut to_remove: Vec<String> = Vec::new();
            for (fp, entry) in idx.entries.iter_mut() {
                entry.pin_groups.retain(|g| g != collection_id);
                if entry.pin_groups.is_empty() {
                    entry.pinned = false;
                    if delete_unpinned_files {
                        to_remove.push(fp.clone());
                    }
                }
            }
            for fp in to_remove {
                if let Some(rem) = idx.entries.remove(&fp) {
                    let _ = fs::remove_file(&rem.local_file);
                    let _ = fs::remove_file(self.analysis_file_path(&fp));
                }
            }
            self.enforce_budget_locked(&mut idx);
            self.persist_index_locked(&idx);
        }
        self.overview()
    }

    pub fn clear_cache(&self, include_pinned: bool) -> CacheOverview {
        {
            let mut idx = self.index.lock();
            let keys: Vec<String> = idx
                .entries
                .iter()
                .filter(|(_, e)| include_pinned || !e.pinned)
                .map(|(k, _)| k.clone())
                .collect();
            for k in keys {
                if let Some(rem) = idx.entries.remove(&k) {
                    let _ = fs::remove_file(&rem.local_file);
                    let _ = fs::remove_file(self.analysis_file_path(&k));
                }
            }
            if include_pinned {
                idx.collections.clear();
            }
            self.persist_index_locked(&idx);
        }
        self.overview()
    }

    pub fn cancel_pin_job(&self) {
        self.pin_cancel.store(true, Ordering::SeqCst);
    }

    /// Background batch pin for an entire Smart Crate, Album, or DJ Set.
    pub fn start_pin_collection(
        self: &Arc<Self>,
        collection_id: String,
        kind: String,
        name: String,
        tracks: Vec<PinTrackSpec>,
    ) -> Result<PinJobStatus, String> {
        if tracks.is_empty() {
            return Err("Geen tracks om offline vast te zetten.".to_string());
        }
        {
            let pj = self.pin_job.lock();
            if pj.running {
                return Err(format!("Offline download '{}' loopt al.", pj.collection_name));
            }
        }

        self.pin_cancel.store(false, Ordering::SeqCst);
        let init_status = PinJobStatus {
            running: true,
            collection_id: collection_id.clone(),
            collection_name: name.clone(),
            total: tracks.len(),
            done: 0,
            skipped: 0,
            failed: 0,
            bytes_downloaded: 0,
            current_track: String::new(),
        };
        *self.pin_job.lock() = init_status.clone();

        // Register collection immediately in index
        {
            let mut idx = self.index.lock();
            idx.collections.retain(|c| c.id != collection_id);
            idx.collections.push(PinnedCollection {
                id: collection_id.clone(),
                kind,
                name: name.clone(),
                track_paths: tracks.iter().map(|t| t.meta.file_path.clone()).collect(),
                created_ts: now_ts(),
            });
            self.persist_index_locked(&idx);
        }

        let mgr = Arc::clone(self);
        thread::Builder::new()
            .name("deckarr-offline-pin".to_string())
            .spawn(move || {
                let client = match reqwest::blocking::Client::builder()
                    .connect_timeout(Duration::from_secs(10))
                    .timeout(Duration::from_secs(180))
                    .build()
                {
                    Ok(c) => c,
                    Err(_) => {
                        mgr.pin_job.lock().running = false;
                        return;
                    }
                };

                for spec in tracks {
                    if mgr.pin_cancel.load(Ordering::SeqCst) {
                        break;
                    }
                    {
                        mgr.pin_job.lock().current_track = spec.meta.label.clone();
                    }

                    // 1. Download & cache analysis JSON if not cached yet
                    if let Some(ref ana_url) = spec.analysis_url {
                        if !mgr.analysis_file_path(&spec.meta.file_path).exists() {
                            if let Ok(resp) = client.get(ana_url).send() {
                                if resp.status().is_success() {
                                    if let Ok(val) = resp.json::<Value>() {
                                        mgr.save_analysis_json(&spec.meta.file_path, &val);
                                    }
                                }
                            }
                        }
                    }

                    // 2. Skip audio download if already cached locally — just tag pin_group!
                    if mgr.is_cached(&spec.meta.file_path) {
                        {
                            let mut idx = mgr.index.lock();
                            if let Some(entry) = idx.entries.get_mut(&spec.meta.file_path) {
                                entry.pinned = true;
                                if !entry.pin_groups.iter().any(|g| g == &collection_id) {
                                    entry.pin_groups.push(collection_id.clone());
                                }
                                entry.meta = merge_richer_meta(&entry.meta, &spec.meta);
                                mgr.persist_index_locked(&idx);
                            }
                        }
                        let mut pj = mgr.pin_job.lock();
                        pj.done += 1;
                        pj.skipped += 1;
                        continue;
                    }

                    // 3. Download audio bytes & store pinned
                    let dl_ok = match client.get(&spec.url).send() {
                        Ok(resp) if resp.status().is_success() => match resp.bytes() {
                            Ok(bytes) => {
                                let len = bytes.len() as u64;
                                if mgr.store_audio(&spec.meta, &bytes, Some(&collection_id)).is_ok() {
                                    mgr.pin_job.lock().bytes_downloaded += len;
                                    true
                                } else {
                                    false
                                }
                            }
                            Err(_) => false,
                        },
                        _ => false,
                    };

                    let mut pj = mgr.pin_job.lock();
                    pj.done += 1;
                    if !dl_ok {
                        pj.failed += 1;
                    }
                }

                let mut pj = mgr.pin_job.lock();
                pj.running = false;
                pj.current_track.clear();
            })
            .ok();

        Ok(init_status)
    }

    /// Evict oldest unpinned tracks when total cache size exceeds `settings.max_gb`.
    fn enforce_budget_locked(&self, idx: &mut CacheIndex) {
        let max_bytes = ((idx.settings.max_gb.max(1.0)) * 1024.0 * 1024.0 * 1024.0) as u64;
        let mut total: u64 = idx.entries.values().map(|e| e.size_bytes).sum();
        if total <= max_bytes {
            return;
        }

        let mut unpinned: Vec<(String, u64, u64)> = idx
            .entries
            .iter()
            .filter(|(_, e)| !e.pinned)
            .map(|(k, e)| (k.clone(), e.last_played_ts, e.size_bytes))
            .collect();
        // Oldest last_played_ts first (LRU)
        unpinned.sort_by_key(|x| x.1);

        for (fp, _, sz) in unpinned {
            if total <= max_bytes {
                break;
            }
            if let Some(rem) = idx.entries.remove(&fp) {
                let _ = fs::remove_file(&rem.local_file);
                let _ = fs::remove_file(self.analysis_file_path(&fp));
                total = total.saturating_sub(sz);
            }
        }
    }

    pub fn overview(&self) -> CacheOverview {
        let idx = self.index.lock();
        let mut tracks: Vec<CachedTrackEntry> = idx.entries.values().cloned().collect();
        tracks.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.last_played_ts.cmp(&a.last_played_ts))
        });

        let mut pinned_tracks = 0usize;
        let mut pinned_bytes = 0u64;
        let mut auto_bytes = 0u64;
        for t in &tracks {
            if t.pinned {
                pinned_tracks += 1;
                pinned_bytes += t.size_bytes;
            } else {
                auto_bytes += t.size_bytes;
            }
        }
        let total_tracks = tracks.len();
        let auto_cached_tracks = total_tracks.saturating_sub(pinned_tracks);
        let max_bytes = ((idx.settings.max_gb.max(1.0)) * 1024.0 * 1024.0 * 1024.0) as u64;

        CacheOverview {
            cache_dir: self.base_dir.to_string_lossy().to_string(),
            settings: idx.settings.clone(),
            total_tracks,
            pinned_tracks,
            auto_cached_tracks,
            total_bytes: pinned_bytes + auto_bytes,
            pinned_bytes,
            auto_bytes,
            max_bytes,
            collections: idx.collections.clone(),
            tracks,
            pin_job: self.pin_job.lock().clone(),
        }
    }
}

fn merge_richer_meta(old: &TrackMeta, new: &TrackMeta) -> TrackMeta {
    let mut m = new.clone();
    if m.bpm.is_none() {
        m.bpm = old.bpm;
    }
    if m.camelot_key.is_none() {
        m.camelot_key = old.camelot_key.clone();
    }
    if m.musical_key.is_none() {
        m.musical_key = old.musical_key.clone();
    }
    if m.loudness_lufs.is_none() {
        m.loudness_lufs = old.loudness_lufs;
    }
    if m.replaygain_db.is_none() {
        m.replaygain_db = old.replaygain_db;
    }
    if m.true_peak_db.is_none() {
        m.true_peak_db = old.true_peak_db;
    }
    if m.mix_in_sec.is_none() {
        m.mix_in_sec = old.mix_in_sec;
    }
    if m.mix_out_sec.is_none() {
        m.mix_out_sec = old.mix_out_sec;
    }
    if m.downbeats.is_empty() && !old.downbeats.is_empty() {
        m.downbeats = old.downbeats.clone();
    }
    if m.segments.is_empty() && !old.segments.is_empty() {
        m.segments = old.segments.clone();
    }
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_cache_stores_reads_and_respects_pinned_during_lru() {
        let tmp = std::env::temp_dir().join(format!("deckarr_cache_test_{}", now_ts()));
        let _ = fs::remove_dir_all(&tmp);
        let mgr = OfflineCacheManager::at_dir(tmp.clone());

        let m1 = TrackMeta {
            file_path: "/music/Loose Tracks/Track A.flac".to_string(),
            label: "Artist A — Track A".to_string(),
            ..Default::default()
        };
        let m2 = TrackMeta {
            file_path: "/music/Loose Tracks/Track B.flac".to_string(),
            label: "Artist B — Track B".to_string(),
            ..Default::default()
        };

        let payload = vec![0x42u8; 4096];
        mgr.store_audio(&m1, &payload, Some("crate:trance")).expect("store pinned");
        mgr.store_audio(&m2, &payload, None).expect("store auto");

        assert!(mgr.is_cached(&m1.file_path));
        assert_eq!(mgr.read_cached_audio(&m1.file_path).unwrap().len(), 4096);

        let ov = mgr.clear_cache(false);
        assert_eq!(ov.total_tracks, 1, "unpinned track should be cleared");
        assert_eq!(ov.pinned_tracks, 1, "pinned track must remain");
        assert!(mgr.is_cached(&m1.file_path));
        assert!(!mgr.is_cached(&m2.file_path));

        let _ = fs::remove_dir_all(&tmp);
    }
}
