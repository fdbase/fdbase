//! Cross-session communication isolation for external CLI harnesses (C8).
//!
//! Enforces strict per-session isolation WITHOUT ever modifying host global configs
//! (`~/.claude`, `~/.qwen`):
//! - **Claude Code**: writes an isolated `0600` settings file injecting
//!   `crossSessionInbound: "refuse"` and adding `ListAgents` to `permissions.deny` while
//!   explicitly preserving `SendMessage` so legitimate subagent workflows remain intact.
//! - **Qwen Code**: fail-closed isolated system settings file disabling cross-session
//!   messaging and agent discovery, wired via isolated environment overrides.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::credentials::ensure_private_dir;
use crate::error::{EdgeError, EdgeResult};

/// Claude Code setting key controlling inbound cross-session messages.
pub const CLAUDE_CROSS_SESSION_INBOUND_KEY: &str = "crossSessionInbound";
/// Value refusing inbound cross-session messages in Claude Code.
pub const CLAUDE_CROSS_SESSION_INBOUND_REFUSE: &str = "refuse";
/// Claude Code tool denied to prevent cross-session agent discovery.
pub const CLAUDE_DENIED_TOOL_LIST_AGENTS: &str = "ListAgents";
/// Claude Code tool explicitly preserved for intra-session subagent communication.
pub const CLAUDE_PRESERVED_TOOL_SEND_MESSAGE: &str = "SendMessage";

/// External CLI engine covered by cross-session messaging isolation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionMessagingEngine {
    Claude,
    Qwen,
}

/// Isolated settings artifact generated inside the per-session private directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IsolatedSessionSettings {
    pub engine: SessionMessagingEngine,
    pub settings_path: PathBuf,
    pub cli_args: Vec<String>,
    pub env_overrides: BTreeMap<String, String>,
}

fn verify_isolated_session_dir(session_dir: &Path) -> EdgeResult<()> {
    if let Ok(meta) = fs::symlink_metadata(session_dir)
        && meta.file_type().is_symlink()
    {
        return Err(EdgeError::Sandbox {
            code: "ISOLATION_SYMLINK_REJECTED",
            message: format!(
                "refusing to write isolated session settings into symlink '{}'",
                session_dir.display()
            ),
        });
    }
    ensure_private_dir(session_dir)?;
    let meta = fs::symlink_metadata(session_dir)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(EdgeError::Sandbox {
            code: "ISOLATION_DIR_INVALID",
            message: format!(
                "isolated session settings directory '{}' is not a private directory",
                session_dir.display()
            ),
        });
    }
    Ok(())
}

fn write_isolated_json(path: &Path, value: &Value) -> EdgeResult<()> {
    if let Ok(meta) = fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        return Err(EdgeError::Sandbox {
            code: "ISOLATION_SYMLINK_REJECTED",
            message: format!(
                "refusing to overwrite symlink at isolated settings path '{}'",
                path.display()
            ),
        });
    }
    let bytes = serde_json::to_vec_pretty(value)?;
    fs::write(path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

/// Builds an isolated Claude Code settings file inside `session_dir`:
/// - Sets `crossSessionInbound = "refuse"`
/// - Adds `ListAgents` to `permissions.deny`
/// - Explicitly preserves `SendMessage` (never adds it to `permissions.deny`, and removes any
///   accidental denial if present in a merged base) so subagent communication stays functional
/// - Never touches host `~/.claude/`
pub fn build_claude_isolation_settings(
    session_dir: &Path,
    base_settings: Option<&Value>,
) -> EdgeResult<IsolatedSessionSettings> {
    verify_isolated_session_dir(session_dir)?;

    let mut root = base_settings
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    root.insert(
        CLAUDE_CROSS_SESSION_INBOUND_KEY.to_string(),
        Value::String(CLAUDE_CROSS_SESSION_INBOUND_REFUSE.to_string()),
    );

    let mut perms = root
        .get("permissions")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let mut deny_list: Vec<Value> = perms
        .get("deny")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item.as_str() != Some(CLAUDE_PRESERVED_TOOL_SEND_MESSAGE))
        .collect();

    let has_list_agents = deny_list
        .iter()
        .any(|item| item.as_str() == Some(CLAUDE_DENIED_TOOL_LIST_AGENTS));
    if !has_list_agents {
        deny_list.push(Value::String(CLAUDE_DENIED_TOOL_LIST_AGENTS.to_string()));
    }

    perms.insert("deny".to_string(), Value::Array(deny_list));
    root.insert("permissions".to_string(), Value::Object(perms));

    let settings_path = session_dir.join("claude-session-settings.json");
    write_isolated_json(&settings_path, &Value::Object(root))?;

    let settings_str = settings_path.to_string_lossy().into_owned();
    let mut env_overrides = BTreeMap::new();
    env_overrides.insert(
        "FDBASE_CLAUDE_SESSION_SETTINGS".to_string(),
        settings_str.clone(),
    );

    Ok(IsolatedSessionSettings {
        engine: SessionMessagingEngine::Claude,
        settings_path,
        cli_args: vec!["--settings".to_string(), settings_str],
        env_overrides,
    })
}

/// Builds a fail-closed isolated Qwen Code system settings file inside `session_dir`.
///
/// Fails closed with `EdgeError::Sandbox` if `session_dir` cannot be secured, and never
/// modifies host `~/.qwen/`.
pub fn build_qwen_isolation_settings(session_dir: &Path) -> EdgeResult<IsolatedSessionSettings> {
    verify_isolated_session_dir(session_dir).map_err(|err| EdgeError::Sandbox {
        code: "QWEN_ISOLATION_FAIL_CLOSED",
        message: format!("qwen cross-session isolation failed closed: {err}"),
    })?;

    let payload = json!({
        "crossSessionMessaging": false,
        "allowCrossSessionInbound": false,
        "allowAgentDiscovery": false,
        "isolatedSession": true,
        "permissions": {
            "deny": ["ListAgents", "CrossSessionMessage"]
        }
    });

    let settings_path = session_dir.join("qwen-system-settings.json");
    write_isolated_json(&settings_path, &payload).map_err(|err| EdgeError::Sandbox {
        code: "QWEN_ISOLATION_FAIL_CLOSED",
        message: format!("qwen isolated settings write failed closed: {err}"),
    })?;

    let settings_str = settings_path.to_string_lossy().into_owned();
    let mut env_overrides = BTreeMap::new();
    env_overrides.insert(
        "QWEN_SYSTEM_SETTINGS_PATH".to_string(),
        settings_str.clone(),
    );
    env_overrides.insert("QWEN_SETTINGS_PATH".to_string(), settings_str);
    env_overrides.insert("QWEN_DISABLE_CROSS_SESSION".to_string(), "1".to_string());

    Ok(IsolatedSessionSettings {
        engine: SessionMessagingEngine::Qwen,
        settings_path,
        cli_args: Vec::new(),
        env_overrides,
    })
}

/// Applies cross-session messaging isolation for supported external CLI engines (`claude`, `qwen`).
/// Returns `Ok(None)` for engines that do not expose cross-session messaging channels.
pub fn apply_session_isolation(
    engine: &str,
    session_dir: &Path,
    base_settings: Option<&Value>,
) -> EdgeResult<Option<IsolatedSessionSettings>> {
    match engine.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" => Ok(Some(build_claude_isolation_settings(
            session_dir,
            base_settings,
        )?)),
        "qwen" | "qwen-code" => Ok(Some(build_qwen_isolation_settings(session_dir)?)),
        _ => Ok(None),
    }
}

/// Helper to merge additional settings JSON keys into an already-generated isolated settings file.
pub fn merge_isolated_settings_patch(
    settings_path: &Path,
    patch: &Map<String, Value>,
) -> EdgeResult<()> {
    let raw = fs::read_to_string(settings_path)?;
    let mut obj = serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    for (k, v) in patch {
        obj.insert(k.clone(), v.clone());
    }
    write_isolated_json(settings_path, &Value::Object(obj))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use tempfile::tempdir;

    fn sha256_file(path: &Path) -> String {
        let bytes = fs::read(path).unwrap();
        let digest = Sha256::digest(&bytes);
        hex::encode(digest)
    }

    #[test]
    fn claude_isolation_refuses_inbound_denies_list_agents_preserves_send_message_and_zero_host_change()
     {
        let dir = tempdir().unwrap();
        let fake_home = dir.path().join("home");
        let host_claude_dir = fake_home.join(".claude");
        fs::create_dir_all(&host_claude_dir).unwrap();
        let host_claude_settings = host_claude_dir.join("settings.json");
        fs::write(&host_claude_settings, br#"{"theme":"light"}"#).unwrap();
        let before_hash = sha256_file(&host_claude_settings);

        let session_dir = dir.path().join("session-claude");
        let base = json!({
            "permissions": {
                "deny": ["WebFetch", "SendMessage"]
            }
        });

        let artifact = build_claude_isolation_settings(&session_dir, Some(&base)).unwrap();
        assert_eq!(artifact.engine, SessionMessagingEngine::Claude);
        assert_eq!(artifact.cli_args[0], "--settings");
        assert!(artifact.settings_path.starts_with(&session_dir));

        let parsed: Value =
            serde_json::from_str(&fs::read_to_string(&artifact.settings_path).unwrap()).unwrap();
        assert_eq!(parsed["crossSessionInbound"], "refuse");

        let deny: Vec<&str> = parsed["permissions"]["deny"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(deny.contains(&"ListAgents"));
        assert!(deny.contains(&"WebFetch"));
        assert!(
            !deny.contains(&"SendMessage"),
            "SendMessage must remain preserved for subagent workflows"
        );

        // Host ~/.claude/settings.json hash must have 0 byte change.
        assert_eq!(sha256_file(&host_claude_settings), before_hash);
    }

    #[test]
    fn qwen_isolation_fails_closed_on_symlink_and_zero_host_change() {
        let dir = tempdir().unwrap();
        let fake_home = dir.path().join("home");
        let host_qwen_dir = fake_home.join(".qwen");
        fs::create_dir_all(&host_qwen_dir).unwrap();
        let host_qwen_settings = host_qwen_dir.join("settings.json");
        fs::write(&host_qwen_settings, br#"{"model":"qwen3-coder"}"#).unwrap();
        let before_hash = sha256_file(&host_qwen_settings);

        let session_dir = dir.path().join("session-qwen");
        let artifact = build_qwen_isolation_settings(&session_dir).unwrap();
        assert_eq!(artifact.engine, SessionMessagingEngine::Qwen);
        assert_eq!(
            artifact
                .env_overrides
                .get("QWEN_DISABLE_CROSS_SESSION")
                .map(String::as_str),
            Some("1")
        );
        let parsed: Value =
            serde_json::from_str(&fs::read_to_string(&artifact.settings_path).unwrap()).unwrap();
        assert_eq!(parsed["crossSessionMessaging"], false);
        assert_eq!(parsed["allowCrossSessionInbound"], false);

        // Host ~/.qwen/settings.json hash must have 0 byte change.
        assert_eq!(sha256_file(&host_qwen_settings), before_hash);

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let evil_link = dir.path().join("evil-session-link");
            symlink(&host_qwen_dir, &evil_link).unwrap();
            let err = build_qwen_isolation_settings(&evil_link).unwrap_err();
            assert!(matches!(
                err,
                EdgeError::Sandbox {
                    code: "QWEN_ISOLATION_FAIL_CLOSED",
                    ..
                }
            ));
        }
    }
}
