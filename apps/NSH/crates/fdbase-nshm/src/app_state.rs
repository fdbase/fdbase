//! Atomic `0600` persistence for non-secret desktop UI & workspace preferences.
//!
//! Persists active server ID, active space ID, appearance mode, sidebar collapse state,
//! last route, recent items, locale, and last repository path under `<data_dir>/desktop-prefs.json`.
//! Strictly rejects credential/secret keys so plaintext tokens can NEVER be written here.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use edge_core::credentials::{atomic_write_private_file, read_regular_file_nofollow};

const PREFS_FILENAME: &str = "desktop-prefs.json";
const MAX_RECENT_ITEMS: usize = 32;

const FORBIDDEN_SECRET_KEYS: &[&str] = &[
    "token",
    "apitoken",
    "api_token",
    "authtoken",
    "auth_token",
    "accesstoken",
    "access_token",
    "refreshtoken",
    "refresh_token",
    "password",
    "passwd",
    "secret",
    "cookie",
    "authorization",
    "apikey",
    "api_key",
    "privatekey",
    "private_key",
];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAppPrefs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_server_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_space_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub appearance_mode: Option<String>,
    #[serde(default)]
    pub sidebar_collapsed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_route: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_repo_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
    #[serde(default)]
    pub recent_items: Vec<Value>,
    #[serde(default)]
    pub extra: Map<String, Value>,
}

pub struct AppStateStore {
    path: PathBuf,
    inner: Mutex<DesktopAppPrefs>,
}

impl AppStateStore {
    pub fn open(dir: impl AsRef<Path>) -> Self {
        let path = dir.as_ref().join(PREFS_FILENAME);
        let loaded = read_regular_file_nofollow(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<DesktopAppPrefs>(&raw).ok())
            .unwrap_or_default();
        Self {
            path,
            inner: Mutex::new(loaded),
        }
    }

    pub fn get(&self) -> DesktopAppPrefs {
        match self.inner.lock() {
            Ok(g) => g.clone(),
            Err(p) => p.into_inner().clone(),
        }
    }

    /// Merges a JSON object patch into persisted preferences and atomically writes `0600` JSON.
    pub fn patch(&self, patch_val: Value) -> Result<DesktopAppPrefs, (&'static str, String)> {
        let Some(obj) = patch_val.as_object() else {
            return Err((
                "INVALID_INPUT",
                "appStatePatch expects a JSON object".to_string(),
            ));
        };
        assert_no_secret_keys(obj)?;

        let snapshot = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            for (k, v) in obj {
                match k.as_str() {
                    "activeServerId" => {
                        guard.active_server_id = v.as_str().map(ToString::to_string);
                    }
                    "activeSpaceId" => {
                        guard.active_space_id = v.as_str().map(ToString::to_string);
                    }
                    "appearanceMode" => {
                        guard.appearance_mode = v.as_str().map(ToString::to_string);
                    }
                    "sidebarCollapsed" => {
                        if let Some(b) = v.as_bool() {
                            guard.sidebar_collapsed = b;
                        }
                    }
                    "activeRoute" => {
                        guard.active_route = v.as_str().map(ToString::to_string);
                    }
                    "lastRepoRoot" => {
                        guard.last_repo_root = v.as_str().map(ToString::to_string);
                    }
                    "locale" => {
                        guard.locale = v.as_str().map(ToString::to_string);
                    }
                    "recentItems" => {
                        if let Some(arr) = v.as_array() {
                            guard.recent_items =
                                arr.iter().take(MAX_RECENT_ITEMS).cloned().collect();
                        }
                    }
                    other => {
                        if v.is_null() {
                            guard.extra.remove(other);
                        } else if guard.extra.len() < 64 || guard.extra.contains_key(other) {
                            guard.extra.insert(other.to_string(), v.clone());
                        }
                    }
                }
            }
            guard.clone()
        };

        let mut text = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| ("SERIALIZE_ERROR", e.to_string()))?;
        text.push('\n');
        atomic_write_private_file(&self.path, text.as_bytes())
            .map_err(|e| ("IO_ERROR", format!("failed to persist desktop prefs: {e}")))?;
        Ok(snapshot)
    }
}

fn assert_no_secret_keys(obj: &Map<String, Value>) -> Result<(), (&'static str, String)> {
    for (k, v) in obj {
        let lower = k.to_ascii_lowercase();
        if FORBIDDEN_SECRET_KEYS.contains(&lower.as_str()) {
            return Err((
                "FORBIDDEN_SECRET_KEY",
                format!("key '{k}' must be stored in OS Keychain vault, not desktop-prefs.json"),
            ));
        }
        if let Some(nested) = v.as_object() {
            assert_no_secret_keys(nested)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn app_state_persists_atomically_and_rejects_secrets() {
        let dir = tempdir().expect("tempdir");
        let store = AppStateStore::open(dir.path());
        let err = store
            .patch(serde_json::json!({ "authToken": "leak" }))
            .unwrap_err();
        assert_eq!(err.0, "FORBIDDEN_SECRET_KEY");

        let updated = store
            .patch(serde_json::json!({
                "activeServerId": "local",
                "activeSpaceId": "space-1",
                "appearanceMode": "dark",
                "sidebarCollapsed": true,
                "activeRoute": "agent",
                "lastRepoRoot": "/tmp/repo"
            }))
            .expect("patch");
        assert_eq!(updated.active_server_id.as_deref(), Some("local"));
        assert!(updated.sidebar_collapsed);

        // Reload from disk to prove persistence across app restarts.
        let reloaded = AppStateStore::open(dir.path()).get();
        assert_eq!(reloaded.active_space_id.as_deref(), Some("space-1"));
        assert_eq!(reloaded.appearance_mode.as_deref(), Some("dark"));
        assert_eq!(reloaded.last_repo_root.as_deref(), Some("/tmp/repo"));
    }
}
