//! Project-level settings bridge for isolated worktree & external CLI sessions (C8).
//!
//! Guarantees three invariants without ever mutating host global configs (`~/.claude`, `~/.codex`):
//! 1. `.mcp.json` project-directory wrappers: stdio MCP servers launch inside the real project
//!    directory via `0700` wrapper scripts while keeping `env` strictly in the process environment
//!    map (NEVER placed on the command line or inside script text where `ps` could leak secrets).
//! 2. Claude `hooks` rewriting: wraps hook shell commands so `CLAUDE_PROJECT_DIR` and working
//!    directory point to the real project directory, with incremental sync for
//!    `.claude/settings.local.json`.
//! 3. Codex native trust mirroring: strictly mirrors the user's existing `~/.codex/config.toml`
//!    trust decision into an isolated session config without ever auto-trusting untrusted repos.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::credentials::ensure_private_dir;
use crate::error::{EdgeError, EdgeResult};

/// Standard project-level MCP configuration filename.
pub const MCP_CONFIG_FILENAME: &str = ".mcp.json";

/// Relative path to Claude Code's project-local settings file.
pub const CLAUDE_SETTINGS_LOCAL_REL: &str = ".claude/settings.local.json";

/// Maximum settings file size accepted when reading project or user configs (1 MiB).
pub const MAX_SETTINGS_FILE_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMcpBridge {
    pub mcp_config_path: PathBuf,
    pub wrapper_dir: PathBuf,
    pub wrapped_servers: Vec<String>,
    pub passthrough_servers: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodexTrustLevel {
    Trusted,
    Untrusted,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedProjectSettings {
    pub mcp_bridge: Option<ProjectMcpBridge>,
    pub claude_hooks_synced: bool,
    pub codex_trust: Option<CodexTrustLevel>,
    pub isolated_codex_config: Option<PathBuf>,
}

/// Escapes a string safely for POSIX single-quoted shell contexts.
pub fn shell_single_quote(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('\'');
    for ch in raw.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn sanitize_wrapper_name(name: &str) -> String {
    let safe: String = name
        .chars()
        .take(48)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.is_empty() {
        "mcp_server".to_string()
    } else {
        safe
    }
}

fn read_bounded_regular_file(path: &Path) -> EdgeResult<Option<String>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(EdgeError::Io(err)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(EdgeError::Sandbox {
            code: "SETTINGS_SYMLINK_REJECTED",
            message: format!(
                "refusing symlink or non-regular settings file '{}'",
                path.display()
            ),
        });
    }
    if meta.len() > MAX_SETTINGS_FILE_BYTES {
        return Err(EdgeError::InvalidConfig(format!(
            "settings file '{}' exceeds {} byte ceiling",
            path.display(),
            MAX_SETTINGS_FILE_BYTES
        )));
    }
    Ok(Some(fs::read_to_string(path)?))
}

fn write_private_file(path: &Path, content: &[u8], executable: bool) -> EdgeResult<()> {
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(EdgeError::Sandbox {
            code: "SETTINGS_SYMLINK_REJECTED",
            message: format!("refusing to overwrite symlink at '{}'", path.display()),
        });
    }
    fs::write(path, content)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            path,
            fs::Permissions::from_mode(if executable { 0o700 } else { 0o600 }),
        )?;
    }
    #[cfg(not(unix))]
    let _ = executable;
    Ok(())
}

/// Builds a project-directory wrapper `.mcp.json` inside `session_dir` when `<project_dir>/.mcp.json`
/// exists. Stdio MCP servers are wrapped so they `cd` into `project_dir` before `exec`, while all
/// server `env` entries remain strictly inside the JSON `env` object (never on the command line).
pub fn build_project_mcp_wrapper(
    project_dir: &Path,
    session_dir: &Path,
) -> EdgeResult<Option<ProjectMcpBridge>> {
    let source_path = project_dir.join(MCP_CONFIG_FILENAME);
    let Some(raw) = read_bounded_regular_file(&source_path)? else {
        return Ok(None);
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|err| {
        EdgeError::InvalidConfig(format!(
            "invalid JSON in '{}': {err}",
            source_path.display()
        ))
    })?;
    let Some(servers_obj) = parsed.get("mcpServers").and_then(Value::as_object) else {
        return Ok(None);
    };

    ensure_private_dir(session_dir)?;
    let wrapper_dir = session_dir.join("mcp-wrappers");
    ensure_private_dir(&wrapper_dir)?;

    let canonical_project =
        fs::canonicalize(project_dir).unwrap_or_else(|_| project_dir.to_path_buf());
    let project_str = canonical_project.to_string_lossy();
    let quoted_project = shell_single_quote(&project_str);

    let mut wrapped_map = Map::new();
    let mut wrapped_servers = Vec::new();
    let mut passthrough_servers = Vec::new();

    for (idx, (server_name, server_val)) in servers_obj.iter().enumerate() {
        let Some(entry_obj) = server_val.as_object() else {
            continue;
        };
        if let Some(command) = entry_obj.get("command").and_then(Value::as_str)
            && !command.trim().is_empty()
        {
            let safe_name = sanitize_wrapper_name(server_name);
            let script_path = wrapper_dir.join(format!("{idx:02}-{safe_name}.sh"));
            let quoted_cmd = shell_single_quote(command);
            // Security invariant: NEVER embed `env` values into this script or CLI args.
            // MCP host passes `env` map directly through child process environment.
            let script_body =
                format!("#!/bin/sh\ncd {quoted_project} || exit 1\nexec {quoted_cmd} \"$@\"\n");
            write_private_file(&script_path, script_body.as_bytes(), true)?;

            let mut new_entry = entry_obj.clone();
            new_entry.insert(
                "command".to_string(),
                Value::String(script_path.to_string_lossy().into_owned()),
            );
            wrapped_map.insert(server_name.clone(), Value::Object(new_entry));
            wrapped_servers.push(server_name.clone());
        } else {
            wrapped_map.insert(server_name.clone(), server_val.clone());
            passthrough_servers.push(server_name.clone());
        }
    }

    let mut output_root = parsed.as_object().cloned().unwrap_or_default();
    output_root.insert("mcpServers".to_string(), Value::Object(wrapped_map));

    let mcp_config_path = session_dir.join("mcp.wrapped.json");
    let serialized = serde_json::to_vec_pretty(&Value::Object(output_root))?;
    write_private_file(&mcp_config_path, &serialized, false)?;

    Ok(Some(ProjectMcpBridge {
        mcp_config_path,
        wrapper_dir,
        wrapped_servers,
        passthrough_servers,
    }))
}

fn wrap_hook_command(command: &str, project_dir: &Path) -> String {
    if command.contains("CLAUDE_PROJECT_DIR=") {
        return command.to_string();
    }
    let dir_str = project_dir.to_string_lossy();
    let quoted = shell_single_quote(&dir_str);
    format!("export CLAUDE_PROJECT_DIR={quoted}; cd {quoted} && ({command})")
}

/// Rewrites Claude Code `hooks` command entries so `CLAUDE_PROJECT_DIR` and the shell working
/// directory point to the real `project_dir` rather than a temporary/worktree launch directory.
pub fn rewrite_claude_hooks_for_project(hooks: &Value, project_dir: &Path) -> Value {
    let canonical = fs::canonicalize(project_dir).unwrap_or_else(|_| project_dir.to_path_buf());
    rewrite_hooks_recursive(hooks, &canonical)
}

fn rewrite_hooks_recursive(node: &Value, project_dir: &Path) -> Value {
    match node {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    let next = if k == "command" {
                        v.as_str()
                            .map(|cmd| Value::String(wrap_hook_command(cmd, project_dir)))
                            .unwrap_or_else(|| v.clone())
                    } else {
                        rewrite_hooks_recursive(v, project_dir)
                    };
                    (k.clone(), next)
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| rewrite_hooks_recursive(item, project_dir))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Incrementally syncs ONLY the `hooks` section from `<project_dir>/.claude/settings.local.json`
/// into an isolated `target_settings_path` with `CLAUDE_PROJECT_DIR` rewritten to `project_dir`.
///
/// Preserves all other keys in `target_settings_path` and never modifies host `~/.claude/`.
pub fn sync_claude_local_hooks(
    project_dir: &Path,
    target_settings_path: &Path,
) -> EdgeResult<bool> {
    let source_path = project_dir.join(CLAUDE_SETTINGS_LOCAL_REL);
    let Some(raw) = read_bounded_regular_file(&source_path)? else {
        return Ok(false);
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|err| {
        EdgeError::InvalidConfig(format!(
            "invalid JSON in '{}': {err}",
            source_path.display()
        ))
    })?;
    let Some(hooks_val) = parsed.get("hooks") else {
        return Ok(false);
    };

    let rewritten = rewrite_claude_hooks_for_project(hooks_val, project_dir);

    let mut target_obj = match read_bounded_regular_file(target_settings_path)? {
        Some(existing_raw) if !existing_raw.trim().is_empty() => {
            serde_json::from_str::<Value>(&existing_raw)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default()
        }
        _ => Map::new(),
    };
    target_obj.insert("hooks".to_string(), rewritten);

    let bytes = serde_json::to_vec_pretty(&Value::Object(target_obj))?;
    write_private_file(target_settings_path, &bytes, false)?;
    Ok(true)
}

fn normalize_path_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = resolved.to_string_lossy();
    let trimmed = s.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        s.into_owned()
    } else {
        trimmed.to_string()
    }
}

fn parse_toml_project_section(line: &str) -> Option<String> {
    let inner = line
        .trim()
        .strip_prefix("[projects.")?
        .strip_suffix(']')?
        .trim();
    if let Some(dbl) = inner.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        return Some(dbl.replace("\\\"", "\"").replace("\\\\", "\\"));
    }
    inner
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
        .map(ToString::to_string)
}

fn parse_toml_trust_level_line(line: &str) -> Option<CodexTrustLevel> {
    let (key, val) = line.trim().split_once('=')?;
    if key.trim() != "trust_level" {
        return None;
    }
    match val
        .split('#')
        .next()
        .unwrap_or("")
        .trim()
        .trim_matches(['"', '\''])
    {
        "trusted" => Some(CodexTrustLevel::Trusted),
        "untrusted" => Some(CodexTrustLevel::Untrusted),
        _ => None,
    }
}

/// Reads the user's native Codex trust decision for `project_dir` from `user_codex_config`
/// (typically `~/.codex/config.toml`) in strictly read-only mode.
pub fn read_codex_project_trust(
    user_codex_config: &Path,
    project_dir: &Path,
) -> EdgeResult<CodexTrustLevel> {
    let Some(content) = read_bounded_regular_file(user_codex_config)? else {
        return Ok(CodexTrustLevel::Unknown);
    };
    let target_norm = normalize_path_key(project_dir);
    let target_raw = project_dir
        .to_string_lossy()
        .trim_end_matches(['/', '\\'])
        .to_string();

    let mut in_matching_section = false;
    let mut found = CodexTrustLevel::Unknown;

    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if let Some(section_path) = parse_toml_project_section(trimmed) {
                let sec_norm = normalize_path_key(Path::new(&section_path));
                let sec_raw = section_path.trim_end_matches(['/', '\\']);
                in_matching_section = sec_norm == target_norm || sec_raw == target_raw;
            } else {
                in_matching_section = false;
            }
            continue;
        }
        if in_matching_section && let Some(level) = parse_toml_trust_level_line(trimmed) {
            found = level;
        }
    }

    Ok(found)
}

/// Strictly mirrors the user's native Codex trust decision for `project_dir` onto `worktree_dir`
/// inside an isolated session config file (`isolated_codex_config`).
///
/// - If `project_dir` is explicitly `trusted` in `user_codex_config`, writes `trusted` for
///   `worktree_dir` into `isolated_codex_config`.
/// - If `untrusted` or `unknown`, NEVER auto-trusts `worktree_dir`.
/// - NEVER modifies `user_codex_config` (`~/.codex/config.toml`).
pub fn mirror_codex_trust_for_worktree(
    user_codex_config: &Path,
    project_dir: &Path,
    worktree_dir: &Path,
    isolated_codex_config: &Path,
) -> EdgeResult<CodexTrustLevel> {
    let trust = read_codex_project_trust(user_codex_config, project_dir)?;
    if trust == CodexTrustLevel::Trusted {
        let wt_norm = normalize_path_key(worktree_dir);
        let escaped = wt_norm.replace('\\', "\\\\").replace('"', "\\\"");
        let existing = read_bounded_regular_file(isolated_codex_config)?.unwrap_or_default();
        let header = format!("[projects.\"{escaped}\"]");
        if !existing.contains(&header) {
            let mut next = existing;
            if !next.is_empty() && !next.ends_with('\n') {
                next.push('\n');
            }
            next.push_str(&format!("{header}\ntrust_level = \"trusted\"\n"));
            write_private_file(isolated_codex_config, next.as_bytes(), false)?;
        }
    }
    Ok(trust)
}

/// Prepares all applicable project-level settings bridges inside `session_dir` for `engine`.
pub fn prepare_project_settings(
    engine: &str,
    project_dir: &Path,
    effective_cwd: &Path,
    session_dir: &Path,
    home_dir: Option<&Path>,
    claude_target_settings: Option<&Path>,
) -> EdgeResult<PreparedProjectSettings> {
    let mcp_bridge = build_project_mcp_wrapper(project_dir, session_dir)?;
    let is_claude = matches!(engine, "claude" | "claude-code");
    let claude_hooks_synced = match (is_claude, claude_target_settings) {
        (true, Some(target)) => sync_claude_local_hooks(project_dir, target)?,
        _ => false,
    };
    let (codex_trust, isolated_codex_config) = if engine == "codex" {
        match home_dir {
            Some(home) => {
                let isolated_cfg = session_dir.join("codex-config.toml");
                let user_cfg = home.join(".codex").join("config.toml");
                let level = mirror_codex_trust_for_worktree(
                    &user_cfg,
                    project_dir,
                    effective_cwd,
                    &isolated_cfg,
                )?;
                let written = (level == CodexTrustLevel::Trusted).then_some(isolated_cfg);
                (Some(level), written)
            }
            None => (Some(CodexTrustLevel::Unknown), None),
        }
    } else {
        (None, None)
    };
    Ok(PreparedProjectSettings {
        mcp_bridge,
        claude_hooks_synced,
        codex_trust,
        isolated_codex_config,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn mcp_wrapper_runs_in_project_dir_and_keeps_env_off_command_line() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("my project");
        let session_dir = dir.path().join("session");
        fs::create_dir_all(&project_dir).unwrap();

        let mcp_json = json!({
            "mcpServers": {
                "local-db": {
                    "command": "node",
                    "args": ["./scripts/mcp-server.js", "--stdio"],
                    "env": { "API_SECRET": "super-secret-token-123" }
                },
                "remote-sse": { "url": "https://mcp.example.com/sse" }
            }
        });
        fs::write(
            project_dir.join(".mcp.json"),
            serde_json::to_vec_pretty(&mcp_json).unwrap(),
        )
        .unwrap();

        let bridge = build_project_mcp_wrapper(&project_dir, &session_dir)
            .unwrap()
            .expect("bridge should be created");
        assert_eq!(bridge.wrapped_servers, vec!["local-db".to_string()]);
        assert_eq!(bridge.passthrough_servers, vec!["remote-sse".to_string()]);

        let wrapped: Value =
            serde_json::from_str(&fs::read_to_string(&bridge.mcp_config_path).unwrap()).unwrap();
        let local_db = &wrapped["mcpServers"]["local-db"];
        let wrapper_cmd = local_db["command"].as_str().unwrap();
        assert!(wrapper_cmd.ends_with(".sh"));
        assert_eq!(
            local_db["env"]["API_SECRET"].as_str(),
            Some("super-secret-token-123")
        );

        // Secret MUST NOT appear in wrapper script or command args.
        let script_text = fs::read_to_string(wrapper_cmd).unwrap();
        assert!(script_text.contains("cd ") && script_text.contains("exec 'node' \"$@\""));
        assert!(
            !script_text.contains("super-secret-token-123") && !script_text.contains("API_SECRET")
        );
    }

    #[test]
    fn claude_hooks_rewrite_sets_claude_project_dir_and_syncs_incrementally() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("repo");
        let session_dir = dir.path().join("sess");
        fs::create_dir_all(project_dir.join(".claude")).unwrap();

        let local_settings = json!({
            "theme": "dark",
            "hooks": {
                "PreToolUse": [{
                    "matcher": "Bash",
                    "hooks": [{ "type": "command", "command": "./scripts/guard.sh" }]
                }]
            }
        });
        fs::write(
            project_dir.join(CLAUDE_SETTINGS_LOCAL_REL),
            serde_json::to_vec_pretty(&local_settings).unwrap(),
        )
        .unwrap();

        let target_settings = session_dir.join("claude-settings.json");
        write_private_file(
            &target_settings,
            br#"{"crossSessionInbound":"refuse"}"#,
            false,
        )
        .unwrap();
        assert!(sync_claude_local_hooks(&project_dir, &target_settings).unwrap());

        let merged: Value =
            serde_json::from_str(&fs::read_to_string(&target_settings).unwrap()).unwrap();
        assert_eq!(merged["crossSessionInbound"], "refuse");
        assert!(merged.get("theme").is_none());

        let cmd = merged["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        assert!(cmd.contains("export CLAUDE_PROJECT_DIR=") && cmd.contains("./scripts/guard.sh"));
    }

    #[test]
    fn codex_trust_mirrors_trusted_and_never_auto_trusts_untrusted_or_mutates_host() {
        let dir = tempdir().unwrap();
        let codex_dir = dir.path().join("home/.codex");
        let trusted_repo = dir.path().join("trusted-repo");
        let untrusted_repo = dir.path().join("untrusted-repo");
        let worktree_dir = dir.path().join("wt-1");
        for p in [&codex_dir, &trusted_repo, &untrusted_repo, &worktree_dir] {
            fs::create_dir_all(p).unwrap();
        }

        let host_cfg = codex_dir.join("config.toml");
        let original_toml = format!(
            "[projects.\"{}\"]\ntrust_level = \"trusted\"\n\n[projects.\"{}\"]\ntrust_level = \"untrusted\"\n",
            trusted_repo.display(),
            untrusted_repo.display()
        );
        fs::write(&host_cfg, &original_toml).unwrap();

        let isolated_trusted = dir.path().join("sess1/codex.toml");
        let lvl1 = mirror_codex_trust_for_worktree(
            &host_cfg,
            &trusted_repo,
            &worktree_dir,
            &isolated_trusted,
        )
        .unwrap();
        assert_eq!(lvl1, CodexTrustLevel::Trusted);
        assert!(
            fs::read_to_string(&isolated_trusted)
                .unwrap()
                .contains("trust_level = \"trusted\"")
        );

        let isolated_untrusted = dir.path().join("sess2/codex.toml");
        let lvl2 = mirror_codex_trust_for_worktree(
            &host_cfg,
            &untrusted_repo,
            &worktree_dir,
            &isolated_untrusted,
        )
        .unwrap();
        assert_eq!(lvl2, CodexTrustLevel::Untrusted);
        assert!(!isolated_untrusted.exists());
        assert_eq!(fs::read_to_string(&host_cfg).unwrap(), original_toml);
    }
}
