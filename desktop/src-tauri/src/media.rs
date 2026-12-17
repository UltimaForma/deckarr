use std::time::Duration;

use parking_lot::Mutex;
use souvlaki::{MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition, PlatformConfig};

pub struct WindowsMediaBridge {
    controls: Mutex<Option<MediaControls>>,
}

impl WindowsMediaBridge {
    /// Attach native Windows SMTC (System Media Transport Controls) to the Tauri main window HWND.
    pub fn new<F>(hwnd: Option<*mut std::ffi::c_void>, on_event: F) -> Self
    where
        F: Fn(MediaControlEvent) + Send + Sync + 'static,
    {
        let config = PlatformConfig {
            dbus_name: "deckarr_desktop",
            display_name: "Deckarr Desktop Player",
            hwnd,
        };

        let controls = match MediaControls::new(config) {
            Ok(mut mc) => {
                let _ = mc.attach(move |ev: MediaControlEvent| {
                    on_event(ev);
                });
                Some(mc)
            }
            Err(_) => None,
        };

        Self {
            controls: Mutex::new(controls),
        }
    }

    pub fn set_metadata(
        &self,
        title: &str,
        artist: &str,
        album: &str,
        cover_url: Option<&str>,
        duration_sec: Option<f64>,
    ) {
        if let Some(mc) = self.controls.lock().as_mut() {
            let dur = duration_sec
                .filter(|&d| d.is_finite() && d > 0.0)
                .map(Duration::from_secs_f64);
            let _ = mc.set_metadata(MediaMetadata {
                title: Some(title),
                artist: Some(artist),
                album: Some(album),
                cover_url,
                duration: dur,
            });
        }
    }

    pub fn set_playback(&self, playing: bool, position_sec: Option<f64>, stopped: bool) {
        if let Some(mc) = self.controls.lock().as_mut() {
            let progress = position_sec
                .filter(|&p| p.is_finite() && p >= 0.0)
                .map(|p| MediaPosition(Duration::from_secs_f64(p)));
            let state = if stopped {
                MediaPlayback::Stopped
            } else if playing {
                MediaPlayback::Playing { progress }
            } else {
                MediaPlayback::Paused { progress }
            };
            let _ = mc.set_playback(state);
        }
    }
}
