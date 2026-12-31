//! `.master.key` envelope encryption vault (AES-256-GCM) and PG17-backed `SecretStore`.

use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use fdbase_proto::{AppError, OrgId, SecretId, SecretScopeType, UserId};
use rand::RngCore;
use rand::rngs::OsRng;
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::db::DbPool;

/// Master key byte length for AES-256-GCM.
pub const MASTER_KEY_LEN: usize = 32;
/// Standard AES-GCM nonce length (96 bits / 12 bytes).
pub const NONCE_LEN: usize = 12;
/// Filename for the master key stored inside `data_dir`.
pub const MASTER_KEY_FILENAME: &str = ".master.key";

/// Configuration for the local `.master.key` vault.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultConfig {
    pub master_key_path: PathBuf,
}

impl VaultConfig {
    #[must_use]
    pub fn new(master_key_path: PathBuf) -> Self {
        Self { master_key_path }
    }
}

/// Local AES-256-GCM envelope encryption vault backed by a 32-byte master key.
#[derive(Clone)]
pub struct MasterVault {
    key: [u8; MASTER_KEY_LEN],
}

impl fmt::Debug for MasterVault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MasterVault")
            .field("key", &"[REDACTED]")
            .finish()
    }
}

impl MasterVault {
    /// Constructs a vault directly from an in-memory 32-byte key (primarily for tests).
    #[must_use]
    pub const fn from_bytes(key: [u8; MASTER_KEY_LEN]) -> Self {
        Self { key }
    }

    /// Loads `<data_dir>/.master.key` strictly read-only; fails with `AppError::Config` if absent.
    pub fn load_existing(data_dir: &Path) -> Result<Self, AppError> {
        Self::load_existing_at(&data_dir.join(MASTER_KEY_FILENAME))
    }

    /// Loads a master key from `key_path` strictly read-only; never creates a new key.
    pub fn load_existing_at(key_path: &Path) -> Result<Self, AppError> {
        if !key_path.exists() {
            return Err(AppError::Config(format!(
                "master key not found at '{}'",
                key_path.display()
            )));
        }
        Self::read_key_file(key_path)
    }

    /// Loads `<data_dir>/.master.key` or atomically generates a new 32-byte key with `0600`
    /// permissions on Unix platforms.
    pub fn load_or_create(data_dir: &Path) -> Result<Self, AppError> {
        Self::load_or_create_at(&data_dir.join(MASTER_KEY_FILENAME))
    }

    /// Loads a master key from `key_path` or creates it atomically if absent.
    pub fn load_or_create_at(key_path: &Path) -> Result<Self, AppError> {
        if let Some(parent) = key_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(|err| {
                AppError::Config(format!(
                    "failed to create vault directory '{}': {err}",
                    parent.display()
                ))
            })?;
        }

        if key_path.exists() {
            return Self::read_key_file(key_path);
        }

        let mut key = [0u8; MASTER_KEY_LEN];
        OsRng.fill_bytes(&mut key);

        let tmp_name = format!(".master.key.tmp.{}", Uuid::new_v4().simple());
        let tmp_path = match key_path.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => parent.join(tmp_name),
            _ => PathBuf::from(tmp_name),
        };

        let write_result = write_secret_file_0600(&tmp_path, &key);
        if let Err(err) = write_result {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        // Atomic rename into place; if another process raced and created the key, reload it.
        if let Err(rename_err) = fs::rename(&tmp_path, key_path) {
            let _ = fs::remove_file(&tmp_path);
            if key_path.exists() {
                return Self::read_key_file(key_path);
            }
            return Err(AppError::Config(format!(
                "failed to persist master key at '{}': {rename_err}",
                key_path.display()
            )));
        }

        Ok(Self { key })
    }

    fn read_key_file(key_path: &Path) -> Result<Self, AppError> {
        let raw = fs::read(key_path).map_err(|err| {
            AppError::Config(format!(
                "failed to read master key '{}': {err}",
                key_path.display()
            ))
        })?;
        if raw.len() != MASTER_KEY_LEN {
            return Err(AppError::Config(format!(
                "invalid master key length at '{}': expected {MASTER_KEY_LEN} bytes, got {}",
                key_path.display(),
                raw.len()
            )));
        }
        let mut key = [0u8; MASTER_KEY_LEN];
        key.copy_from_slice(&raw);
        Ok(Self { key })
    }

    /// Encrypts `plaintext` with AES-256-GCM using a fresh 12-byte CSPRNG nonce.
    /// Returns `(nonce_12_bytes, ciphertext)`.
    pub fn encrypt(&self, plaintext: &[u8]) -> Result<(Vec<u8>, Vec<u8>), AppError> {
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|err| {
            AppError::Internal(format!("failed to initialize AES-256-GCM: {err}"))
        })?;
        let mut nonce_bytes = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ciphertext = cipher
            .encrypt(nonce, plaintext)
            .map_err(|_| AppError::Internal("secret encryption failed".into()))?;
        Ok((nonce_bytes.to_vec(), ciphertext))
    }

    /// Decrypts `ciphertext` with AES-256-GCM using the provided 12-byte `nonce`.
    pub fn decrypt(&self, nonce: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, AppError> {
        if nonce.len() != NONCE_LEN {
            return Err(AppError::BadRequest(format!(
                "invalid nonce length: expected {NONCE_LEN} bytes, got {}",
                nonce.len()
            )));
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|err| {
            AppError::Internal(format!("failed to initialize AES-256-GCM: {err}"))
        })?;
        let nonce = Nonce::from_slice(nonce);
        cipher.decrypt(nonce, ciphertext).map_err(|_| {
            AppError::Internal("secret decryption failed (authentication mismatch)".into())
        })
    }

    /// Returns an irreversible domain-separated SHA-256 hex fingerprint (64 lowercase hex chars)
    /// identifying this master key without exposing raw key material.
    #[must_use]
    pub fn key_fingerprint(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"fdbase-master-key-fingerprint-v1:");
        hasher.update(self.key);
        hex::encode(hasher.finalize())
    }

    /// Derives a deterministic 32-byte subkey for a domain-separated `purpose` via SHA-256.
    #[must_use]
    pub fn derive_subkey(&self, purpose: &str) -> [u8; MASTER_KEY_LEN] {
        let mut hasher = Sha256::new();
        hasher.update(b"fdbase-subkey-v1:");
        hasher.update(purpose.as_bytes());
        hasher.update([0u8]);
        hasher.update(self.key);
        let digest = hasher.finalize();
        let mut out = [0u8; MASTER_KEY_LEN];
        out.copy_from_slice(&digest);
        out
    }
}

/// Verifies `<data_dir>/.master.key` exists, is 32 bytes, has mode `0600` on Unix, and returns
/// its irreversible key fingerprint.
pub fn check_master_key_file(data_dir: &Path) -> Result<String, AppError> {
    let key_path = data_dir.join(MASTER_KEY_FILENAME);
    let meta = fs::metadata(&key_path).map_err(|err| {
        AppError::Config(format!(
            "master key missing or unreadable at '{}': {err}",
            key_path.display()
        ))
    })?;
    if !meta.is_file() {
        return Err(AppError::Config(format!(
            "master key path '{}' is not a regular file",
            key_path.display()
        )));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode() & 0o777;
        if mode != 0o600 {
            return Err(AppError::Config(format!(
                "insecure master key permissions on '{}': expected 0600, got {:04o}",
                key_path.display(),
                mode
            )));
        }
    }

    let vault = MasterVault::load_existing_at(&key_path)?;
    Ok(vault.key_fingerprint())
}

fn write_secret_file_0600(path: &Path, bytes: &[u8]) -> Result<(), AppError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts.open(path).map_err(|err| {
        AppError::Config(format!(
            "failed to create master key temp file '{}': {err}",
            path.display()
        ))
    })?;
    file.write_all(bytes).map_err(|err| {
        AppError::Config(format!(
            "failed to write master key temp file '{}': {err}",
            path.display()
        ))
    })?;
    file.sync_all().map_err(|err| {
        AppError::Config(format!(
            "failed to fsync master key temp file '{}': {err}",
            path.display()
        ))
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|err| {
            AppError::Config(format!(
                "failed to set 0600 permissions on '{}': {err}",
                path.display()
            ))
        })?;
    }

    Ok(())
}

/// PostgreSQL-backed encrypted secret store using `DbPool` and `MasterVault`.
#[derive(Debug, Clone)]
pub struct SecretStore {
    db: DbPool,
    vault: MasterVault,
}

impl SecretStore {
    #[must_use]
    pub const fn new(db: DbPool, vault: MasterVault) -> Self {
        Self { db, vault }
    }

    /// Encrypts and inserts or updates a secret scoped to `(org_id, scope_type, scope_id, name)`.
    pub async fn upsert_secret(
        &self,
        org_id: OrgId,
        scope_type: SecretScopeType,
        scope_id: Option<Uuid>,
        name: &str,
        plaintext: &[u8],
        created_by: Option<UserId>,
    ) -> Result<SecretId, AppError> {
        let trimmed_name = name.trim();
        if trimmed_name.is_empty() {
            return Err(AppError::BadRequest("secret name must not be empty".into()));
        }
        let (nonce, ciphertext) = self.vault.encrypt(plaintext)?;

        let row = sqlx::query(
            r#"
            INSERT INTO secrets (org_id, scope_type, scope_id, name, nonce, ciphertext, key_version, created_by)
            VALUES ($1, $2, $3, $4, $5, $6, 1, $7)
            ON CONFLICT (
                org_id,
                scope_type,
                COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
                name
            )
            DO UPDATE SET
                nonce = EXCLUDED.nonce,
                ciphertext = EXCLUDED.ciphertext,
                key_version = EXCLUDED.key_version,
                updated_at = now()
            RETURNING id
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(scope_type.as_str())
        .bind(scope_id)
        .bind(trimmed_name)
        .bind(&nonce)
        .bind(&ciphertext)
        .bind(created_by.map(|u| u.as_uuid()))
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to upsert secret: {err}")))?;

        let id: Uuid = row
            .try_get("id")
            .map_err(|err| AppError::Internal(format!("failed reading secret id: {err}")))?;
        Ok(SecretId::from_uuid(id))
    }

    /// Retrieves and decrypts a secret by `secret_id` within `org_id`.
    pub async fn get_secret_plaintext(
        &self,
        org_id: OrgId,
        secret_id: SecretId,
    ) -> Result<Vec<u8>, AppError> {
        let row =
            sqlx::query("SELECT nonce, ciphertext FROM secrets WHERE id = $1 AND org_id = $2")
                .bind(secret_id.as_uuid())
                .bind(org_id.as_uuid())
                .fetch_optional(self.db.pool())
                .await
                .map_err(|err| AppError::Internal(format!("failed to query secret: {err}")))?
                .ok_or_else(|| AppError::NotFound(format!("secret '{secret_id}' not found")))?;

        let nonce: Vec<u8> = row
            .try_get("nonce")
            .map_err(|err| AppError::Internal(format!("failed reading secret nonce: {err}")))?;
        let ciphertext: Vec<u8> = row.try_get("ciphertext").map_err(|err| {
            AppError::Internal(format!("failed reading secret ciphertext: {err}"))
        })?;

        self.vault.decrypt(&nonce, &ciphertext)
    }

    /// Retrieves and decrypts a secret by `(org_id, scope_type, scope_id, name)`.
    pub async fn get_secret_by_name(
        &self,
        org_id: OrgId,
        scope_type: SecretScopeType,
        scope_id: Option<Uuid>,
        name: &str,
    ) -> Result<Vec<u8>, AppError> {
        let row = sqlx::query(
            r#"
            SELECT nonce, ciphertext
            FROM secrets
            WHERE org_id = $1
              AND scope_type = $2
              AND COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid)
                  = COALESCE($3, '00000000-0000-0000-0000-000000000000'::uuid)
              AND name = $4
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(scope_type.as_str())
        .bind(scope_id)
        .bind(name.trim())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to query secret by name: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("secret '{name}' not found")))?;

        let nonce: Vec<u8> = row
            .try_get("nonce")
            .map_err(|err| AppError::Internal(format!("failed reading secret nonce: {err}")))?;
        let ciphertext: Vec<u8> = row.try_get("ciphertext").map_err(|err| {
            AppError::Internal(format!("failed reading secret ciphertext: {err}"))
        })?;

        self.vault.decrypt(&nonce, &ciphertext)
    }

    /// Deletes a secret by `secret_id` within `org_id`. Returns `true` if a row was removed.
    pub async fn delete_secret(
        &self,
        org_id: OrgId,
        secret_id: SecretId,
    ) -> Result<bool, AppError> {
        let res = sqlx::query("DELETE FROM secrets WHERE id = $1 AND org_id = $2")
            .bind(secret_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to delete secret: {err}")))?;
        Ok(res.rows_affected() > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn master_vault_encrypt_decrypt_and_tamper_rejection() -> Result<(), Box<dyn std::error::Error>>
    {
        let vault = MasterVault::from_bytes([0x42; MASTER_KEY_LEN]);
        let secret = b"sk-live-super-secret-api-key";

        let (nonce1, ct1) = vault.encrypt(secret)?;
        let (nonce2, ct2) = vault.encrypt(secret)?;
        assert_eq!(nonce1.len(), NONCE_LEN);
        assert_ne!(nonce1, nonce2);
        assert_ne!(ct1, ct2);

        let pt1 = vault.decrypt(&nonce1, &ct1)?;
        assert_eq!(pt1, secret);

        // Tamper with ciphertext.
        let mut tampered_ct = ct1.clone();
        if let Some(first) = tampered_ct.first_mut() {
            *first ^= 0xff;
        }
        assert!(vault.decrypt(&nonce1, &tampered_ct).is_err());

        // Tamper with nonce.
        let mut tampered_nonce = nonce1.clone();
        if let Some(first) = tampered_nonce.first_mut() {
            *first ^= 0x01;
        }
        assert!(vault.decrypt(&tampered_nonce, &ct1).is_err());

        // Wrong nonce length.
        assert!(vault.decrypt(&[0u8; 8], &ct1).is_err());

        // Wrong key.
        let other_vault = MasterVault::from_bytes([0x24; MASTER_KEY_LEN]);
        assert!(other_vault.decrypt(&nonce1, &ct1).is_err());

        // Debug must redact key material.
        assert!(format!("{vault:?}").contains("REDACTED"));
        Ok(())
    }

    #[test]
    fn master_vault_load_or_create_persists_with_0600_permissions()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp_dir = std::env::temp_dir().join(format!("fdbase-vault-test-{}", Uuid::new_v4()));
        let vault1 = MasterVault::load_or_create(&tmp_dir)?;
        let key_path = tmp_dir.join(MASTER_KEY_FILENAME);
        assert!(key_path.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&key_path)?.permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Reloading must yield the exact same key so previously encrypted data decrypts cleanly.
        let (nonce, ct) = vault1.encrypt(b"persisted-secret")?;
        let vault2 = MasterVault::load_or_create(&tmp_dir)?;
        assert_eq!(vault2.decrypt(&nonce, &ct)?, b"persisted-secret");

        fs::remove_dir_all(&tmp_dir)?;
        Ok(())
    }

    #[test]
    fn master_vault_load_existing_fingerprint_and_permission_check()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp_dir = std::env::temp_dir().join(format!("fdbase-vault-ro-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&tmp_dir)?;

        // load_existing must fail when absent and never create the key file.
        assert!(matches!(
            MasterVault::load_existing(&tmp_dir),
            Err(AppError::Config(_))
        ));
        assert!(!tmp_dir.join(MASTER_KEY_FILENAME).exists());

        let vault = MasterVault::load_or_create(&tmp_dir)?;
        let loaded = MasterVault::load_existing(&tmp_dir)?;
        let fp1 = vault.key_fingerprint();
        let fp2 = loaded.key_fingerprint();
        assert_eq!(fp1, fp2);
        assert_eq!(fp1.len(), 64);
        assert!(
            fp1.chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );

        // Fingerprint must not equal the raw key hex.
        let raw_hex = hex::encode(fs::read(tmp_dir.join(MASTER_KEY_FILENAME))?);
        assert_ne!(fp1, raw_hex);

        assert_eq!(check_master_key_file(&tmp_dir)?, fp1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let key_path = tmp_dir.join(MASTER_KEY_FILENAME);
            fs::set_permissions(&key_path, fs::Permissions::from_mode(0o644))?;
            assert!(matches!(
                check_master_key_file(&tmp_dir),
                Err(AppError::Config(_))
            ));
        }

        fs::remove_dir_all(&tmp_dir)?;
        Ok(())
    }

    #[tokio::test]
    async fn pg17_secret_store_crud_roundtrip_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = crate::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        db.run_migrations(&migrations_dir, "0.1.0").await?;

        let org_id = OrgId::new();
        let slug = format!("test-vault-{}", Uuid::new_v4().simple());
        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(&slug)
            .bind("Vault Test Org")
            .execute(db.pool())
            .await?;

        let store = SecretStore::new(db.clone(), MasterVault::from_bytes([0x7a; MASTER_KEY_LEN]));
        let provider_scope = Uuid::new_v4();

        let id1 = store
            .upsert_secret(
                org_id,
                SecretScopeType::Provider,
                Some(provider_scope),
                "api_key",
                b"sk-initial-key",
                None,
            )
            .await?;

        let pt1 = store.get_secret_plaintext(org_id, id1).await?;
        assert_eq!(pt1, b"sk-initial-key");

        // Upsert on the same (org, scope_type, scope_id, name) updates in place and keeps id.
        let id2 = store
            .upsert_secret(
                org_id,
                SecretScopeType::Provider,
                Some(provider_scope),
                "api_key",
                b"sk-rotated-key",
                None,
            )
            .await?;
        assert_eq!(id1, id2);

        let pt2 = store
            .get_secret_by_name(
                org_id,
                SecretScopeType::Provider,
                Some(provider_scope),
                "api_key",
            )
            .await?;
        assert_eq!(pt2, b"sk-rotated-key");

        let deleted = store.delete_secret(org_id, id1).await?;
        assert!(deleted);
        assert!(matches!(
            store.get_secret_plaintext(org_id, id1).await,
            Err(AppError::NotFound(_))
        ));

        // Clean up temporary test org.
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
