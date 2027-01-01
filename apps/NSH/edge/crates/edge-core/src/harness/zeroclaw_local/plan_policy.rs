//! Read-only `/plan` capability enforcement and Fail-Closed `FolderTrustStore`
//! local project binding validation for `zeroclaw_local` and external CLI harnesses (C9).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::{FolderTrustLevel, FolderTrustStore};

/// Environment variable activating hard read-only Plan mode in `ZeroClawLocalAdapter`.
pub const ENV_PLAN_READ_ONLY: &str = "FDBASE_PLAN_READ_ONLY";
/// Environment variable carrying serialized `bots.local_projects_json` bindings for Fail-Closed checks.
pub const ENV_BOT_LOCAL_PROJECTS_JSON: &str = "FDBASE_BOT_LOCAL_PROJECTS_JSON";

/// Access level granted to a Bot for a specific bound local project directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalProjectAccessMode {
    ReadOnly,
    Edit,
}

/// Single local workspace directory bound to a Bot (`bots.local_projects_json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotLocalProjectBinding {
    pub path: String,
    #[serde(default = "default_read_only_access")]
    pub access: LocalProjectAccessMode,
}

const fn default_read_only_access() -> LocalProjectAccessMode {
    LocalProjectAccessMode::ReadOnly
}

/// Result of checking whether a given engine can truthfully enforce read-only `/plan` mode.
/// Refuses fake read-only whenever neither physical tool removal nor OS read-only confinement exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanReadOnlyCapability {
    /// Built-in `zeroclaw`: write tools (`file_edit`, `file_write`, `run_shell`) are physically removed.
    EnforcedNativeToolRemoval,
    /// External CLI (`claude`, `codex`, `pi`, `acp`): OS-level read-only sandbox (Seatbelt / bwrap) enforced.
    EnforcedOsReadOnlySandbox,
    /// Cannot guarantee read-only execution; UI must disable and runtime must Fail-Closed.
    UnsupportedRefuseFakeReadOnly { reason: String },
}

impl PlanReadOnlyCapability {
    #[must_use]
    pub const fn is_supported(&self) -> bool {
        !matches!(self, Self::UnsupportedRefuseFakeReadOnly { .. })
    }
}

/// Returns `true` if the harness invocation environment requests hard read-only Plan mode.
#[must_use]
pub fn is_plan_read_only_requested(env: &HashMap<String, String>) -> bool {
    let flag = env
        .get(ENV_PLAN_READ_ONLY)
        .map(|v| v.trim().to_ascii_lowercase());
    if matches!(flag.as_deref(), Some("1" | "true" | "yes" | "on")) {
        return true;
    }
    let mode = env
        .get("FDBASE_HARNESS_MODE")
        .map(|v| v.trim().to_ascii_lowercase());
    matches!(mode.as_deref(), Some("plan" | "read_only" | "readonly"))
}

/// Evaluates whether `engine` can truthfully enforce read-only Plan mode without fake read-only.
#[must_use]
pub fn evaluate_plan_read_only_capability(
    engine: &str,
    os_read_only_sandbox_available: bool,
) -> PlanReadOnlyCapability {
    let norm = engine.trim().to_ascii_lowercase();
    if norm.is_empty() || norm == "zeroclaw" || norm == "builtin" || norm == "zeroclaw-builtin" {
        return PlanReadOnlyCapability::EnforcedNativeToolRemoval;
    }
    if os_read_only_sandbox_available {
        PlanReadOnlyCapability::EnforcedOsReadOnlySandbox
    } else {
        PlanReadOnlyCapability::UnsupportedRefuseFakeReadOnly {
            reason: format!(
                "external CLI engine '{engine}' cannot enforce OS read-only confinement on this host; refusing fake read-only plan mode"
            ),
        }
    }
}

/// Parses optional `FDBASE_BOT_LOCAL_PROJECTS_JSON` from an adapter environment map.
pub fn parse_bot_local_projects(
    env: &HashMap<String, String>,
) -> EdgeResult<Option<Vec<BotLocalProjectBinding>>> {
    let Some(raw) = env.get(ENV_BOT_LOCAL_PROJECTS_JSON) else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let parsed: Vec<BotLocalProjectBinding> =
        serde_json::from_str(trimmed).map_err(|err| EdgeError::Harness {
            code: "INVALID_BOT_PROJECTS",
            message: format!("invalid {ENV_BOT_LOCAL_PROJECTS_JSON} payload: {err}"),
        })?;
    Ok(Some(parsed))
}

/// Fail-Closed authorization check ensuring `target_cwd` is BOTH:
/// 1. Explicitly listed in the Bot's `local_projects_json` (at the required read/edit access), AND
/// 2. Explicitly authorized in `FolderTrustStore` at the corresponding `FolderTrustLevel`.
pub fn validate_bot_local_project_access(
    target_cwd: &Path,
    projects: &[BotLocalProjectBinding],
    trust_store: Option<&FolderTrustStore>,
    require_write: bool,
) -> EdgeResult<PathBuf> {
    let store = trust_store.ok_or_else(|| EdgeError::Harness {
        code: "FOLDER_UNTRUSTED",
        message:
            "FolderTrustStore is required to authorize Bot local project directories (Fail-Closed)"
                .to_string(),
    })?;

    let canonical_target = std::fs::canonicalize(target_cwd).map_err(|err| EdgeError::Harness {
        code: "FOLDER_UNTRUSTED",
        message: format!(
            "failed to canonicalize target workspace '{}': {err}",
            target_cwd.display()
        ),
    })?;

    let required_trust = if require_write {
        FolderTrustLevel::Standard
    } else {
        FolderTrustLevel::ReadOnly
    };
    store.check_access(&canonical_target, required_trust)?;

    let mut matched_access: Option<LocalProjectAccessMode> = None;
    let mut best_depth: usize = 0;
    for binding in projects {
        let trimmed = binding.path.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(canonical_project) = std::fs::canonicalize(trimmed) else {
            continue;
        };
        if canonical_target.starts_with(&canonical_project) {
            let depth = canonical_project.components().count();
            if depth >= best_depth {
                best_depth = depth;
                matched_access = Some(binding.access);
            }
        }
    }

    let Some(access) = matched_access else {
        return Err(EdgeError::Harness {
            code: "FOLDER_UNTRUSTED",
            message: format!(
                "workspace '{}' is not within any authorized Bot project in local_projects_json",
                canonical_target.display()
            ),
        });
    };

    if require_write && access != LocalProjectAccessMode::Edit {
        return Err(EdgeError::Harness {
            code: "PROJECT_READ_ONLY",
            message: format!(
                "workspace '{}' is bound read-only for this Bot; write access denied",
                canonical_target.display()
            ),
        });
    }

    Ok(canonical_target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_cli_without_os_sandbox_refuses_fake_read_only_while_zeroclaw_removes_tools() {
        assert_eq!(
            evaluate_plan_read_only_capability("zeroclaw", false),
            PlanReadOnlyCapability::EnforcedNativeToolRemoval
        );
        assert_eq!(
            evaluate_plan_read_only_capability("claude", true),
            PlanReadOnlyCapability::EnforcedOsReadOnlySandbox
        );
        let refused = evaluate_plan_read_only_capability("claude", false);
        assert!(!refused.is_supported());
        assert!(matches!(
            refused,
            PlanReadOnlyCapability::UnsupportedRefuseFakeReadOnly { .. }
        ));
    }

    #[test]
    fn unauthorized_directory_is_fail_closed_blocked_by_folder_trust_and_project_policy()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp = tempfile::tempdir()?;
        let data_dir = tmp.path().join("edge-data");
        let trusted_repo = tmp.path().join("trusted-repo");
        let untrusted_repo = tmp.path().join("untrusted-repo");
        let readonly_repo = tmp.path().join("readonly-repo");
        std::fs::create_dir_all(&trusted_repo)?;
        std::fs::create_dir_all(&untrusted_repo)?;
        std::fs::create_dir_all(&readonly_repo)?;

        let store = FolderTrustStore::open_with_context(
            &data_dir,
            Some(tmp.path().join("fake-home")),
            data_dir.clone(),
        )?;
        store.grant(
            &trusted_repo,
            FolderTrustLevel::Standard,
            Some("Trusted".to_string()),
            "tester",
        )?;
        store.grant(
            &readonly_repo,
            FolderTrustLevel::Standard,
            Some("RO".to_string()),
            "tester",
        )?;

        let bindings = vec![
            BotLocalProjectBinding {
                path: trusted_repo.to_string_lossy().to_string(),
                access: LocalProjectAccessMode::Edit,
            },
            BotLocalProjectBinding {
                path: readonly_repo.to_string_lossy().to_string(),
                access: LocalProjectAccessMode::ReadOnly,
            },
            BotLocalProjectBinding {
                path: untrusted_repo.to_string_lossy().to_string(),
                access: LocalProjectAccessMode::Edit,
            },
        ];

        // Missing FolderTrustStore MUST Fail-Closed.
        assert!(validate_bot_local_project_access(&trusted_repo, &bindings, None, false).is_err());

        // Directory in projects[] but NOT granted in FolderTrustStore MUST Fail-Closed.
        let untrusted_err =
            validate_bot_local_project_access(&untrusted_repo, &bindings, Some(&store), false);
        assert!(matches!(
            untrusted_err,
            Err(EdgeError::Harness {
                code: "FOLDER_UNTRUSTED",
                ..
            })
        ));

        // Directory granted in FolderTrustStore but bound ReadOnly rejects write requests.
        let ro_write_err =
            validate_bot_local_project_access(&readonly_repo, &bindings, Some(&store), true);
        assert!(matches!(
            ro_write_err,
            Err(EdgeError::Harness {
                code: "PROJECT_READ_ONLY",
                ..
            })
        ));
        assert!(
            validate_bot_local_project_access(&readonly_repo, &bindings, Some(&store), false)
                .is_ok()
        );

        // Trusted + Edit binding succeeds.
        assert!(
            validate_bot_local_project_access(&trusted_repo, &bindings, Some(&store), true).is_ok()
        );
        Ok(())
    }
}
