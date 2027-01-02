//! Updater service managing manifest checks, PostgreSQL release caching, and update job ledger.

use std::future::Future;
use std::str::FromStr;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::netsec::{build_safe_http_client, validate_outbound_url_with_dns};
use fdbase_proto::dto::updater::{
    DEPLOYMENT_MODE_BINARY, DEPLOYMENT_MODE_DOCKER, UPDATE_STATUS_AVAILABLE,
    UPDATE_STATUS_CHECK_FAILED, UPDATE_STATUS_UNCONFIGURED, UPDATE_STATUS_UP_TO_DATE,
    UpdateCheckResponse, UpdateJobSummary,
};
use fdbase_proto::{AppError, UpdateJobId, UpdateJobStatus, UpdateMode, UserId};
use sqlx::Row;
use sqlx::types::Json;
use tracing::warn;
use uuid::Uuid;

use crate::crypto::KeyRing;
use crate::manifest::{
    ManifestVerifyPolicy, SemVer, SignedReleaseManifest, is_newer_version,
    verify_and_parse_signed_manifest,
};
pub use crate::runtime::{
    CutOffActivitySnapshot, CutOffBlocker, CutOffDecision, CutOffWaitConfig, MAX_WHATS_NEW_BYTES,
    validate_whats_new_budget,
};
use crate::runtime::{detect_deployment_mode, sanitize_check_error};
use crate::state_machine::{ApplyUpdateOutcome, UpdateProgressSnapshot, UpdateStateMachine};

/// Continuous update service coordinating manifest discovery, DB caching, and job tracking.
#[derive(Debug, Clone)]
pub struct UpdaterService {
    db: Option<DbPool>,
    current_version: String,
    channel: String,
    manifest_url: Option<String>,
    public_key_b64: Option<String>,
    keyring: Option<KeyRing>,
    min_seq: u64,
    require_manifest_sig: bool,
    http: reqwest::Client,
    allow_private_manifest_url: bool,
    deployment_mode: Option<String>,
    state_machine: UpdateStateMachine,
}

impl UpdaterService {
    /// Creates an `UpdaterService` for the given `current_version` on the `"stable"` channel.
    pub fn new(current_version: impl Into<String>) -> Result<Self, AppError> {
        let current_version = current_version.into();
        let _ = SemVer::parse(&current_version)?;
        let http = build_safe_http_client(false, Duration::from_secs(15))?;
        let state_machine = UpdateStateMachine::new(&current_version);
        Ok(Self {
            db: None,
            current_version,
            channel: "stable".to_string(),
            manifest_url: None,
            public_key_b64: None,
            keyring: None,
            min_seq: 0,
            require_manifest_sig: false,
            http,
            allow_private_manifest_url: false,
            deployment_mode: None,
            state_machine,
        })
    }

    #[must_use]
    pub fn with_db(mut self, db: DbPool) -> Self {
        self.db = Some(db);
        self
    }

    #[must_use]
    pub fn with_channel(mut self, channel: impl Into<String>) -> Self {
        let ch = channel.into();
        if !ch.trim().is_empty() {
            self.channel = ch.trim().to_string();
        }
        self
    }

    #[must_use]
    pub fn with_manifest_url(mut self, manifest_url: impl Into<String>) -> Self {
        let url = manifest_url.into();
        self.manifest_url = if url.trim().is_empty() {
            None
        } else {
            Some(url.trim().to_string())
        };
        self
    }

    #[must_use]
    pub fn with_public_key_b64(mut self, public_key_b64: impl Into<String>) -> Self {
        let key = public_key_b64.into();
        self.public_key_b64 = if key.trim().is_empty() {
            None
        } else {
            Some(key.trim().to_string())
        };
        self
    }

    /// Configures a full [`KeyRing`] (supporting SPKI PEM, rotation, and revocation).
    #[must_use]
    pub fn with_keyring(mut self, keyring: KeyRing) -> Self {
        self.keyring = Some(keyring);
        self
    }

    /// Configures the minimum accepted monotonic release manifest `seq` (anti-rollback).
    #[must_use]
    pub const fn with_min_seq(mut self, min_seq: u64) -> Self {
        self.min_seq = min_seq;
        self
    }

    /// Enforces that remote manifests MUST carry a valid detached `.sig` signature (fail closed).
    #[must_use]
    pub const fn with_require_manifest_sig(mut self, require: bool) -> Self {
        self.require_manifest_sig = require;
        self
    }

    /// Explicitly allows private/loopback manifest URLs (intended only for local dev or tests).
    #[must_use]
    pub const fn with_allow_private_manifest_url(mut self, allow: bool) -> Self {
        self.allow_private_manifest_url = allow;
        self
    }

    /// Explicitly overrides detected deployment mode (`"binary"` or `"docker"`).
    #[must_use]
    pub fn with_deployment_mode(mut self, mode: impl Into<String>) -> Self {
        let normalized = mode.into().trim().to_ascii_lowercase();
        self.deployment_mode = match normalized.as_str() {
            DEPLOYMENT_MODE_DOCKER | "container" => Some(DEPLOYMENT_MODE_DOCKER.to_string()),
            DEPLOYMENT_MODE_BINARY | "native" => Some(DEPLOYMENT_MODE_BINARY.to_string()),
            _ => None,
        };
        self
    }

    /// Returns the effective deployment mode (`"binary"` or `"docker"`).
    #[must_use]
    pub fn deployment_mode(&self) -> String {
        self.deployment_mode
            .clone()
            .unwrap_or_else(detect_deployment_mode)
    }

    #[must_use]
    pub fn current_version(&self) -> &str {
        &self.current_version
    }

    #[must_use]
    pub fn channel(&self) -> &str {
        &self.channel
    }

    #[must_use]
    pub fn manifest_url(&self) -> Option<&str> {
        self.manifest_url.as_deref()
    }

    #[must_use]
    pub fn public_key_b64(&self) -> Option<&str> {
        self.public_key_b64.as_deref()
    }

    #[must_use]
    pub fn keyring(&self) -> Option<&KeyRing> {
        self.keyring.as_ref()
    }

    #[must_use]
    pub const fn min_seq(&self) -> u64 {
        self.min_seq
    }

    #[must_use]
    pub const fn require_manifest_sig(&self) -> bool {
        self.require_manifest_sig
    }

    /// Returns the live in-app update progress snapshot.
    pub async fn progress_snapshot(&self) -> UpdateProgressSnapshot {
        self.state_machine.snapshot().await
    }

    /// Returns a handle to the underlying update state machine.
    #[must_use]
    pub fn state_machine(&self) -> &UpdateStateMachine {
        &self.state_machine
    }

    /// Verifies a raw manifest payload and detached Ed25519 signature against the configured
    /// keyring (or explicit override public key) and anti-rollback policy.
    pub fn verify_signed_manifest_bytes(
        &self,
        raw_manifest_bytes: &[u8],
        detached_sig_b64: &str,
        override_public_key: Option<&str>,
        require_expires_at: bool,
    ) -> Result<SignedReleaseManifest, AppError> {
        let keyring = match override_public_key.map(str::trim).filter(|s| !s.is_empty()) {
            Some(pk) => KeyRing::from_single_key("override", pk),
            None => self.effective_keyring().ok_or_else(|| {
                AppError::Config(
                    "no Ed25519 public key or keyring configured for manifest verification".into(),
                )
            })?,
        };
        let policy = ManifestVerifyPolicy {
            min_seq: self.min_seq,
            now: Utc::now(),
            require_expires_at,
        };
        verify_and_parse_signed_manifest(raw_manifest_bytes, detached_sig_b64, &keyring, &policy)
    }

    /// Downloads a verified release artifact from `artifact_url`, checks SHA-256 + Ed25519,
    /// atomically swaps `target_binary_path`, and automatically rolls back if `healthz_url`
    /// fails its liveness probe.
    #[allow(clippy::too_many_arguments)] // reason: full verified download-stage-apply-rollback entry point
    pub async fn download_and_apply_with_rollback(
        &self,
        target_version: &str,
        artifact_url: &str,
        expected_sha256: &str,
        signature_b64: &str,
        override_public_key: Option<&str>,
        target_binary_path: &std::path::Path,
        healthz_url: Option<&str>,
        health_timeout: Duration,
    ) -> Result<ApplyUpdateOutcome, AppError> {
        let validated =
            validate_outbound_url_with_dns(artifact_url, self.allow_private_manifest_url)?;
        let public_key = override_public_key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(self.public_key_b64.as_deref())
            .ok_or_else(|| {
                AppError::Config(
                    "no Ed25519 public key configured for artifact signature verification".into(),
                )
            })?;

        self.state_machine
            .begin_download(target_version, None)
            .await;
        let client = if self.allow_private_manifest_url {
            build_safe_http_client(true, Duration::from_secs(60))?
        } else {
            self.http.clone()
        };

        let resp = match client.get(validated.as_str()).send().await {
            Ok(r) => r,
            Err(err) => {
                let msg = format!("artifact download request failed: {err}");
                self.state_machine.mark_failed(&msg).await;
                return Err(AppError::Internal(msg));
            }
        };
        if !resp.status().is_success() {
            let msg = format!("artifact download returned HTTP {}", resp.status());
            self.state_machine.mark_failed(&msg).await;
            return Err(AppError::Internal(msg));
        }
        let total_len = resp.content_length();
        self.state_machine
            .begin_download(target_version, total_len)
            .await;
        let bytes = match resp.bytes().await {
            Ok(b) => b,
            Err(err) => {
                let msg = format!("failed reading artifact download stream: {err}");
                self.state_machine.mark_failed(&msg).await;
                return Err(AppError::Internal(msg));
            }
        };
        self.state_machine
            .update_download_progress(bytes.len() as u64, total_len.or(Some(bytes.len() as u64)))
            .await;

        let artifact_path = std::path::Path::new(validated.path());
        self.state_machine
            .stage_apply_and_verify_with_rollback(
                target_version,
                artifact_path,
                &bytes,
                expected_sha256,
                public_key,
                signature_b64,
                target_binary_path,
                healthz_url,
                health_timeout,
            )
            .await
    }

    fn effective_keyring(&self) -> Option<KeyRing> {
        if let Some(ref kr) = self.keyring {
            return Some(kr.clone());
        }
        self.public_key_b64
            .as_deref()
            .map(|pk| KeyRing::from_single_key("default", pk))
    }

    /// Checks for a newer release using this service's configured channel and manifest URL.
    pub async fn check_for_updates(&self) -> Result<UpdateCheckResponse, AppError> {
        self.check_for_updates_with_overrides(None, None).await
    }

    /// Checks for a newer release with optional per-call channel and manifest URL overrides
    /// (precedence: non-empty override -> `UpdaterService` configured value).
    ///
    /// Security rejections (`AppError::Forbidden`) and failures when `require_manifest_sig` is
    /// enabled always fail closed. Otherwise returns honest status semantics (`"available"`,
    /// `"up_to_date"`, `"unconfigured"`, or `"check_failed"`).
    pub async fn check_for_updates_with_overrides(
        &self,
        channel_override: Option<&str>,
        manifest_url_override: Option<&str>,
    ) -> Result<UpdateCheckResponse, AppError> {
        let checked_at = Some(Utc::now());
        let deployment_mode = self.deployment_mode();
        let effective_channel = channel_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(self.channel.as_str());
        let effective_manifest_url = manifest_url_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(self.manifest_url.as_deref());

        let mut checked_source_url: Option<String> = None;
        let mut remote_failure_reason: Option<String> = None;

        if let Some(raw_url) = effective_manifest_url {
            let validated =
                validate_outbound_url_with_dns(raw_url, self.allow_private_manifest_url)?;
            checked_source_url = Some(validated.to_string());

            match self.fetch_remote_manifest(validated.as_str()).await {
                Ok(manifest) => {
                    if self.db.is_some()
                        && let Err(err) = self.cache_release(&manifest).await
                    {
                        warn!(error = %err, version = %manifest.version, "failed to cache release manifest in DB");
                    }
                    return self.build_check_response(
                        &manifest,
                        checked_source_url,
                        checked_at,
                        deployment_mode,
                    );
                }
                Err(err @ AppError::Forbidden(_)) => return Err(err),
                Err(err) if self.require_manifest_sig => return Err(err),
                Err(err) => {
                    warn!(url = %validated, error = %err, "remote manifest fetch failed; falling back to local cache");
                    remote_failure_reason = Some(sanitize_check_error(&err));
                }
            }
        }

        if let Some(cached) = self
            .latest_cached_release_for_channel(effective_channel)
            .await?
        {
            return self.build_check_response(
                &cached,
                checked_source_url,
                checked_at,
                deployment_mode,
            );
        }

        let (status, message) = match remote_failure_reason {
            Some(reason) => (UPDATE_STATUS_CHECK_FAILED, Some(reason)),
            None => (
                UPDATE_STATUS_UNCONFIGURED,
                Some("No update manifest URL configured".to_string()),
            ),
        };

        Ok(UpdateCheckResponse {
            current_version: self.current_version.clone(),
            latest_version: None,
            update_available: false,
            notes_md: String::new(),
            published_at: None,
            channel: effective_channel.to_string(),
            status: status.to_string(),
            checked_at,
            source_url: checked_source_url,
            message,
            deployment_mode,
        })
    }

    async fn fetch_remote_manifest(&self, url: &str) -> Result<SignedReleaseManifest, AppError> {
        let client = if self.allow_private_manifest_url {
            build_safe_http_client(true, Duration::from_secs(15))?
        } else {
            self.http.clone()
        };

        let effective_keyring = self.effective_keyring();
        if self.require_manifest_sig && effective_keyring.is_none() {
            return Err(AppError::Forbidden(
                "manifest signature verification required but no public key or keyring configured"
                    .into(),
            ));
        }

        let resp =
            client.get(url).send().await.map_err(|err| {
                AppError::Internal(format!("manifest HTTP request failed: {err}"))
            })?;
        let status = resp.status();
        if !status.is_success() {
            return Err(AppError::Internal(format!(
                "manifest endpoint returned HTTP {status}"
            )));
        }
        let raw_bytes = resp
            .bytes()
            .await
            .map_err(|err| AppError::Internal(format!("failed to read manifest body: {err}")))?;

        if let Some(keyring) = effective_keyring {
            let sig_url = format!("{url}.sig");
            let validated_sig_url =
                validate_outbound_url_with_dns(&sig_url, self.allow_private_manifest_url)?;

            let sig_resp = client.get(validated_sig_url.as_str()).send().await;
            match sig_resp {
                Ok(resp) if resp.status().is_success() => {
                    let sig_text = resp.text().await.map_err(|err| {
                        AppError::Forbidden(format!(
                            "failed to read detached manifest signature: {err}"
                        ))
                    })?;
                    let policy = ManifestVerifyPolicy {
                        min_seq: self.min_seq,
                        now: Utc::now(),
                        require_expires_at: false,
                    };
                    return verify_and_parse_signed_manifest(
                        &raw_bytes,
                        sig_text.trim(),
                        &keyring,
                        &policy,
                    );
                }
                Ok(resp) => {
                    if self.require_manifest_sig {
                        return Err(AppError::Forbidden(format!(
                            "required detached manifest signature unavailable (HTTP {})",
                            resp.status()
                        )));
                    }
                    warn!(
                        url = %validated_sig_url,
                        status = %resp.status(),
                        "detached manifest signature not found; continuing without signature because require_manifest_sig is false"
                    );
                }
                Err(err) => {
                    if self.require_manifest_sig {
                        return Err(AppError::Forbidden(format!(
                            "failed to fetch required detached manifest signature: {err}"
                        )));
                    }
                    warn!(
                        url = %validated_sig_url,
                        error = %err,
                        "detached manifest signature fetch failed; continuing without signature because require_manifest_sig is false"
                    );
                }
            }
        }

        let manifest: SignedReleaseManifest = serde_json::from_slice(&raw_bytes)
            .map_err(|err| AppError::BadRequest(format!("invalid release manifest JSON: {err}")))?;
        if manifest.seq < self.min_seq {
            return Err(AppError::Forbidden(format!(
                "release manifest seq rollback detected: got {}, minimum required {}",
                manifest.seq, self.min_seq
            )));
        }
        Ok(manifest)
    }

    fn build_check_response(
        &self,
        manifest: &SignedReleaseManifest,
        source_url: Option<String>,
        checked_at: Option<DateTime<Utc>>,
        deployment_mode: String,
    ) -> Result<UpdateCheckResponse, AppError> {
        let update_available = is_newer_version(&self.current_version, &manifest.version)?;
        let status = if update_available {
            UPDATE_STATUS_AVAILABLE
        } else {
            UPDATE_STATUS_UP_TO_DATE
        };
        Ok(UpdateCheckResponse {
            current_version: self.current_version.clone(),
            latest_version: Some(manifest.version.clone()),
            update_available,
            notes_md: manifest.notes_md.clone(),
            published_at: Some(manifest.published_at),
            channel: manifest.channel.clone(),
            status: status.to_string(),
            checked_at,
            source_url,
            message: None,
            deployment_mode,
        })
    }

    /// Upserts a [`SignedReleaseManifest`] into `update_releases`.
    pub async fn cache_release(&self, manifest: &SignedReleaseManifest) -> Result<(), AppError> {
        let db = self.require_db()?;
        sqlx::query(
            r#"
            INSERT INTO update_releases (version, channel, notes_md, manifest_json, published_at)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (version) DO UPDATE SET
                channel = EXCLUDED.channel,
                notes_md = EXCLUDED.notes_md,
                manifest_json = EXCLUDED.manifest_json,
                published_at = EXCLUDED.published_at,
                discovered_at = now()
            "#,
        )
        .bind(&manifest.version)
        .bind(&manifest.channel)
        .bind(&manifest.notes_md)
        .bind(Json(manifest))
        .bind(manifest.published_at)
        .execute(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to upsert update_releases: {err}")))?;
        Ok(())
    }

    async fn latest_cached_release_for_channel(
        &self,
        channel: &str,
    ) -> Result<Option<SignedReleaseManifest>, AppError> {
        let Some(db) = self.db.as_ref() else {
            return Ok(None);
        };
        let row = sqlx::query(
            r#"
            SELECT manifest_json
            FROM update_releases
            WHERE channel = $1
            ORDER BY published_at DESC NULLS LAST, discovered_at DESC
            LIMIT 1
            "#,
        )
        .bind(channel)
        .fetch_optional(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to query cached release: {err}")))?;

        match row {
            Some(r) => {
                let manifest: Json<SignedReleaseManifest> =
                    r.try_get("manifest_json").map_err(|err| {
                        AppError::Internal(format!(
                            "invalid manifest_json in update_releases: {err}"
                        ))
                    })?;
                Ok(Some(manifest.0))
            }
            None => Ok(None),
        }
    }

    /// Looks up a cached release manifest by version (tolerating an optional leading `v`).
    pub async fn get_cached_release_by_version(
        &self,
        version: &str,
    ) -> Result<Option<SignedReleaseManifest>, AppError> {
        let Some(db) = self.db.as_ref() else {
            return Ok(None);
        };
        let trimmed = version.trim();
        let without_v = trimmed.strip_prefix('v').unwrap_or(trimmed);
        let with_v = format!("v{without_v}");
        let row = sqlx::query(
            r#"
            SELECT manifest_json
            FROM update_releases
            WHERE version = $1 OR version = $2 OR version = $3
            LIMIT 1
            "#,
        )
        .bind(trimmed)
        .bind(without_v)
        .bind(with_v)
        .fetch_optional(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to query cached release: {err}")))?;

        match row {
            Some(r) => {
                let manifest: Json<SignedReleaseManifest> =
                    r.try_get("manifest_json").map_err(|err| {
                        AppError::Internal(format!(
                            "invalid manifest_json in update_releases: {err}"
                        ))
                    })?;
                Ok(Some(manifest.0))
            }
            None => Ok(None),
        }
    }

    /// Lists cached release manifests ordered by most recent publication date.
    pub async fn list_releases(&self, limit: i64) -> Result<Vec<SignedReleaseManifest>, AppError> {
        let Some(db) = self.db.as_ref() else {
            return Ok(Vec::new());
        };
        let clamped = limit.clamp(1, 200);
        let rows = sqlx::query(
            r#"
            SELECT manifest_json
            FROM update_releases
            ORDER BY published_at DESC NULLS LAST, discovered_at DESC
            LIMIT $1
            "#,
        )
        .bind(clamped)
        .fetch_all(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list update_releases: {err}")))?;

        let mut releases = Vec::with_capacity(rows.len());
        for row in rows {
            let manifest: Json<SignedReleaseManifest> =
                row.try_get("manifest_json").map_err(|err| {
                    AppError::Internal(format!("invalid manifest_json in update_releases: {err}"))
                })?;
            releases.push(manifest.0);
        }
        Ok(releases)
    }

    /// Lists persisted update execution jobs ordered from newest to oldest.
    pub async fn list_jobs(&self, limit: i64) -> Result<Vec<UpdateJobSummary>, AppError> {
        let Some(db) = self.db.as_ref() else {
            return Ok(Vec::new());
        };
        let clamped = limit.clamp(1, 200);
        let rows = sqlx::query(
            r#"
            SELECT id, from_version, to_version, mode, status, backup_ref,
                   error_message, started_by, started_at, finished_at
            FROM update_jobs
            ORDER BY started_at DESC
            LIMIT $1
            "#,
        )
        .bind(clamped)
        .fetch_all(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list update_jobs: {err}")))?;

        let mut jobs = Vec::with_capacity(rows.len());
        for row in rows {
            jobs.push(decode_job_row(&row)?);
        }
        Ok(jobs)
    }

    /// Records a newly started update job in `update_jobs`.
    pub async fn record_update_job(
        &self,
        from_version: &str,
        to_version: &str,
        mode: UpdateMode,
        status: UpdateJobStatus,
        backup_ref: Option<&str>,
        started_by: Option<UserId>,
    ) -> Result<UpdateJobSummary, AppError> {
        let db = self.require_db()?;
        let row = sqlx::query(
            r#"
            INSERT INTO update_jobs (from_version, to_version, mode, status, backup_ref, started_by)
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING id, from_version, to_version, mode, status, backup_ref,
                      error_message, started_by, started_at, finished_at
            "#,
        )
        .bind(from_version)
        .bind(to_version)
        .bind(mode.as_str())
        .bind(status.as_str())
        .bind(backup_ref)
        .bind(started_by.map(|u| u.as_uuid()))
        .fetch_one(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to insert update_job: {err}")))?;

        decode_job_row(&row)
    }

    /// Marks an existing update job as finished (e.g., `succeeded`, `rolled_back`, or `failed`).
    pub async fn finish_update_job(
        &self,
        job_id: UpdateJobId,
        status: UpdateJobStatus,
        backup_ref: Option<&str>,
        error_message: Option<&str>,
    ) -> Result<UpdateJobSummary, AppError> {
        let db = self.require_db()?;
        let row = sqlx::query(
            r#"
            UPDATE update_jobs
            SET status = $2,
                backup_ref = COALESCE($3, backup_ref),
                error_message = $4,
                finished_at = now()
            WHERE id = $1
            RETURNING id, from_version, to_version, mode, status, backup_ref,
                      error_message, started_by, started_at, finished_at
            "#,
        )
        .bind(job_id.as_uuid())
        .bind(status.as_str())
        .bind(backup_ref)
        .bind(error_message)
        .fetch_optional(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to update update_job: {err}")))?;

        match row {
            Some(r) => decode_job_row(&r),
            None => Err(AppError::NotFound(format!(
                "update job '{job_id}' not found"
            ))),
        }
    }

    /// Evaluates whether an upgrade cut-off can proceed immediately for the given runtime snapshot.
    #[must_use]
    pub fn evaluate_cut_off(snapshot: &CutOffActivitySnapshot) -> CutOffDecision {
        snapshot.evaluate()
    }

    /// Waits for non-interruptible workloads (active recordings, unshimmed turns, active
    /// migrations) to finish before cutting over to a new binary.
    ///
    /// Turns protected by `agent-shim` never block cut-off. If `config.max_wait` expires while
    /// non-interruptible work is still active, returns [`CutOffDecision::Wait`] instead of
    /// force-killing active user sessions.
    pub async fn wait_for_cut_off<F, Fut>(
        &self,
        config: CutOffWaitConfig,
        mut probe: F,
    ) -> CutOffDecision
    where
        F: FnMut() -> Fut,
        Fut: Future<Output = CutOffActivitySnapshot>,
    {
        let poll_interval = if config.poll_interval.is_zero() {
            Duration::from_millis(10)
        } else {
            config.poll_interval
        };
        let deadline = Instant::now() + config.max_wait;

        loop {
            let snapshot = probe().await;
            let decision = snapshot.evaluate();
            if matches!(decision, CutOffDecision::Proceed { .. }) {
                return decision;
            }
            let now = Instant::now();
            if now >= deadline {
                return decision;
            }
            let remaining = deadline.saturating_duration_since(now);
            tokio::time::sleep(poll_interval.min(remaining)).await;
        }
    }

    fn require_db(&self) -> Result<&DbPool, AppError> {
        self.db
            .as_ref()
            .ok_or_else(|| AppError::Config("updater database pool is not configured".to_string()))
    }
}

fn decode_job_row(row: &sqlx::postgres::PgRow) -> Result<UpdateJobSummary, AppError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.id: {err}")))?;
    let from_version: String = row
        .try_get("from_version")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.from_version: {err}")))?;
    let to_version: String = row
        .try_get("to_version")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.to_version: {err}")))?;
    let mode_raw: String = row
        .try_get("mode")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.mode: {err}")))?;
    let status_raw: String = row
        .try_get("status")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.status: {err}")))?;
    let backup_ref: Option<String> = row
        .try_get("backup_ref")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.backup_ref: {err}")))?;
    let error_message: Option<String> = row
        .try_get("error_message")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.error_message: {err}")))?;
    let started_by: Option<Uuid> = row
        .try_get("started_by")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.started_by: {err}")))?;
    let started_at: DateTime<Utc> = row
        .try_get("started_at")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.started_at: {err}")))?;
    let finished_at: Option<DateTime<Utc>> = row
        .try_get("finished_at")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.finished_at: {err}")))?;

    Ok(UpdateJobSummary {
        id: UpdateJobId::from_uuid(id),
        from_version,
        to_version,
        mode: UpdateMode::from_str(&mode_raw)?,
        status: UpdateJobStatus::from_str(&status_raw)?,
        backup_ref,
        error_message,
        started_by: started_by.map(UserId::from_uuid),
        started_at,
        finished_at,
    })
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use chrono::Duration as ChronoDuration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::crypto::{encode_spki_pem, generate_keypair, sign_bytes};
    use crate::manifest::ReleaseArtifact;

    fn test_url(scheme: &str, authority: &str, path: &str) -> String {
        format!("{scheme}://{authority}{path}")
    }

    async fn spawn_manifest_server(
        manifest_body: Vec<u8>,
        sig_body: Option<String>,
        requests: usize,
    ) -> Result<(String, tokio::task::JoinHandle<()>), std::io::Error> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let url = test_url("http", &addr.to_string(), "/release.json");

        let handle = tokio::spawn(async move {
            for _ in 0..requests {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut buf = [0u8; 2048];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    if first_line.contains("/release.json.sig") {
                        if let Some(ref sig) = sig_body {
                            let header =
                                format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", sig.len());
                            let _ = stream.write_all(header.as_bytes()).await;
                            let _ = stream.write_all(sig.as_bytes()).await;
                        } else {
                            let _ = stream
                                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                                .await;
                        }
                    } else {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                            manifest_body.len()
                        );
                        let _ = stream.write_all(header.as_bytes()).await;
                        let _ = stream.write_all(&manifest_body).await;
                    }
                    let _ = stream.shutdown().await;
                }
            }
        });
        Ok((url, handle))
    }

    #[tokio::test]
    async fn unconfigured_service_returns_no_update_and_empty_lists()
    -> Result<(), Box<dyn std::error::Error>> {
        let svc = UpdaterService::new("0.1.0")?.with_deployment_mode("binary");
        let check = svc.check_for_updates().await?;
        assert_eq!(check.current_version, "0.1.0");
        assert_eq!(check.latest_version, None);
        assert!(!check.update_available);
        assert_eq!(check.channel, "stable");
        assert_eq!(check.status, UPDATE_STATUS_UNCONFIGURED);
        assert!(check.checked_at.is_some());
        assert_eq!(check.source_url, None);
        assert_eq!(
            check.message.as_deref(),
            Some("No update manifest URL configured")
        );
        assert_eq!(check.deployment_mode, DEPLOYMENT_MODE_BINARY);

        assert!(svc.list_releases(10).await?.is_empty());
        assert!(svc.list_jobs(10).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn check_returns_honest_check_failed_up_to_date_and_overrides()
    -> Result<(), Box<dyn std::error::Error>> {
        // 1) Unreachable remote manifest (require_manifest_sig == false) -> check_failed (NOT up_to_date).
        let dead = TcpListener::bind("127.0.0.1:0").await?;
        let dead_addr = dead.local_addr()?;
        drop(dead);
        let dead_url = test_url("http", &dead_addr.to_string(), "/manifest.json");

        let svc = UpdaterService::new("1.0.0")?
            .with_allow_private_manifest_url(true)
            .with_deployment_mode("docker");
        let failed = svc
            .check_for_updates_with_overrides(Some("beta"), Some(&dead_url))
            .await?;
        assert_eq!(failed.status, UPDATE_STATUS_CHECK_FAILED);
        assert!(!failed.update_available);
        assert_eq!(failed.latest_version, None);
        assert_eq!(failed.channel, "beta");
        assert_eq!(failed.source_url.as_deref(), Some(dead_url.as_str()));
        assert!(failed.checked_at.is_some());
        assert!(
            failed
                .message
                .as_deref()
                .is_some_and(|m| !m.is_empty() && m.contains("manifest HTTP request failed"))
        );
        assert_eq!(failed.deployment_mode, DEPLOYMENT_MODE_DOCKER);

        // 2) Verified remote manifest with current >= latest -> up_to_date.
        let same_manifest = SignedReleaseManifest {
            version: "1.0.0".to_string(),
            channel: "beta".to_string(),
            min_compatible_version: "1.0.0".to_string(),
            published_at: Utc::now(),
            seq: 1,
            expires_at: None,
            key_id: None,
            notes_md: "Current release".to_string(),
            artifacts: vec![],
        };
        let raw = serde_json::to_vec(&same_manifest)?;
        let (ok_url, handle) = spawn_manifest_server(raw, None, 1).await?;

        let up_to_date = svc
            .check_for_updates_with_overrides(Some("beta"), Some(&ok_url))
            .await?;
        assert_eq!(up_to_date.status, UPDATE_STATUS_UP_TO_DATE);
        assert!(!up_to_date.update_available);
        assert_eq!(up_to_date.latest_version.as_deref(), Some("1.0.0"));
        assert_eq!(up_to_date.source_url.as_deref(), Some(ok_url.as_str()));
        assert_eq!(up_to_date.message, None);
        assert!(up_to_date.checked_at.is_some());
        let _ = handle.await;

        Ok(())
    }

    #[tokio::test]
    async fn blocks_ssrf_private_manifest_url_by_default() -> Result<(), Box<dyn std::error::Error>>
    {
        let ssrf_url = test_url("http", "127.0.0.1:9999", "/release.json");
        let svc = UpdaterService::new("0.1.0")?.with_manifest_url(ssrf_url);
        let err = svc.check_for_updates().await;
        assert!(matches!(err, Err(AppError::Forbidden(_))));
        Ok(())
    }

    #[tokio::test]
    async fn verifies_detached_sig_pre_parse_and_fails_closed_on_missing_or_rollback()
    -> Result<(), Box<dyn std::error::Error>> {
        let (sec, pub_b64) = generate_keypair();
        let pub_pem = encode_spki_pem(&pub_b64)?;
        let keyring = KeyRing::from_single_key("rel-key", &pub_pem);

        let manifest = SignedReleaseManifest {
            version: "0.3.0-rc.2".to_string(),
            channel: "stable".to_string(),
            min_compatible_version: "0.1.0".to_string(),
            published_at: Utc::now(),
            seq: 10,
            expires_at: Some(Utc::now() + ChronoDuration::hours(12)),
            key_id: Some("rel-key".to_string()),
            notes_md: "Signed release".to_string(),
            artifacts: vec![],
        };
        let raw = serde_json::to_vec(&manifest)?;
        let sig = sign_bytes(&sec, &raw)?;

        // 1) Valid signed manifest succeeds.
        let (url, handle) = spawn_manifest_server(raw.clone(), Some(sig.clone()), 2).await?;
        let svc = UpdaterService::new("0.3.0-rc.1")?
            .with_manifest_url(&url)
            .with_allow_private_manifest_url(true)
            .with_keyring(keyring.clone())
            .with_min_seq(10)
            .with_require_manifest_sig(true);
        let check = svc.check_for_updates().await?;
        assert!(check.update_available);
        assert_eq!(check.status, UPDATE_STATUS_AVAILABLE);
        assert_eq!(check.latest_version.as_deref(), Some("0.3.0-rc.2"));
        assert_eq!(check.source_url.as_deref(), Some(url.as_str()));
        assert!(check.checked_at.is_some());
        let _ = handle.await;

        // 2) Missing .sig fails closed when require_manifest_sig == true.
        let (url2, handle2) = spawn_manifest_server(raw.clone(), None, 2).await?;
        let svc_missing = UpdaterService::new("0.3.0-rc.1")?
            .with_manifest_url(&url2)
            .with_allow_private_manifest_url(true)
            .with_keyring(keyring.clone())
            .with_require_manifest_sig(true);
        assert!(matches!(
            svc_missing.check_for_updates().await,
            Err(AppError::Forbidden(_))
        ));
        let _ = handle2.await;

        // 3) Seq rollback fails closed.
        let (url3, handle3) = spawn_manifest_server(raw, Some(sig), 2).await?;
        let svc_rollback = UpdaterService::new("0.3.0-rc.1")?
            .with_manifest_url(&url3)
            .with_allow_private_manifest_url(true)
            .with_keyring(keyring)
            .with_min_seq(11)
            .with_require_manifest_sig(true);
        assert!(matches!(
            svc_rollback.check_for_updates().await,
            Err(AppError::Forbidden(_))
        ));
        let _ = handle3.await;
        Ok(())
    }

    #[tokio::test]
    async fn pg17_persists_update_releases_and_update_jobs_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let unique_channel = format!("test-{}", Uuid::new_v4().simple());
        let unique_version = format!("99.0.1-{}", Uuid::new_v4().simple());
        let svc = UpdaterService::new("0.1.0")?
            .with_db(db.clone())
            .with_channel(&unique_channel);

        let manifest = SignedReleaseManifest {
            version: unique_version.clone(),
            channel: unique_channel.clone(),
            min_compatible_version: "0.1.0".to_string(),
            published_at: Utc::now(),
            seq: 1,
            expires_at: None,
            key_id: None,
            notes_md: "Integration test release".to_string(),
            artifacts: vec![ReleaseArtifact {
                os: "linux".to_string(),
                arch: "amd64".to_string(),
                url: "/releases/test/fdbased".to_string(),
                sha256: "b".repeat(64),
                signature_b64: "c2ln".to_string(),
                size_bytes: 1024,
            }],
        };

        svc.cache_release(&manifest).await?;

        // Unconfigured manifest_url should fall back to cached DB release for this channel.
        let check = svc.check_for_updates().await?;
        assert!(check.update_available);
        assert_eq!(
            check.latest_version.as_deref(),
            Some(unique_version.as_str())
        );
        assert_eq!(check.channel, unique_channel);

        let releases = svc.list_releases(50).await?;
        assert!(releases.iter().any(|r| r.version == unique_version));

        // Record and finish an update job.
        let started = svc
            .record_update_job(
                "0.1.0",
                &unique_version,
                UpdateMode::Binary,
                UpdateJobStatus::Applying,
                Some("/tmp/fdbased.bak"),
                None,
            )
            .await?;
        assert_eq!(started.status, UpdateJobStatus::Applying);
        assert!(started.finished_at.is_none());

        let finished = svc
            .finish_update_job(started.id, UpdateJobStatus::Succeeded, None, None)
            .await?;
        assert_eq!(finished.id, started.id);
        assert_eq!(finished.status, UpdateJobStatus::Succeeded);
        assert_eq!(finished.backup_ref.as_deref(), Some("/tmp/fdbased.bak"));
        assert!(finished.finished_at.is_some());

        let jobs = svc.list_jobs(50).await?;
        assert!(
            jobs.iter()
                .any(|j| j.id == started.id && j.status == UpdateJobStatus::Succeeded)
        );

        // Clean up test rows to keep dev DB tidy.
        let _ = sqlx::query("DELETE FROM update_jobs WHERE id = $1")
            .bind(started.id.as_uuid())
            .execute(db.pool())
            .await;
        let _ = sqlx::query("DELETE FROM update_releases WHERE version = $1")
            .bind(&unique_version)
            .execute(db.pool())
            .await;

        Ok(())
    }

    #[test]
    fn cut_off_allows_upgrade_when_only_shimmed_turns_are_running() {
        let snapshot = CutOffActivitySnapshot {
            shimmed_turns: 3,
            unshimmed_turns: 0,
            active_recordings: 0,
            active_migrations: 0,
        };
        assert_eq!(
            UpdaterService::evaluate_cut_off(&snapshot),
            CutOffDecision::Proceed {
                surviving_shimmed_turns: 3,
            }
        );
    }

    #[tokio::test]
    async fn wait_for_cut_off_defers_during_recording_and_unshimmed_turns_without_force_kill()
    -> Result<(), Box<dyn std::error::Error>> {
        let svc = UpdaterService::new("1.0.0")?;
        let blocked = CutOffActivitySnapshot {
            shimmed_turns: 2,
            unshimmed_turns: 1,
            active_recordings: 1,
            active_migrations: 1,
        };

        let decision = svc
            .wait_for_cut_off(
                CutOffWaitConfig {
                    poll_interval: Duration::from_millis(5),
                    max_wait: Duration::from_millis(25),
                },
                || {
                    let snap = blocked.clone();
                    async move { snap }
                },
            )
            .await;

        assert_eq!(
            decision,
            CutOffDecision::Wait {
                blockers: vec![
                    CutOffBlocker::ActiveRecordings(1),
                    CutOffBlocker::UnshimmedTurns(1),
                    CutOffBlocker::ActiveMigrations(1),
                ],
            }
        );
        Ok(())
    }

    #[tokio::test]
    async fn wait_for_cut_off_proceeds_once_recording_and_unshimmed_turn_complete()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::sync::atomic::AtomicUsize;

        let svc = UpdaterService::new("1.0.0")?;
        let polls = std::sync::Arc::new(AtomicUsize::new(0));
        let polls_ref = std::sync::Arc::clone(&polls);

        let decision = svc
            .wait_for_cut_off(
                CutOffWaitConfig {
                    poll_interval: Duration::from_millis(5),
                    max_wait: Duration::from_millis(200),
                },
                move || {
                    let n = polls_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    async move {
                        if n < 2 {
                            CutOffActivitySnapshot {
                                shimmed_turns: 1,
                                unshimmed_turns: 1,
                                active_recordings: 1,
                                active_migrations: 0,
                            }
                        } else {
                            CutOffActivitySnapshot {
                                shimmed_turns: 1,
                                unshimmed_turns: 0,
                                active_recordings: 0,
                                active_migrations: 0,
                            }
                        }
                    }
                },
            )
            .await;

        assert_eq!(
            decision,
            CutOffDecision::Proceed {
                surviving_shimmed_turns: 1,
            }
        );
        assert!(polls.load(std::sync::atomic::Ordering::SeqCst) >= 3);
        Ok(())
    }

    #[test]
    fn whats_new_budget_enforces_300_kib_limit() {
        let exact = "a".repeat(MAX_WHATS_NEW_BYTES);
        assert!(validate_whats_new_budget(&exact, 0).is_ok());

        let over = "a".repeat(MAX_WHATS_NEW_BYTES + 1);
        assert!(matches!(
            validate_whats_new_budget(&over, 0),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_whats_new_budget("release notes", MAX_WHATS_NEW_BYTES),
            Err(AppError::BadRequest(_))
        ));
    }
}
