//! Runtime deployment mode detection, check-error sanitization, release notes budget,
//! and cut-off readiness evaluation helpers.

use std::time::Duration;

use fdbase_proto::AppError;
use fdbase_proto::dto::updater::{DEPLOYMENT_MODE_BINARY, DEPLOYMENT_MODE_DOCKER};

/// Cross-client What's New payload budget (300 KiB including inline media assets).
pub const MAX_WHATS_NEW_BYTES: usize = 300 * 1024;

/// Validates that What's New release notes plus optional media payload stay within the 300 KiB cap.
pub fn validate_whats_new_budget(notes_md: &str, media_bytes: usize) -> Result<(), AppError> {
    let total = notes_md.len().saturating_add(media_bytes);
    if total > MAX_WHATS_NEW_BYTES {
        return Err(AppError::BadRequest(format!(
            "what's new payload exceeds 300 KiB budget ({total} > {MAX_WHATS_NEW_BYTES} bytes)"
        )));
    }
    Ok(())
}

/// Snapshot of active runtime workloads inspected before applying a binary swap / restart.
///
/// Turns hosted behind a detached `agent-shim` survive updater restart and therefore do NOT block
/// cut-off. Active local voice/meeting recordings, unshimmed in-process turns, and running
/// database migrations are non-interruptible and cause the updater to wait rather than force-kill.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CutOffActivitySnapshot {
    /// Detached `agent-shim` turns that survive a daemon/desktop restart seamlessly.
    pub shimmed_turns: usize,
    /// In-process or unshimmed agent turns that would be aborted by an immediate restart.
    pub unshimmed_turns: usize,
    /// Active voice dictation or meeting audio recordings in progress.
    pub active_recordings: usize,
    /// Active database schema migrations currently executing.
    pub active_migrations: usize,
}

/// Non-interruptible workload preventing an immediate upgrade cut-off.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CutOffBlocker {
    UnshimmedTurns(usize),
    ActiveRecordings(usize),
    ActiveMigrations(usize),
}

/// Decision returned by [`CutOffActivitySnapshot::evaluate`] and [`crate::UpdaterService::wait_for_cut_off`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CutOffDecision {
    /// Safe to swap binaries and restart now; any shimmed turns continue uninterrupted.
    Proceed { surviving_shimmed_turns: usize },
    /// Non-interruptible work is still running; updater MUST defer rather than force-kill.
    Wait { blockers: Vec<CutOffBlocker> },
}

impl CutOffActivitySnapshot {
    /// Evaluates whether an upgrade cut-off can proceed immediately without killing active work.
    #[must_use]
    pub fn evaluate(&self) -> CutOffDecision {
        let mut blockers = Vec::new();
        if self.active_recordings > 0 {
            blockers.push(CutOffBlocker::ActiveRecordings(self.active_recordings));
        }
        if self.unshimmed_turns > 0 {
            blockers.push(CutOffBlocker::UnshimmedTurns(self.unshimmed_turns));
        }
        if self.active_migrations > 0 {
            blockers.push(CutOffBlocker::ActiveMigrations(self.active_migrations));
        }
        if blockers.is_empty() {
            CutOffDecision::Proceed {
                surviving_shimmed_turns: self.shimmed_turns,
            }
        } else {
            CutOffDecision::Wait { blockers }
        }
    }
}

/// Polling parameters for [`crate::UpdaterService::wait_for_cut_off`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CutOffWaitConfig {
    pub poll_interval: Duration,
    pub max_wait: Duration,
}

impl Default for CutOffWaitConfig {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(2),
            max_wait: Duration::from_secs(300),
        }
    }
}

/// Detects deployment mode (`"docker"` or `"binary"`) using an injectable environment lookup
/// and `/.dockerenv` presence flag.
#[must_use]
pub fn detect_deployment_mode_with<F>(env_lookup: F, dockerenv_exists: bool) -> &'static str
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(raw) = env_lookup("FDBASE_DEPLOYMENT_MODE") {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized == DEPLOYMENT_MODE_DOCKER || normalized == "container" {
            return DEPLOYMENT_MODE_DOCKER;
        }
        if normalized == DEPLOYMENT_MODE_BINARY || normalized == "native" {
            return DEPLOYMENT_MODE_BINARY;
        }
    }
    if dockerenv_exists {
        DEPLOYMENT_MODE_DOCKER
    } else {
        DEPLOYMENT_MODE_BINARY
    }
}

/// Detects the active deployment mode (`"docker"` or `"binary"`) from `FDBASE_DEPLOYMENT_MODE`
/// or `/.dockerenv` existence.
#[must_use]
pub fn detect_deployment_mode() -> String {
    detect_deployment_mode_with(
        |key| std::env::var(key).ok(),
        std::path::Path::new("/.dockerenv").exists(),
    )
    .to_string()
}

/// Sanitizes a remote manifest fetch error into a concise, single-line user-facing diagnostic.
#[must_use]
pub fn sanitize_check_error(err: &AppError) -> String {
    const MAX_LEN: usize = 240;
    let raw = err.to_string();
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= MAX_LEN {
        collapsed
    } else {
        let truncated: String = collapsed.chars().take(MAX_LEN - 3).collect();
        format!("{truncated}...")
    }
}

/// Resolves a relative artifact path (e.g., `"/releases/v1.1.0/fdbase.tar.gz"`) against an
/// optional manifest base URL, preserving already-absolute URLs unchanged.
#[must_use]
pub fn resolve_artifact_url_against_manifest(
    artifact_url: &str,
    manifest_url: Option<&str>,
) -> String {
    let trimmed = artifact_url.trim();
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return trimmed.to_string();
    }
    if let Some(base) = manifest_url.map(str::trim).filter(|s| !s.is_empty())
        && let Ok(base_url) = reqwest::Url::parse(base)
        && let Ok(joined) = base_url.join(trimmed)
    {
        return joined.to_string();
    }
    trimmed.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_deployment_mode_from_env_override_and_dockerenv() {
        assert_eq!(
            detect_deployment_mode_with(|_| Some("docker".to_string()), false),
            DEPLOYMENT_MODE_DOCKER
        );
        assert_eq!(
            detect_deployment_mode_with(|_| Some("  BINARY ".to_string()), true),
            DEPLOYMENT_MODE_BINARY
        );
        assert_eq!(
            detect_deployment_mode_with(|_| None, true),
            DEPLOYMENT_MODE_DOCKER
        );
        assert_eq!(
            detect_deployment_mode_with(|_| Some("   ".to_string()), false),
            DEPLOYMENT_MODE_BINARY
        );
    }

    #[test]
    fn sanitizes_multiline_and_overlong_check_errors() {
        let err = AppError::Internal(format!("line1\n\tline2 {}", "x".repeat(300)));
        let sanitized = sanitize_check_error(&err);
        assert!(!sanitized.contains('\n'));
        assert!(!sanitized.contains('\t'));
        assert!(sanitized.ends_with("..."));
        assert!(sanitized.chars().count() <= 240);
    }

    #[test]
    fn resolves_relative_artifact_url_against_manifest_base() {
        assert_eq!(
            resolve_artifact_url_against_manifest(
                "/releases/v1.1.0/fdbase.tar.gz",
                Some("https://fdbase.com/releases/manifest.json")
            ),
            "https://fdbase.com/releases/v1.1.0/fdbase.tar.gz"
        );
        assert_eq!(
            resolve_artifact_url_against_manifest(
                "https://cdn.example.com/fdbase.tar.gz",
                Some("https://fdbase.com/releases/manifest.json")
            ),
            "https://cdn.example.com/fdbase.tar.gz"
        );
    }
}
