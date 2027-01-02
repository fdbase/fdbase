//! In-app incremental update state machine with progress tracking and automatic rollback protection.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use fdbase_proto::AppError;
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use utoipa::ToSchema;

use crate::atomic::{
    BinarySwapConfig, atomic_swap_binary, probe_healthz, rollback_binary,
    stage_and_verify_artifact_for_target,
};
use crate::events::{
    UpdaterEventHub, build_completed_event, build_failed_event, build_rolled_back_event,
    build_verified_event, classify_updater_error_code,
};

/// Lifecycle phase of an in-app incremental update.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum UpdatePhase {
    Idle,
    Checking,
    Downloading,
    Verifying,
    Staged,
    Applying,
    HealthProbing,
    Completed,
    RolledBack,
    Failed,
}

/// Live progress snapshot exposed by `GET /api/v1/updater/progress`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateProgressSnapshot {
    pub phase: UpdatePhase,
    pub current_version: String,
    pub target_version: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub progress_percent: u8,
    pub staged_path: Option<String>,
    pub backup_path: Option<String>,
    pub rollback_performed: bool,
    pub last_error: Option<String>,
    pub updated_at: DateTime<Utc>,
}

impl UpdateProgressSnapshot {
    #[must_use]
    pub fn idle(current_version: impl Into<String>) -> Self {
        Self {
            phase: UpdatePhase::Idle,
            current_version: current_version.into(),
            target_version: None,
            downloaded_bytes: 0,
            total_bytes: None,
            progress_percent: 0,
            staged_path: None,
            backup_path: None,
            rollback_performed: false,
            last_error: None,
            updated_at: Utc::now(),
        }
    }
}

/// Outcome of executing an atomic apply with automatic rollback protection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApplyUpdateOutcome {
    pub phase: UpdatePhase,
    pub target_version: String,
    pub backup_path: String,
    pub rollback_performed: bool,
    pub message: String,
}

/// Thread-safe in-memory state machine tracking update download/verify/apply/rollback state.
#[derive(Debug, Clone)]
pub struct UpdateStateMachine {
    inner: Arc<RwLock<UpdateProgressSnapshot>>,
}

impl UpdateStateMachine {
    #[must_use]
    pub fn new(current_version: impl Into<String>) -> Self {
        Self {
            inner: Arc::new(RwLock::new(UpdateProgressSnapshot::idle(current_version))),
        }
    }

    pub async fn snapshot(&self) -> UpdateProgressSnapshot {
        self.inner.read().await.clone()
    }

    pub async fn begin_check(&self) {
        let mut guard = self.inner.write().await;
        guard.phase = UpdatePhase::Checking;
        guard.last_error = None;
        guard.updated_at = Utc::now();
    }

    pub async fn mark_idle_after_check(&self, latest_version: Option<String>) {
        let mut guard = self.inner.write().await;
        if guard.phase == UpdatePhase::Checking {
            guard.phase = UpdatePhase::Idle;
            guard.target_version = latest_version;
            guard.updated_at = Utc::now();
        }
    }

    pub async fn begin_download(&self, target_version: &str, total_bytes: Option<u64>) {
        let mut guard = self.inner.write().await;
        guard.phase = UpdatePhase::Downloading;
        guard.target_version = Some(target_version.to_string());
        guard.downloaded_bytes = 0;
        guard.total_bytes = total_bytes;
        guard.progress_percent = 0;
        guard.rollback_performed = false;
        guard.last_error = None;
        guard.updated_at = Utc::now();
    }

    pub async fn update_download_progress(&self, downloaded_bytes: u64, total_bytes: Option<u64>) {
        let mut guard = self.inner.write().await;
        guard.downloaded_bytes = downloaded_bytes;
        if total_bytes.is_some() {
            guard.total_bytes = total_bytes;
        }
        guard.progress_percent = match guard.total_bytes {
            Some(total) if total > 0 => {
                let pct = downloaded_bytes.saturating_mul(100) / total;
                u8::try_from(pct.min(100)).unwrap_or(100)
            }
            _ => 0,
        };
        guard.updated_at = Utc::now();
    }

    pub async fn mark_verifying(&self) {
        let mut guard = self.inner.write().await;
        guard.phase = UpdatePhase::Verifying;
        guard.updated_at = Utc::now();
    }

    pub async fn mark_staged(&self, staged_path: &Path) {
        let mut guard = self.inner.write().await;
        guard.phase = UpdatePhase::Staged;
        guard.progress_percent = 100;
        guard.staged_path = Some(staged_path.display().to_string());
        guard.updated_at = Utc::now();
    }

    pub async fn mark_failed(&self, err_msg: &str) {
        let mut guard = self.inner.write().await;
        guard.phase = UpdatePhase::Failed;
        guard.last_error = Some(err_msg.to_string());
        guard.updated_at = Utc::now();
    }

    /// Stages a downloaded artifact (verifying SHA-256 + Ed25519 BEFORE touching disk),
    /// atomically swaps the target binary, and optionally probes `healthz_url`.
    ///
    /// If the health probe fails after swap, automatically rolls back to the previous binary
    /// and transitions the state machine to [`UpdatePhase::RolledBack`].
    #[allow(clippy::too_many_arguments)] // reason: encapsulates complete verified stage-swap-probe-rollback transaction
    pub async fn stage_apply_and_verify_with_rollback(
        &self,
        target_version: &str,
        artifact_path: &Path,
        artifact_bytes: &[u8],
        expected_sha256: &str,
        public_key: &str,
        signature_b64: &str,
        target_binary_path: &Path,
        healthz_url: Option<&str>,
        health_timeout: Duration,
    ) -> Result<ApplyUpdateOutcome, AppError> {
        self.stage_apply_and_verify_with_rollback_observed(
            target_version,
            artifact_path,
            artifact_bytes,
            expected_sha256,
            public_key,
            signature_b64,
            target_binary_path,
            healthz_url,
            health_timeout,
            None,
            Instant::now(),
            None,
        )
        .await
    }

    /// Variant of [`Self::stage_apply_and_verify_with_rollback`] that also emits sanitized
    /// read-only ADR-0010 `updater.*` lifecycle events (`verified`, `completed`, `rolled_back`,
    /// `failed`) to `events` when attached.
    #[allow(clippy::too_many_arguments)] // reason: encapsulates complete verified stage-swap-probe-rollback transaction with event emission
    pub async fn stage_apply_and_verify_with_rollback_observed(
        &self,
        target_version: &str,
        artifact_path: &Path,
        artifact_bytes: &[u8],
        expected_sha256: &str,
        public_key: &str,
        signature_b64: &str,
        target_binary_path: &Path,
        healthz_url: Option<&str>,
        health_timeout: Duration,
        job_id: Option<&str>,
        started_at: Instant,
        events: Option<&UpdaterEventHub>,
    ) -> Result<ApplyUpdateOutcome, AppError> {
        let swap_cfg = BinarySwapConfig::for_target(target_binary_path);
        let previous_version = self.inner.read().await.current_version.clone();
        let event_job_id = job_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown");

        self.mark_verifying().await;
        if let Err(err) = stage_and_verify_artifact_for_target(
            artifact_path,
            artifact_bytes,
            expected_sha256,
            public_key,
            signature_b64,
            &swap_cfg.target_path,
            &swap_cfg.staging_path,
        ) {
            self.mark_failed(&err.to_string()).await;
            if let Some(hub) = events {
                hub.emit(build_failed_event(
                    job_id,
                    "verifying",
                    classify_updater_error_code(&err),
                    &err.to_string(),
                ));
            }
            return Err(err);
        }
        if let Some(hub) = events {
            hub.emit(build_verified_event(
                event_job_id,
                target_version,
                expected_sha256,
            ));
        }
        self.mark_staged(&swap_cfg.staging_path).await;

        {
            let mut guard = self.inner.write().await;
            guard.phase = UpdatePhase::Applying;
            guard.target_version = Some(target_version.to_string());
            guard.backup_path = Some(swap_cfg.backup_path.display().to_string());
            guard.updated_at = Utc::now();
        }

        if let Err(err) = atomic_swap_binary(&swap_cfg) {
            self.mark_failed(&err.to_string()).await;
            if let Some(hub) = events {
                hub.emit(build_failed_event(
                    job_id,
                    "applying",
                    "apply_failed",
                    &err.to_string(),
                ));
            }
            return Err(err);
        }

        if let Some(url) = healthz_url {
            {
                let mut guard = self.inner.write().await;
                guard.phase = UpdatePhase::HealthProbing;
                guard.updated_at = Utc::now();
            }

            if let Err(probe_err) =
                probe_healthz(url, health_timeout, Duration::from_millis(50)).await
            {
                let rollback_res = rollback_binary(&swap_cfg);
                let mut guard = self.inner.write().await;
                match rollback_res {
                    Ok(()) => {
                        let reason =
                            format!("health probe failed ({probe_err}); automatically rolled back");
                        guard.phase = UpdatePhase::RolledBack;
                        guard.rollback_performed = true;
                        guard.last_error = Some(reason.clone());
                        guard.updated_at = Utc::now();
                        drop(guard);
                        let backup_path_str = swap_cfg.backup_path.display().to_string();
                        if let Some(hub) = events {
                            hub.emit(build_rolled_back_event(
                                event_job_id,
                                target_version,
                                &previous_version,
                                &reason,
                                &backup_path_str,
                            ));
                        }
                        return Ok(ApplyUpdateOutcome {
                            phase: UpdatePhase::RolledBack,
                            target_version: target_version.to_string(),
                            backup_path: backup_path_str,
                            rollback_performed: true,
                            message: format!(
                                "Health probe failed after swap; automatically rolled back to previous binary: {probe_err}"
                            ),
                        });
                    }
                    Err(rb_err) => {
                        let msg = format!(
                            "health probe failed ({probe_err}) AND rollback failed ({rb_err})"
                        );
                        guard.phase = UpdatePhase::Failed;
                        guard.rollback_performed = false;
                        guard.last_error = Some(msg.clone());
                        guard.updated_at = Utc::now();
                        drop(guard);
                        if let Some(hub) = events {
                            hub.emit(build_failed_event(
                                job_id,
                                "health_probing",
                                "rollback_failed",
                                &msg,
                            ));
                        }
                        return Err(AppError::Internal(msg));
                    }
                }
            }
        }

        {
            let mut guard = self.inner.write().await;
            guard.phase = UpdatePhase::Completed;
            guard.current_version = target_version.to_string();
            guard.rollback_performed = false;
            guard.last_error = None;
            guard.updated_at = Utc::now();
        }
        if let Some(hub) = events {
            let duration_ms = u64::try_from(started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
            hub.emit(build_completed_event(
                event_job_id,
                &previous_version,
                target_version,
                duration_ms,
            ));
        }

        Ok(ApplyUpdateOutcome {
            phase: UpdatePhase::Completed,
            target_version: target_version.to_string(),
            backup_path: swap_cfg.backup_path.display().to_string(),
            rollback_performed: false,
            message: format!("Update to {target_version} applied and verified"),
        })
    }

    /// Returns the staged path currently recorded in the state machine, if any.
    pub async fn staged_path(&self) -> Option<PathBuf> {
        self.inner
            .read()
            .await
            .staged_path
            .as_deref()
            .map(PathBuf::from)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tokio::net::TcpListener;
    use uuid::Uuid;

    use super::*;
    use crate::crypto::{generate_keypair, sha256_hex, sign_bytes};

    #[tokio::test]
    async fn state_machine_rolls_back_automatically_when_health_probe_fails()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = std::env::temp_dir().join(format!("fdbase-sm-rb-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir)?;
        let target = dir.join("fdbased");
        fs::write(&target, b"binary-v1")?;

        let (sec, pub_b64) = generate_keypair();
        let new_bin = b"binary-v2-bad";
        let sha = sha256_hex(new_bin);
        let sig = sign_bytes(&sec, new_bin)?;

        // Bind then drop a listener to guarantee an unreachable health endpoint.
        let dead = TcpListener::bind("127.0.0.1:0").await?;
        let dead_addr = dead.local_addr()?;
        drop(dead);
        let dead_url = format!("http://{dead_addr}/healthz");

        let sm = UpdateStateMachine::new("1.0.0");
        sm.begin_download("1.1.0", Some(new_bin.len() as u64)).await;
        sm.update_download_progress(new_bin.len() as u64, Some(new_bin.len() as u64))
            .await;

        let outcome = sm
            .stage_apply_and_verify_with_rollback(
                "1.1.0",
                Path::new("fdbased"),
                new_bin,
                &sha,
                &pub_b64,
                &sig,
                &target,
                Some(&dead_url),
                Duration::from_millis(160),
            )
            .await?;

        assert_eq!(outcome.phase, UpdatePhase::RolledBack);
        assert!(outcome.rollback_performed);
        assert_eq!(fs::read(&target)?, b"binary-v1");

        let snap = sm.snapshot().await;
        assert_eq!(snap.phase, UpdatePhase::RolledBack);
        assert!(snap.rollback_performed);

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[tokio::test]
    async fn state_machine_completes_when_signature_valid_and_no_probe_failure()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = std::env::temp_dir().join(format!("fdbase-sm-ok-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir)?;
        let target = dir.join("fdbased");
        fs::write(&target, b"binary-v1")?;

        let (sec, pub_b64) = generate_keypair();
        let new_bin = b"binary-v2-good";
        let sha = sha256_hex(new_bin);
        let sig = sign_bytes(&sec, new_bin)?;

        let sm = UpdateStateMachine::new("1.0.0");
        let outcome = sm
            .stage_apply_and_verify_with_rollback(
                "1.1.0",
                Path::new("fdbased"),
                new_bin,
                &sha,
                &pub_b64,
                &sig,
                &target,
                None,
                Duration::from_secs(1),
            )
            .await?;

        assert_eq!(outcome.phase, UpdatePhase::Completed);
        assert!(!outcome.rollback_performed);
        assert_eq!(fs::read(&target)?, new_bin);

        let snap = sm.snapshot().await;
        assert_eq!(snap.phase, UpdatePhase::Completed);
        assert_eq!(snap.current_version, "1.1.0");

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
}
