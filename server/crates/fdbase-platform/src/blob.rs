//! Unified object storage abstraction backed by local filesystem or S3-compatible stores.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use fdbase_proto::AppError;
use object_store::local::LocalFileSystem;
use object_store::path::Path as ObjectPath;
use object_store::{Error as ObjectStoreError, ObjectStore, PutPayload};

use crate::BlobBackend;

/// Configuration for blob/object storage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobStoreConfig {
    pub backend: BlobBackend,
    pub root_dir: PathBuf,
}

/// Unified object-storage client with strict key/path-traversal validation.
#[derive(Clone)]
pub struct BlobStore {
    store: Arc<dyn ObjectStore>,
}

impl std::fmt::Debug for BlobStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BlobStore").finish_non_exhaustive()
    }
}

impl BlobStore {
    /// Initializes a local filesystem blob store under `<data_dir>/blobs`.
    pub fn new_local(data_dir: &Path) -> Result<Self, AppError> {
        let blobs_dir = data_dir.join("blobs");
        fs::create_dir_all(&blobs_dir).map_err(|err| {
            AppError::Config(format!(
                "failed to create blobs directory '{}': {err}",
                blobs_dir.display()
            ))
        })?;
        let local = LocalFileSystem::new_with_prefix(&blobs_dir).map_err(|err| {
            AppError::Config(format!(
                "failed to initialize local blob store at '{}': {err}",
                blobs_dir.display()
            ))
        })?;
        Ok(Self {
            store: Arc::new(local),
        })
    }

    /// Initializes a `BlobStore` from `BlobStoreConfig` (`local` or `s3` config hook).
    pub fn from_config(config: &BlobStoreConfig) -> Result<Self, AppError> {
        match config.backend {
            BlobBackend::Local => Self::new_local(&config.root_dir),
            BlobBackend::S3 => Err(AppError::Config(
                "S3 blob backend requires S3 credentials and bucket configuration (set FDBASE_BLOB_BACKEND=local for local storage)".into(),
            )),
        }
    }

    /// Stores `bytes` under `key`, overwriting any existing object at the same key.
    pub async fn put(&self, key: &str, bytes: Vec<u8>) -> Result<(), AppError> {
        let path = validate_blob_key(key)?;
        self.store
            .put(&path, PutPayload::from(bytes))
            .await
            .map_err(|err| AppError::Internal(format!("blob put '{key}' failed: {err}")))?;
        Ok(())
    }

    /// Reads the full byte payload stored under `key`.
    pub async fn get(&self, key: &str) -> Result<Vec<u8>, AppError> {
        let path = validate_blob_key(key)?;
        let result = self.store.get(&path).await.map_err(|err| match err {
            ObjectStoreError::NotFound { .. } => {
                AppError::NotFound(format!("blob '{key}' not found"))
            }
            other => AppError::Internal(format!("blob get '{key}' failed: {other}")),
        })?;
        let data = result
            .bytes()
            .await
            .map_err(|err| AppError::Internal(format!("blob read '{key}' failed: {err}")))?;
        Ok(data.to_vec())
    }

    /// Deletes the object at `key`.
    pub async fn delete(&self, key: &str) -> Result<(), AppError> {
        let path = validate_blob_key(key)?;
        self.store.delete(&path).await.map_err(|err| match err {
            ObjectStoreError::NotFound { .. } => {
                AppError::NotFound(format!("blob '{key}' not found"))
            }
            other => AppError::Internal(format!("blob delete '{key}' failed: {other}")),
        })
    }

    /// Checks whether an object exists at `key`.
    pub async fn exists(&self, key: &str) -> Result<bool, AppError> {
        let path = validate_blob_key(key)?;
        match self.store.head(&path).await {
            Ok(_) => Ok(true),
            Err(ObjectStoreError::NotFound { .. }) => Ok(false),
            Err(other) => Err(AppError::Internal(format!(
                "blob head '{key}' failed: {other}"
            ))),
        }
    }
}

/// Validates a blob key against path traversal, leading slashes, backslashes, and empty segments.
pub fn validate_blob_key(key: &str) -> Result<ObjectPath, AppError> {
    if key.is_empty() {
        return Err(AppError::BadRequest("blob key must not be empty".into()));
    }
    if key.starts_with('/') || key.contains('\\') || key.contains('\0') {
        return Err(AppError::BadRequest(format!(
            "invalid blob key '{key}': leading slash, backslash, or NUL is forbidden"
        )));
    }
    for segment in key.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(AppError::BadRequest(format!(
                "invalid blob key '{key}': path traversal or empty segment is forbidden"
            )));
        }
    }
    ObjectPath::parse(key)
        .map_err(|err| AppError::BadRequest(format!("invalid blob key '{key}': {err}")))
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::*;

    #[tokio::test]
    async fn local_blob_store_put_get_exists_delete_roundtrip()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp_dir = std::env::temp_dir().join(format!("fdbase-blob-test-{}", Uuid::new_v4()));
        let store = BlobStore::new_local(&tmp_dir)?;

        let key = "spaces/demo/hello.txt";
        assert!(!store.exists(key).await?);

        store.put(key, b"hello fdbase".to_vec()).await?;
        assert!(store.exists(key).await?);
        assert_eq!(store.get(key).await?, b"hello fdbase");

        store.delete(key).await?;
        assert!(!store.exists(key).await?);
        assert!(matches!(store.get(key).await, Err(AppError::NotFound(_))));

        fs::remove_dir_all(&tmp_dir)?;
        Ok(())
    }

    #[test]
    fn rejects_path_traversal_and_unsafe_blob_keys() {
        for bad in [
            "",
            "/etc/passwd",
            "../secret",
            "a/../b",
            "a/./b",
            "a//b",
            "a/b/",
            "windows\\path",
            "bad\0key",
        ] {
            assert!(
                matches!(validate_blob_key(bad), Err(AppError::BadRequest(_))),
                "expected key '{bad}' to be rejected"
            );
        }

        assert!(validate_blob_key("org/space/file-01.pdf").is_ok());
    }

    #[test]
    fn s3_backend_config_hook_returns_config_error() {
        let cfg = BlobStoreConfig {
            backend: BlobBackend::S3,
            root_dir: PathBuf::from("./data"),
        };
        assert!(matches!(
            BlobStore::from_config(&cfg),
            Err(AppError::Config(_))
        ));
    }
}
