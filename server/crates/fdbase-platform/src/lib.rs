pub mod backup;
pub mod blob;
pub mod db;
pub mod jobs;
pub mod memory;
pub mod netsec;
pub mod ops;
pub mod vault;
pub mod webhooks;

use std::env;
use std::path::PathBuf;

use fdbase_proto::AppError;
use serde::{Deserialize, Serialize};

pub const DEFAULT_BIND_ADDR: &str = "127.0.0.1:8080";
pub const DEFAULT_DATA_DIR: &str = "./data";
pub const DEFAULT_BLOB_BACKEND: &str = "local";
/// Filename for the local host identity keypair stored in `data_dir` (excluded from backups).
pub const IDENTITY_FILENAME: &str = "identity.json";

/// Supported object-storage backend modes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlobBackend {
    Local,
    S3,
}

impl BlobBackend {
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "local" => Ok(Self::Local),
            "s3" => Ok(Self::S3),
            other => Err(AppError::Config(format!(
                "unsupported FDBASE_BLOB_BACKEND '{other}' (expected 'local' or 's3')"
            ))),
        }
    }
}

/// Runtime infrastructure configuration loaded from environment variables.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlatformConfig {
    pub database_url: Option<String>,
    pub bind_addr: String,
    pub data_dir: PathBuf,
    pub blob_backend: BlobBackend,
    pub cors_origins: Vec<String>,
    #[serde(default)]
    pub offline_only: bool,
}

impl PlatformConfig {
    /// Loads configuration from process environment variables with safe defaults.
    pub fn from_env() -> Result<Self, AppError> {
        Self::from_lookup(|key| env::var(key).ok())
    }

    /// Loads configuration using a custom lookup function (for deterministic testing).
    pub fn from_lookup<F>(lookup: F) -> Result<Self, AppError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let database_url = lookup("DATABASE_URL").filter(|v| !v.trim().is_empty());
        let bind_addr = lookup("FDBASE_BIND_ADDR")
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_BIND_ADDR.to_string());
        let data_dir = lookup("FDBASE_DATA_DIR")
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(DEFAULT_DATA_DIR));
        let raw_backend = lookup("FDBASE_BLOB_BACKEND")
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_BLOB_BACKEND.to_string());
        let blob_backend = BlobBackend::parse(&raw_backend)?;
        let cors_origins = lookup("FDBASE_CORS_ORIGINS")
            .map(|raw| {
                raw.split(',')
                    .map(|origin| origin.trim().trim_end_matches('/').to_string())
                    .filter(|origin| !origin.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let offline_only = lookup("FDBASE_OFFLINE_ONLY").is_some_and(|raw| {
            matches!(
                raw.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        });

        Ok(Self {
            database_url,
            bind_addr,
            data_dir,
            blob_backend,
            cors_origins,
            offline_only,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    #[test]
    fn loads_defaults_when_env_is_empty() -> Result<(), Box<dyn std::error::Error>> {
        let cfg = PlatformConfig::from_lookup(|_| None)?;
        assert_eq!(cfg.database_url, None);
        assert_eq!(cfg.bind_addr, DEFAULT_BIND_ADDR);
        assert_eq!(cfg.data_dir, PathBuf::from(DEFAULT_DATA_DIR));
        assert_eq!(cfg.blob_backend, BlobBackend::Local);
        assert!(cfg.cors_origins.is_empty());
        Ok(())
    }

    #[test]
    fn loads_explicit_overrides() -> Result<(), Box<dyn std::error::Error>> {
        let vars = HashMap::from([
            ("DATABASE_URL", "postgres://postgres@localhost:5432/fdbase"),
            ("FDBASE_BIND_ADDR", "0.0.0.0:9090"),
            ("FDBASE_DATA_DIR", "/var/lib/fdbase"),
            ("FDBASE_BLOB_BACKEND", "s3"),
            (
                "FDBASE_CORS_ORIGINS",
                " https://app.fdbase.example/ , , https://admin.fdbase.example/// ",
            ),
        ]);
        let cfg = PlatformConfig::from_lookup(|k| vars.get(k).map(|v| (*v).to_string()))?;
        assert_eq!(
            cfg.database_url.as_deref(),
            Some("postgres://postgres@localhost:5432/fdbase")
        );
        assert_eq!(cfg.bind_addr, "0.0.0.0:9090");
        assert_eq!(cfg.data_dir, PathBuf::from("/var/lib/fdbase"));
        assert_eq!(cfg.blob_backend, BlobBackend::S3);
        assert_eq!(
            cfg.cors_origins,
            vec![
                "https://app.fdbase.example".to_string(),
                "https://admin.fdbase.example".to_string(),
            ]
        );
        Ok(())
    }

    #[test]
    fn rejects_invalid_blob_backend() {
        let res = PlatformConfig::from_lookup(|k| {
            (k == "FDBASE_BLOB_BACKEND").then(|| "ftp".to_string())
        });
        assert!(res.is_err());
    }
}
