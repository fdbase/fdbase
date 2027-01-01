//! Trusted internal network proxy & custom CA configuration (`<data_dir>/network-proxy.json`).
//!
//! Security boundary:
//! - External `runStart.env` MUST NEVER inject `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` /
//!   `NO_PROXY` / `SSL_CERT_FILE` (those remain 100% blocked by `FORBIDDEN_HARNESS_ENV_KEYS`).
//! - Only this trusted desktop-managed config file (`0600` atomic write) may supply corporate
//!   proxy URLs or a custom PEM CA bundle, which `edge-core` injects internally into `tls.rs`
//!   and sanctioned child processes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::credentials::{atomic_write_private_file, ensure_private_dir};
use crate::error::{EdgeError, EdgeResult};

/// Filename inside `<data_dir>` for trusted internal network proxy settings.
pub const NETWORK_PROXY_FILENAME: &str = "network-proxy.json";
/// Hard cap on custom CA PEM bundle size (2 MiB).
pub const MAX_CUSTOM_CA_PEM_BYTES: u64 = 2 * 1024 * 1024;

/// Trusted internal proxy & custom CA configuration persisted with `0600` permissions.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkProxyConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub https_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_ca_pem_path: Option<String>,
}

/// Redacted view safe for UI / runtime inspection snapshots (strips any embedded proxy password).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedNetworkProxyConfig {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub https_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_ca_pem_path: Option<String>,
}

impl NetworkProxyConfig {
    /// Returns `true` if proxy or custom CA injection is enabled and at least one field is set.
    pub fn is_active(&self) -> bool {
        self.enabled
            && (self.http_proxy.is_some()
                || self.https_proxy.is_some()
                || self.all_proxy.is_some()
                || self.custom_ca_pem_path.is_some())
    }

    /// Validates all proxy URLs, `no_proxy` list, and optional custom CA PEM file path.
    pub fn validate(&self) -> EdgeResult<()> {
        if let Some(ref u) = self.http_proxy {
            validate_proxy_url("httpProxy", u)?;
        }
        if let Some(ref u) = self.https_proxy {
            validate_proxy_url("httpsProxy", u)?;
        }
        if let Some(ref u) = self.all_proxy {
            validate_proxy_url("allProxy", u)?;
        }
        if self
            .no_proxy
            .as_deref()
            .is_some_and(|np| np.len() > 2048 || np.bytes().any(|b| b < 0x20 || b == 0x7f))
        {
            return Err(EdgeError::Harness {
                code: "INVALID_PROXY_CONFIG",
                message: "noProxy contains control characters or exceeds 2048 bytes".to_string(),
            });
        }
        if let Some(ref ca) = self.custom_ca_pem_path {
            validate_custom_ca_path(ca)?;
        }
        Ok(())
    }

    /// Returns a display/snapshot-safe copy with any embedded proxy credentials redacted.
    pub fn redacted(&self) -> RedactedNetworkProxyConfig {
        RedactedNetworkProxyConfig {
            enabled: self.enabled,
            http_proxy: self.http_proxy.as_deref().map(redact_proxy_url),
            https_proxy: self.https_proxy.as_deref().map(redact_proxy_url),
            all_proxy: self.all_proxy.as_deref().map(redact_proxy_url),
            no_proxy: self.no_proxy.clone(),
            custom_ca_pem_path: self.custom_ca_pem_path.clone(),
        }
    }

    /// Injects trusted internal proxy & CA environment variables into a child process env map.
    ///
    /// Called ONLY internally by `edge-core` AFTER `apply_sanitized_extra_env` has already
    /// blocked any untrusted external `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`.
    pub fn inject_into_child_env(&self, env: &mut HashMap<String, String>) {
        if !self.enabled {
            return;
        }
        if let Some(ref u) = self.http_proxy {
            env.insert("HTTP_PROXY".to_string(), u.clone());
            env.insert("http_proxy".to_string(), u.clone());
        }
        if let Some(ref u) = self.https_proxy {
            env.insert("HTTPS_PROXY".to_string(), u.clone());
            env.insert("https_proxy".to_string(), u.clone());
        }
        if let Some(ref u) = self.all_proxy {
            env.insert("ALL_PROXY".to_string(), u.clone());
            env.insert("all_proxy".to_string(), u.clone());
        }
        if let Some(ref np) = self.no_proxy {
            env.insert("NO_PROXY".to_string(), np.clone());
            env.insert("no_proxy".to_string(), np.clone());
        }
        if let Some(ref ca) = self.custom_ca_pem_path {
            env.insert("SSL_CERT_FILE".to_string(), ca.clone());
            env.insert("NODE_EXTRA_CA_CERTS".to_string(), ca.clone());
        }
    }
}

fn clean_opt(opt: Option<String>) -> Option<String> {
    opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn normalize_config(cfg: NetworkProxyConfig) -> NetworkProxyConfig {
    NetworkProxyConfig {
        enabled: cfg.enabled,
        http_proxy: clean_opt(cfg.http_proxy),
        https_proxy: clean_opt(cfg.https_proxy),
        all_proxy: clean_opt(cfg.all_proxy),
        no_proxy: clean_opt(cfg.no_proxy),
        custom_ca_pem_path: clean_opt(cfg.custom_ca_pem_path),
    }
}

fn validate_proxy_url(field: &str, raw: &str) -> EdgeResult<()> {
    if raw.len() > 1024 || raw.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(EdgeError::Harness {
            code: "INVALID_PROXY_CONFIG",
            message: format!("{field} contains whitespace/control chars or is too long"),
        });
    }
    let parsed = Url::parse(raw).map_err(|e| EdgeError::Harness {
        code: "INVALID_PROXY_CONFIG",
        message: format!("invalid {field} URL: {e}"),
    })?;
    if !matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h") {
        return Err(EdgeError::Harness {
            code: "INVALID_PROXY_CONFIG",
            message: format!(
                "unsupported {field} scheme '{}' (allowed: http, https, socks5, socks5h)",
                parsed.scheme()
            ),
        });
    }
    if parsed.host_str().is_none() {
        return Err(EdgeError::Harness {
            code: "INVALID_PROXY_CONFIG",
            message: format!("{field} URL must include a hostname"),
        });
    }
    Ok(())
}

fn validate_custom_ca_path(raw: &str) -> EdgeResult<()> {
    if raw.len() > 1024 || raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(EdgeError::Harness {
            code: "INVALID_PROXY_CONFIG",
            message: "customCaPemPath contains control chars or is too long".to_string(),
        });
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(EdgeError::Harness {
            code: "INVALID_PROXY_CONFIG",
            message: "customCaPemPath must be an absolute file path".to_string(),
        });
    }
    let meta = std::fs::symlink_metadata(path).map_err(|e| EdgeError::Harness {
        code: "INVALID_PROXY_CONFIG",
        message: format!("customCaPemPath '{}' cannot be accessed: {e}", raw),
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(EdgeError::Harness {
            code: "INVALID_PROXY_CONFIG",
            message: "customCaPemPath must be a regular non-symlink PEM file".to_string(),
        });
    }
    if meta.len() > MAX_CUSTOM_CA_PEM_BYTES {
        return Err(EdgeError::Harness {
            code: "INVALID_PROXY_CONFIG",
            message: format!("customCaPemPath exceeds {MAX_CUSTOM_CA_PEM_BYTES} byte limit"),
        });
    }
    Ok(())
}

fn redact_proxy_url(raw: &str) -> String {
    match Url::parse(raw) {
        Ok(mut parsed) => {
            if parsed.password().is_some() {
                let _ = parsed.set_password(Some("***"));
            }
            parsed.to_string()
        }
        Err(_) => "<invalid-url>".to_string(),
    }
}

static ACTIVE_PROXY_CONFIG: OnceLock<RwLock<NetworkProxyConfig>> = OnceLock::new();

fn active_proxy_lock() -> &'static RwLock<NetworkProxyConfig> {
    ACTIVE_PROXY_CONFIG.get_or_init(|| RwLock::new(NetworkProxyConfig::default()))
}

/// Returns the currently active process-wide internal [`NetworkProxyConfig`].
pub fn active_network_proxy_config() -> NetworkProxyConfig {
    active_proxy_lock()
        .read()
        .map(|g| g.clone())
        .unwrap_or_default()
}

/// Updates the process-wide active internal [`NetworkProxyConfig`] used by `tls.rs` and
/// child-process launchers.
pub fn set_active_network_proxy_config(cfg: NetworkProxyConfig) {
    if let Ok(mut guard) = active_proxy_lock().write() {
        *guard = cfg;
    }
}

/// Loads `<data_dir>/network-proxy.json` if present (otherwise returns default disabled config).
pub fn load_network_proxy_config(data_dir: &Path) -> NetworkProxyConfig {
    let path = data_dir.join(NETWORK_PROXY_FILENAME);
    let Ok(bytes) = std::fs::read(&path) else {
        return NetworkProxyConfig::default();
    };
    let Ok(parsed) = serde_json::from_slice::<NetworkProxyConfig>(&bytes) else {
        return NetworkProxyConfig::default();
    };
    let norm = normalize_config(parsed);
    if norm.validate().is_ok() {
        norm
    } else {
        NetworkProxyConfig::default()
    }
}

/// Validates, atomically persists (`0600`) `<data_dir>/network-proxy.json`, and activates it
/// process-wide for `tls.rs` and child-process injection.
pub fn save_network_proxy_config(
    data_dir: &Path,
    cfg: NetworkProxyConfig,
) -> EdgeResult<NetworkProxyConfig> {
    ensure_private_dir(data_dir)?;
    let norm = normalize_config(cfg);
    norm.validate()?;
    let path = data_dir.join(NETWORK_PROXY_FILENAME);
    let bytes = serde_json::to_vec_pretty(&norm)?;
    atomic_write_private_file(&path, &bytes)?;
    set_active_network_proxy_config(norm.clone());
    Ok(norm)
}

/// Returns the file path for `<data_dir>/network-proxy.json`.
pub fn network_proxy_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join(NETWORK_PROXY_FILENAME)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn network_proxy_persists_0600_redacts_password_and_injects_internally() {
        let dir = tempdir().unwrap();
        let cfg = NetworkProxyConfig {
            enabled: true,
            http_proxy: Some("http://alice:supersecret@proxy.corp.local:8080".to_string()),
            https_proxy: Some("https://proxy.corp.local:8443".to_string()),
            all_proxy: None,
            no_proxy: Some("127.0.0.1,localhost".to_string()),
            custom_ca_pem_path: None,
        };
        let saved = save_network_proxy_config(dir.path(), cfg).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(network_proxy_file_path(dir.path()))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let redacted = saved.redacted();
        let http_str = redacted.http_proxy.as_deref().unwrap_or("");
        assert!(!http_str.contains("supersecret"));
        assert!(http_str.contains("***"));

        let mut env = HashMap::new();
        saved.inject_into_child_env(&mut env);
        assert_eq!(
            env.get("HTTPS_PROXY").map(String::as_str),
            Some("https://proxy.corp.local:8443")
        );
        assert_eq!(
            env.get("NO_PROXY").map(String::as_str),
            Some("127.0.0.1,localhost")
        );

        // Reset global active proxy so other tests are unaffected.
        set_active_network_proxy_config(NetworkProxyConfig::default());
    }

    #[test]
    fn network_proxy_rejects_bad_scheme_and_relative_ca_path() {
        let dir = tempdir().unwrap();
        let bad_scheme = NetworkProxyConfig {
            enabled: true,
            http_proxy: Some("ftp://proxy.local:21".to_string()),
            ..Default::default()
        };
        assert!(save_network_proxy_config(dir.path(), bad_scheme).is_err());

        let bad_ca = NetworkProxyConfig {
            enabled: true,
            custom_ca_pem_path: Some("relative/ca.pem".to_string()),
            ..Default::default()
        };
        assert!(save_network_proxy_config(dir.path(), bad_ca).is_err());
    }
}
