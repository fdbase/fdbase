//! Adapter for Claude Code CLI (`claude -p --input-format stream-json --output-format stream-json
//! --verbose --permission-prompt-tool stdio`) enforcing ADR-08 compliance:
//! - ALWAYS strips `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_OAUTH_TOKEN`
//! - Requires `ANTHROPIC_API_KEY` unless `allow_personal_cli_opt_in == true`.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

use tokio::sync::{Mutex, mpsc};
use tokio_util::sync::CancellationToken;

use crate::discovery::{apply_sanitized_extra_env, build_sanitized_env, default_edge_data_dir};
use crate::error::{EdgeError, EdgeResult};
use crate::harness::own_memory::{
    build_memory_hub_mcp_server, merge_claude_mcp_config_arg, merge_claude_settings_arg,
    plan_own_memory_isolation,
};
use crate::harness::types::{
    AdapterStartContext, LocalHarnessEvent, LocalHarnessEventPayload, LocalHarnessProtocol,
    LocalHarnessSession, LocalHarnessUsage, MAX_ACCUMULATED_OUTPUT_BYTES, MAX_DIFF_PATCH_BYTES,
    ManagedProcess, POST_EOF_EXIT_WAIT, PermissionDecision, PermissionOption, RunLifecycleState,
    RunRaceStateMachine, append_bounded_text, cap_diff_bytes, format_unexpected_exit,
    infer_language_from_path, read_ndjson_lines_to_channel, sanitize_cli_option_value,
    sanitize_extra_args, spawn_stderr_collector, spawn_stdin_json_writer_with_shutdown,
    synthesize_unified_diff,
};

/// Default TTL for cleaning up expired orphan Claude session config directories (24 hours).
pub const CLAUDE_SESSION_CONFIG_TTL: Duration = Duration::from_secs(24 * 3600);

/// Byte threshold above which inline `--system-prompt` / `--append-system-prompt` values are
/// materialized to disk to avoid Windows `claude.cmd` 8191-char / newline CLI crashes.
const INLINE_PROMPT_MATERIALIZE_THRESHOLD: usize = 512;

fn sanitize_session_dir_key(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if clean.is_empty() {
        "default".to_string()
    } else {
        clean
    }
}

fn ensure_private_session_dir(dir: &Path) -> EdgeResult<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn write_private_session_file(path: &Path, content: &str) -> EdgeResult<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
    }
    Ok(())
}

/// Removes expired orphan session directories under `sessions_root` whose modification time is
/// older than `ttl`, returning the number of removed directories.
pub fn cleanup_expired_claude_session_dirs(sessions_root: &Path, ttl: Duration) -> usize {
    let Ok(entries) = std::fs::read_dir(sessions_root) else {
        return 0;
    };
    let now = SystemTime::now();
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let Ok(age) = now.duration_since(modified) else {
            continue;
        };
        if age >= ttl && std::fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Materializes inline `--settings`, `--mcp-config`, and long/multiline `--system-prompt` /
/// `--append-system-prompt` CLI arguments into fixed-path `0600` files inside a `0700`
/// per-session directory (`<base_dir>/claude-sessions/<session_key>/`).
///
/// Keeps Prompt Cache prefixes stable across turns and prevents Windows `claude.cmd` 8191-char
/// and newline argument truncation crashes.
pub fn materialize_claude_cli_args(
    base_dir: &Path,
    session_key: &str,
    args: &mut Vec<String>,
) -> EdgeResult<Option<PathBuf>> {
    let sessions_root = base_dir.join("claude-sessions");
    let _ = cleanup_expired_claude_session_dirs(&sessions_root, CLAUDE_SESSION_CONFIG_TTL);
    let session_dir = sessions_root.join(sanitize_session_dir_key(session_key));
    let mut dir_created = false;

    let mut ensure_dir = || -> EdgeResult<()> {
        if !dir_created {
            ensure_private_session_dir(&sessions_root)?;
            ensure_private_session_dir(&session_dir)?;
            dir_created = true;
        }
        Ok(())
    };

    let mut out = Vec::with_capacity(args.len());
    let mut i = 0usize;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--settings" && i + 1 < args.len() {
            let val = &args[i + 1];
            if val.trim_start().starts_with('{') {
                ensure_dir()?;
                let file_path = session_dir.join("settings.json");
                write_private_session_file(&file_path, val)?;
                out.push("--settings".to_string());
                out.push(file_path.to_string_lossy().to_string());
            } else {
                out.push(arg.clone());
                out.push(val.clone());
            }
            i += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--settings=") {
            if val.trim_start().starts_with('{') {
                ensure_dir()?;
                let file_path = session_dir.join("settings.json");
                write_private_session_file(&file_path, val)?;
                out.push("--settings".to_string());
                out.push(file_path.to_string_lossy().to_string());
            } else {
                out.push(arg.clone());
            }
            i += 1;
            continue;
        }
        if arg == "--mcp-config" && i + 1 < args.len() {
            let val = &args[i + 1];
            if val.trim_start().starts_with('{') {
                ensure_dir()?;
                let file_path = session_dir.join("mcp-config.json");
                write_private_session_file(&file_path, val)?;
                out.push("--mcp-config".to_string());
                out.push(file_path.to_string_lossy().to_string());
            } else {
                out.push(arg.clone());
                out.push(val.clone());
            }
            i += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--mcp-config=") {
            if val.trim_start().starts_with('{') {
                ensure_dir()?;
                let file_path = session_dir.join("mcp-config.json");
                write_private_session_file(&file_path, val)?;
                out.push("--mcp-config".to_string());
                out.push(file_path.to_string_lossy().to_string());
            } else {
                out.push(arg.clone());
            }
            i += 1;
            continue;
        }
        if (arg == "--system-prompt" || arg == "--append-system-prompt") && i + 1 < args.len() {
            let val = &args[i + 1];
            let needs_file = val.contains('\n')
                || val.contains('\r')
                || val.len() > INLINE_PROMPT_MATERIALIZE_THRESHOLD;
            if needs_file {
                ensure_dir()?;
                let (flag, fname) = if arg == "--system-prompt" {
                    ("--system-prompt-file", "system-prompt.txt")
                } else {
                    ("--append-system-prompt-file", "append-system-prompt.txt")
                };
                let file_path = session_dir.join(fname);
                write_private_session_file(&file_path, val)?;
                out.push(flag.to_string());
                out.push(file_path.to_string_lossy().to_string());
            } else {
                out.push(arg.clone());
                out.push(val.clone());
            }
            i += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--system-prompt=") {
            let needs_file = val.contains('\n')
                || val.contains('\r')
                || val.len() > INLINE_PROMPT_MATERIALIZE_THRESHOLD;
            if needs_file {
                ensure_dir()?;
                let file_path = session_dir.join("system-prompt.txt");
                write_private_session_file(&file_path, val)?;
                out.push("--system-prompt-file".to_string());
                out.push(file_path.to_string_lossy().to_string());
            } else {
                out.push(arg.clone());
            }
            i += 1;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--append-system-prompt=") {
            let needs_file = val.contains('\n')
                || val.contains('\r')
                || val.len() > INLINE_PROMPT_MATERIALIZE_THRESHOLD;
            if needs_file {
                ensure_dir()?;
                let file_path = session_dir.join("append-system-prompt.txt");
                write_private_session_file(&file_path, val)?;
                out.push("--append-system-prompt-file".to_string());
                out.push(file_path.to_string_lossy().to_string());
            } else {
                out.push(arg.clone());
            }
            i += 1;
            continue;
        }
        out.push(arg.clone());
        i += 1;
    }
    *args = out;
    Ok(dir_created.then_some(session_dir))
}

/// Enforces ADR-08 Claude Code compliance rules before spawning any child process.
pub fn build_claude_byok_env(
    extra_env: &HashMap<String, String>,
    allow_personal_cli_opt_in: bool,
) -> EdgeResult<(HashMap<String, String>, &'static str)> {
    let mut env = build_sanitized_env(&["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"]);
    apply_sanitized_extra_env(
        &mut env,
        extra_env,
        &["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"],
    );
    let has_api_key = env
        .get("ANTHROPIC_API_KEY")
        .is_some_and(|v| !v.trim().is_empty());
    if !has_api_key && !allow_personal_cli_opt_in {
        return Err(EdgeError::Harness {
            code: "CLAUDE_BYOK_REQUIRED",
            message: "Claude adapter requires ANTHROPIC_API_KEY by default (set allow_personal_cli_opt_in=true for personal local CLI opt-in; CLAUDE_CODE_OAUTH_TOKEN is always stripped)".to_string(),
        });
    }
    Ok((
        env,
        if has_api_key {
            "byok_api"
        } else {
            "byos_local"
        },
    ))
}

/// Extracts a `LocalHarnessUsage` snapshot from a Claude `stream-json` usage object
/// (`message_start`, `message_delta`, or `result`).
pub fn parse_claude_usage(val: &serde_json::Value) -> Option<LocalHarnessUsage> {
    let obj = val.as_object()?;
    let input_tokens = obj
        .get("input_tokens")
        .or_else(|| obj.get("inputTokens"))
        .and_then(|v| v.as_u64());
    let output_tokens = obj
        .get("output_tokens")
        .or_else(|| obj.get("outputTokens"))
        .and_then(|v| v.as_u64());
    let cache_read_tokens = obj
        .get("cache_read_input_tokens")
        .or_else(|| obj.get("cache_read_tokens"))
        .or_else(|| obj.get("cacheReadInputTokens"))
        .or_else(|| obj.get("cacheReadTokens"))
        .and_then(|v| v.as_u64());
    let cache_write_tokens = obj
        .get("cache_creation_input_tokens")
        .or_else(|| obj.get("cache_write_tokens"))
        .or_else(|| obj.get("cacheCreationInputTokens"))
        .or_else(|| obj.get("cacheWriteTokens"))
        .and_then(|v| v.as_u64());
    if input_tokens.is_none()
        && output_tokens.is_none()
        && cache_read_tokens.is_none()
        && cache_write_tokens.is_none()
    {
        return None;
    }
    Some(LocalHarnessUsage {
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
    })
}

fn merge_usage(dst: &mut Option<LocalHarnessUsage>, incoming: &LocalHarnessUsage) {
    let target = dst.get_or_insert_with(LocalHarnessUsage::default);
    if incoming.input_tokens.is_some() {
        target.input_tokens = incoming.input_tokens;
    }
    if incoming.output_tokens.is_some() {
        target.output_tokens = incoming.output_tokens;
    }
    if incoming.cache_read_tokens.is_some() {
        target.cache_read_tokens = incoming.cache_read_tokens;
    }
    if incoming.cache_write_tokens.is_some() {
        target.cache_write_tokens = incoming.cache_write_tokens;
    }
}

/// Synthesizes a bounded unified diff (capped at `MAX_DIFF_PATCH_BYTES`) when Claude invokes
/// `Edit`, `Write`, or `MultiEdit` with file content arguments.
pub fn synthesize_claude_tool_diff(
    tool_name: &str,
    input: &serde_json::Value,
) -> Option<(String, String)> {
    let obj = input.as_object()?;
    let path = obj
        .get("file_path")
        .or_else(|| obj.get("path"))
        .or_else(|| obj.get("file"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;

    match tool_name {
        "Edit" | "edit" => {
            let old_s = obj.get("old_string").and_then(|v| v.as_str())?;
            let new_s = obj.get("new_string").and_then(|v| v.as_str())?;
            Some((
                path.to_string(),
                synthesize_unified_diff(path, old_s, new_s, MAX_DIFF_PATCH_BYTES),
            ))
        }
        "Write" | "write" => {
            let content = obj.get("content").and_then(|v| v.as_str())?;
            Some((
                path.to_string(),
                synthesize_unified_diff(path, "", content, MAX_DIFF_PATCH_BYTES),
            ))
        }
        "MultiEdit" | "multi_edit" => {
            let edits = obj.get("edits").and_then(|v| v.as_array())?;
            let mut combined = String::new();
            for edit in edits {
                let Some(old_s) = edit.get("old_string").and_then(|v| v.as_str()) else {
                    continue;
                };
                let Some(new_s) = edit.get("new_string").and_then(|v| v.as_str()) else {
                    continue;
                };
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(&synthesize_unified_diff(
                    path,
                    old_s,
                    new_s,
                    MAX_DIFF_PATCH_BYTES,
                ));
                if combined.len() >= MAX_DIFF_PATCH_BYTES {
                    break;
                }
            }
            if combined.is_empty() {
                None
            } else {
                Some((
                    path.to_string(),
                    cap_diff_bytes(&combined, MAX_DIFF_PATCH_BYTES),
                ))
            }
        }
        _ => None,
    }
}

/// Extracts bounded unified diff patches from Claude Code structured patch tool results
/// (`tool_use_result.structuredPatch`, `structured_patch`, or direct `diff`/`patch` fields).
pub fn extract_claude_structured_patches(val: &serde_json::Value) -> Vec<(String, String)> {
    let Some(obj) = val.as_object() else {
        return Vec::new();
    };
    let path = obj
        .get("filePath")
        .or_else(|| obj.get("file_path"))
        .or_else(|| obj.get("path"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut patches = Vec::new();
    if let Some(hunks) = obj
        .get("structuredPatch")
        .or_else(|| obj.get("structured_patch"))
        .and_then(|v| v.as_array())
        && !hunks.is_empty()
    {
        let target_path = path.unwrap_or("patch");
        let mut diff = format!("--- a/{target_path}\n+++ b/{target_path}\n");
        for hunk in hunks {
            let old_start = hunk.get("oldStart").and_then(|v| v.as_u64()).unwrap_or(1);
            let old_lines = hunk.get("oldLines").and_then(|v| v.as_u64()).unwrap_or(0);
            let new_start = hunk.get("newStart").and_then(|v| v.as_u64()).unwrap_or(1);
            let new_lines = hunk.get("newLines").and_then(|v| v.as_u64()).unwrap_or(0);
            diff.push_str(&format!(
                "@@ -{old_start},{old_lines} +{new_start},{new_lines} @@\n"
            ));
            if let Some(lines) = hunk.get("lines").and_then(|v| v.as_array()) {
                for line in lines {
                    if let Some(s) = line.as_str() {
                        diff.push_str(s);
                        diff.push('\n');
                    }
                }
            }
            if diff.len() >= MAX_DIFF_PATCH_BYTES {
                break;
            }
        }
        patches.push((
            target_path.to_string(),
            cap_diff_bytes(&diff, MAX_DIFF_PATCH_BYTES),
        ));
        return patches;
    }

    if let Some(raw_diff) = obj
        .get("diff")
        .or_else(|| obj.get("patch"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let target_path = path.unwrap_or("patch");
        patches.push((
            target_path.to_string(),
            cap_diff_bytes(raw_diff, MAX_DIFF_PATCH_BYTES),
        ));
    }
    patches
}

pub struct ClaudeByokAdapter;

impl ClaudeByokAdapter {
    pub const PROTOCOL: LocalHarnessProtocol = LocalHarnessProtocol::ClaudeByok;

    pub async fn start(ctx: AdapterStartContext) -> EdgeResult<LocalHarnessSession> {
        let (mut child_env, effective_billing) =
            build_claude_byok_env(&ctx.env, ctx.request.allow_personal_cli_opt_in)?;
        let isolation = plan_own_memory_isolation(
            "claude",
            ctx.own_memory_mode(),
            ctx.strict_setting_sources(),
        );
        for (k, v) in &isolation.env_overrides {
            child_env.insert(k.clone(), v.clone());
        }
        for (k, v) in
            crate::tls::build_trusted_proxy_env(&crate::tls::get_active_network_proxy_config())
        {
            child_env.insert(k, v);
        }
        if let Some(ref warning) = isolation.warning {
            tracing::warn!(harness = "claude", warning = %warning, "harness own-memory isolation notice");
        }

        let mut args = vec![
            "-p".to_string(),
            "--input-format".to_string(),
            "stream-json".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--verbose".to_string(),
            "--permission-prompt-tool".to_string(),
            "stdio".to_string(),
        ];
        if let Some(ref model) = ctx.request.model {
            args.push("--model".to_string());
            args.push(sanitize_cli_option_value("model", model)?);
        }
        let initial_sid = match ctx.request.external_session_id {
            Some(ref sid) => {
                let clean = sanitize_cli_option_value("external_session_id", sid)?;
                args.push("--resume".to_string());
                args.push(clean.clone());
                Some(clean)
            }
            None => None,
        };
        args.extend(sanitize_extra_args(&ctx.request.args)?);
        args.extend(isolation.extra_args);
        if let Some(ref patch) = isolation.claude_settings_patch {
            merge_claude_settings_arg(&mut args, patch)?;
        }
        for srv in &ctx.request.mcp_servers {
            merge_claude_mcp_config_arg(&mut args, srv)?;
        }
        if let Some(cfg) = ctx.memory_hub_mcp() {
            let srv = build_memory_hub_mcp_server(cfg);
            merge_claude_mcp_config_arg(&mut args, &srv)?;
        }
        let session_key = ctx
            .request
            .external_session_id
            .as_deref()
            .or(ctx.request.conversation_id.as_deref())
            .unwrap_or(&ctx.request.run_id);
        let _ = materialize_claude_cli_args(&default_edge_data_dir(), session_key, &mut args)?;

        let state_machine = Arc::new(Mutex::new(RunRaceStateMachine::new()));
        state_machine.lock().await.mark_starting()?;

        let sandbox = ctx.sandbox_config();
        let spawned = ManagedProcess::spawn_async_sandboxed(
            &ctx.binary_path,
            &args,
            &ctx.resolved_cwd,
            &child_env,
            &sandbox,
        )
        .await?;
        let pid = spawned.process.pid();
        let done_token = CancellationToken::new();
        let stdin_tx = spawn_stdin_json_writer_with_shutdown(spawned.stdin, done_token.clone());
        let stderr_buf = spawn_stderr_collector(spawned.stderr);
        let ctrl_seq = Arc::new(AtomicU64::new(0));

        let (steer_tx, mut steer_rx) = mpsc::channel::<(String, String)>(16);
        let (cancel_tx, mut cancel_rx) = mpsc::channel::<String>(4);

        {
            let sm = state_machine.clone();
            let stdin = stdin_tx.clone();
            let seq = ctrl_seq.clone();
            let done = done_token.clone();
            tokio::spawn(async move {
                loop {
                    let maybe_item = tokio::select! {
                        _ = done.cancelled() => None,
                        item = steer_rx.recv() => item,
                    };
                    let Some((prompt, mode)) = maybe_item else {
                        break;
                    };
                    let dispatch_now = sm
                        .lock()
                        .await
                        .prepare_steer(prompt.clone(), mode.clone())
                        .unwrap_or(false);
                    if dispatch_now {
                        if mode == "steer" {
                            let id = format!("ctrl-{}", seq.fetch_add(1, Ordering::Relaxed) + 1);
                            let _ = stdin
                                .send(serde_json::json!({
                                    "type": "control_request",
                                    "request_id": id,
                                    "request": { "subtype": "interrupt" }
                                }))
                                .await;
                        }
                        let _ = stdin
                            .send(serde_json::json!({
                                "type": "user",
                                "message": { "role": "user", "content": prompt }
                            }))
                            .await;
                    }
                }
            });
        }

        {
            let sm = state_machine.clone();
            let stdin = stdin_tx.clone();
            let seq = ctrl_seq.clone();
            let done = done_token.clone();
            tokio::spawn(async move {
                let maybe_reason = tokio::select! {
                    _ = done.cancelled() => None,
                    r = cancel_rx.recv() => r,
                };
                if let Some(reason) = maybe_reason
                    && sm.lock().await.begin_cancel(&reason)
                {
                    let id = format!("ctrl-{}", seq.fetch_add(1, Ordering::Relaxed) + 1);
                    let _ = stdin
                        .send(serde_json::json!({
                            "type": "control_request",
                            "request_id": id,
                            "request": { "subtype": "interrupt" }
                        }))
                        .await;
                }
            });
        }

        state_machine.lock().await.mark_running();
        let _ = stdin_tx
            .send(serde_json::json!({
                "type": "user",
                "message": { "role": "user", "content": ctx.request.prompt }
            }))
            .await;

        let run_id = ctx.request.run_id.clone();
        let server_id = ctx.request.server_id.clone();
        let conversation_id = ctx.request.conversation_id.clone();
        let sm_loop = state_machine.clone();
        let proc_loop = spawned.process.clone();
        let event_tx = ctx.event_tx.clone();
        let stdin_reader = stdin_tx.clone();
        let seq_reader = ctrl_seq.clone();
        let timeout_ms = ctx.request.timeout_ms;
        let kill_grace = ctx.kill_grace;
        let done_for_loop = done_token;

        let exit_handle = tokio::spawn(async move {
            let mut session_id = initial_sid;
            let mut accumulated_text = String::new();
            let mut last_usage: Option<LocalHarnessUsage> = None;
            let mut saw_stream_delta = false;
            let stdout = spawned.stdout;
            let mut broke_on_turn_end = false;

            let (line_tx, mut line_rx) = mpsc::channel::<String>(256);
            let reader_task = tokio::spawn(async move {
                read_ndjson_lines_to_channel(stdout, line_tx).await;
            });

            let timeout_sleep = tokio::time::sleep(
                timeout_ms
                    .map(|ms| Duration::from_millis(ms.max(50)))
                    .unwrap_or_else(|| Duration::from_secs(86_400 * 365)),
            );
            tokio::pin!(timeout_sleep);
            let has_timeout = timeout_ms.is_some();

            loop {
                let maybe_line = tokio::select! {
                    line = line_rx.recv() => line,
                    _ = &mut timeout_sleep, if has_timeout => {
                        let ms = timeout_ms.unwrap_or(0);
                        let maybe_ev = {
                            let mut sm = sm_loop.lock().await;
                            if sm.mark_failed() {
                                let seq = sm.next_seq();
                                Some(LocalHarnessEvent::new(
                                    run_id.clone(),
                                    server_id.clone(),
                                    conversation_id.clone(),
                                    seq,
                                    LocalHarnessEventPayload::Error {
                                        code: "TIMEOUT".into(),
                                        message: format!("claude harness run timed out after {ms}ms"),
                                        recoverable: Some(false),
                                    },
                                ))
                            } else {
                                None
                            }
                        };
                        if let Some(ev) = maybe_ev {
                            let _ = event_tx.send(ev).await;
                        }
                        broke_on_turn_end = true;
                        break;
                    }
                };
                let Some(line) = maybe_line else { break };
                let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
                    continue;
                };
                let Some(obj) = val.as_object() else { continue };
                if let Some(sid) = obj.get("session_id").and_then(|v| v.as_str()) {
                    session_id = Some(sid.to_string());
                }
                let msg_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match msg_type {
                    "stream_event" => {
                        if let Some(ev) = obj.get("event").and_then(|v| v.as_object()) {
                            match ev.get("type").and_then(|v| v.as_str()) {
                                Some("content_block_delta") => {
                                    if let Some(delta) = ev.get("delta").and_then(|v| v.as_object())
                                    {
                                        match delta.get("type").and_then(|v| v.as_str()) {
                                            Some("text_delta") => {
                                                if let Some(text) =
                                                    delta.get("text").and_then(|v| v.as_str())
                                                {
                                                    saw_stream_delta = true;
                                                    append_bounded_text(
                                                        &mut accumulated_text,
                                                        text,
                                                        MAX_ACCUMULATED_OUTPUT_BYTES,
                                                    );
                                                    let seq = sm_loop.lock().await.next_seq();
                                                    let _ = event_tx
                                                        .send(LocalHarnessEvent::new(
                                                            run_id.clone(),
                                                            server_id.clone(),
                                                            conversation_id.clone(),
                                                            seq,
                                                            LocalHarnessEventPayload::TextDelta {
                                                                text: text.to_string(),
                                                                message_id: None,
                                                            },
                                                        ))
                                                        .await;
                                                }
                                            }
                                            Some("thinking_delta") => {
                                                if let Some(thinking) = delta
                                                    .get("thinking")
                                                    .or_else(|| delta.get("text"))
                                                    .and_then(|v| v.as_str())
                                                {
                                                    let seq = sm_loop.lock().await.next_seq();
                                                    let _ = event_tx
                                                        .send(LocalHarnessEvent::new(
                                                            run_id.clone(),
                                                            server_id.clone(),
                                                            conversation_id.clone(),
                                                            seq,
                                                            LocalHarnessEventPayload::ThinkingDelta {
                                                                text: thinking.to_string(),
                                                                message_id: None,
                                                            },
                                                        ))
                                                        .await;
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                Some("message_start") => {
                                    if let Some(usage) = ev
                                        .get("message")
                                        .and_then(|m| m.get("usage"))
                                        .and_then(parse_claude_usage)
                                    {
                                        merge_usage(&mut last_usage, &usage);
                                        let seq = sm_loop.lock().await.next_seq();
                                        let _ = event_tx
                                            .send(LocalHarnessEvent::new(
                                                run_id.clone(),
                                                server_id.clone(),
                                                conversation_id.clone(),
                                                seq,
                                                LocalHarnessEventPayload::Usage {
                                                    usage,
                                                    billing_mode: Some(
                                                        effective_billing.to_string(),
                                                    ),
                                                },
                                            ))
                                            .await;
                                    }
                                }
                                Some("message_delta") => {
                                    if let Some(usage) =
                                        ev.get("usage").and_then(parse_claude_usage)
                                    {
                                        merge_usage(&mut last_usage, &usage);
                                        let seq = sm_loop.lock().await.next_seq();
                                        let _ = event_tx
                                            .send(LocalHarnessEvent::new(
                                                run_id.clone(),
                                                server_id.clone(),
                                                conversation_id.clone(),
                                                seq,
                                                LocalHarnessEventPayload::Usage {
                                                    usage,
                                                    billing_mode: Some(
                                                        effective_billing.to_string(),
                                                    ),
                                                },
                                            ))
                                            .await;
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    "assistant" => {
                        if let Some(blocks) =
                            val.pointer("/message/content").and_then(|v| v.as_array())
                        {
                            for b in blocks {
                                let btype = b.get("type").and_then(|v| v.as_str()).unwrap_or("");
                                if btype == "text" && !saw_stream_delta {
                                    if let Some(t) = b.get("text").and_then(|v| v.as_str()) {
                                        append_bounded_text(
                                            &mut accumulated_text,
                                            t,
                                            MAX_ACCUMULATED_OUTPUT_BYTES,
                                        );
                                        let seq = sm_loop.lock().await.next_seq();
                                        let _ = event_tx
                                            .send(LocalHarnessEvent::new(
                                                run_id.clone(),
                                                server_id.clone(),
                                                conversation_id.clone(),
                                                seq,
                                                LocalHarnessEventPayload::TextDelta {
                                                    text: t.to_string(),
                                                    message_id: None,
                                                },
                                            ))
                                            .await;
                                    }
                                } else if btype == "tool_use" {
                                    let tool_call_id = b
                                        .get("id")
                                        .and_then(|v| v.as_str())
                                        .map(ToString::to_string)
                                        .unwrap_or_else(|| {
                                            format!(
                                                "claude-tool-{}",
                                                seq_reader.fetch_add(1, Ordering::Relaxed)
                                            )
                                        });
                                    let tool_name = b
                                        .get("name")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("tool")
                                        .to_string();
                                    let input_val = b.get("input").cloned();
                                    let synthesized_diff = input_val.as_ref().and_then(|inp| {
                                        synthesize_claude_tool_diff(&tool_name, inp)
                                    });
                                    let seq = sm_loop.lock().await.next_seq();
                                    let _ = event_tx
                                        .send(LocalHarnessEvent::new(
                                            run_id.clone(),
                                            server_id.clone(),
                                            conversation_id.clone(),
                                            seq,
                                            LocalHarnessEventPayload::ToolCall {
                                                tool_call_id,
                                                tool_name,
                                                input: input_val,
                                                status: Some("running".to_string()),
                                            },
                                        ))
                                        .await;
                                    if let Some((path, diff)) = synthesized_diff {
                                        let language = infer_language_from_path(&path);
                                        let seq = sm_loop.lock().await.next_seq();
                                        let _ = event_tx
                                            .send(LocalHarnessEvent::new(
                                                run_id.clone(),
                                                server_id.clone(),
                                                conversation_id.clone(),
                                                seq,
                                                LocalHarnessEventPayload::DiffPatch {
                                                    path,
                                                    diff,
                                                    worktree_id: None,
                                                    language,
                                                },
                                            ))
                                            .await;
                                    }
                                }
                            }
                        }
                    }
                    "user" => {
                        if let Some(blocks) =
                            val.pointer("/message/content").and_then(|v| v.as_array())
                        {
                            for b in blocks {
                                if b.get("type").and_then(|v| v.as_str()) == Some("tool_result") {
                                    let tool_call_id = b
                                        .get("tool_use_id")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("claude-tool")
                                        .to_string();
                                    let content_val = b.get("content").cloned();
                                    let seq = sm_loop.lock().await.next_seq();
                                    let _ = event_tx
                                        .send(LocalHarnessEvent::new(
                                            run_id.clone(),
                                            server_id.clone(),
                                            conversation_id.clone(),
                                            seq,
                                            LocalHarnessEventPayload::ToolResult {
                                                tool_call_id,
                                                tool_name: None,
                                                output: content_val.clone(),
                                                is_error: b
                                                    .get("is_error")
                                                    .and_then(|v| v.as_bool()),
                                            },
                                        ))
                                        .await;
                                    if let Some(ref c) = content_val {
                                        for (path, diff) in extract_claude_structured_patches(c) {
                                            let language = infer_language_from_path(&path);
                                            let seq = sm_loop.lock().await.next_seq();
                                            let _ = event_tx
                                                .send(LocalHarnessEvent::new(
                                                    run_id.clone(),
                                                    server_id.clone(),
                                                    conversation_id.clone(),
                                                    seq,
                                                    LocalHarnessEventPayload::DiffPatch {
                                                        path,
                                                        diff,
                                                        worktree_id: None,
                                                        language,
                                                    },
                                                ))
                                                .await;
                                        }
                                    }
                                }
                            }
                        }
                        if let Some(res_obj) = obj.get("tool_use_result") {
                            for (path, diff) in extract_claude_structured_patches(res_obj) {
                                let language = infer_language_from_path(&path);
                                let seq = sm_loop.lock().await.next_seq();
                                let _ = event_tx
                                    .send(LocalHarnessEvent::new(
                                        run_id.clone(),
                                        server_id.clone(),
                                        conversation_id.clone(),
                                        seq,
                                        LocalHarnessEventPayload::DiffPatch {
                                            path,
                                            diff,
                                            worktree_id: None,
                                            language,
                                        },
                                    ))
                                    .await;
                            }
                        }
                    }
                    "control_request" => {
                        let req_obj = obj.get("request").and_then(|v| v.as_object());
                        if req_obj
                            .and_then(|r| r.get("subtype"))
                            .and_then(|v| v.as_str())
                            == Some("can_use_tool")
                        {
                            let request_id = obj
                                .get("request_id")
                                .and_then(|v| v.as_str())
                                .map(ToString::to_string)
                                .unwrap_or_else(|| {
                                    format!("perm-{}", seq_reader.fetch_add(1, Ordering::Relaxed))
                                });
                            let tool_name = req_obj
                                .and_then(|r| r.get("tool_name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool")
                                .to_string();
                            let original_input = req_obj
                                .and_then(|r| r.get("input"))
                                .cloned()
                                .unwrap_or_else(|| serde_json::json!({}));

                            let rid_clone = request_id.clone();
                            let orig_clone = original_input.clone();
                            let reply_tx = stdin_reader.clone();
                            let maybe_ev = {
                                let mut sm = sm_loop.lock().await;
                                let registered = sm.register_permission(
                                    request_id.clone(),
                                    Box::new(move |dec: PermissionDecision| {
                                        let inner = if dec.behavior == "allow" {
                                            serde_json::json!({
                                                "behavior": "allow",
                                                "updatedInput": dec.updated_input.unwrap_or(orig_clone),
                                            })
                                        } else {
                                            serde_json::json!({
                                                "behavior": "deny",
                                                "message": dec.reason.unwrap_or_else(|| "Denied by user".into()),
                                            })
                                        };
                                        let payload = serde_json::json!({
                                            "type": "control_response",
                                            "response": {
                                                "subtype": "success",
                                                "request_id": rid_clone,
                                                "response": inner,
                                            }
                                        });
                                        tokio::spawn(async move {
                                            let _ = reply_tx.send(payload).await;
                                        });
                                    }),
                                );
                                if registered {
                                    let seq = sm.next_seq();
                                    Some(LocalHarnessEvent::new(
                                        run_id.clone(),
                                        server_id.clone(),
                                        conversation_id.clone(),
                                        seq,
                                        LocalHarnessEventPayload::PermissionRequest {
                                            request_id,
                                            tool_name: tool_name.clone(),
                                            title: Some(tool_name),
                                            description: None,
                                            input: Some(original_input),
                                            options: vec![
                                                PermissionOption {
                                                    option_id: "allow".into(),
                                                    label: "Allow".into(),
                                                    kind: Some("allow_once".into()),
                                                },
                                                PermissionOption {
                                                    option_id: "deny".into(),
                                                    label: "Deny".into(),
                                                    kind: Some("reject_once".into()),
                                                },
                                            ],
                                            raw_kind: Some("can_use_tool".into()),
                                        },
                                    ))
                                } else {
                                    None
                                }
                            };
                            if let Some(ev) = maybe_ev {
                                let _ = event_tx.send(ev).await;
                            }
                        }
                    }
                    "result" => {
                        if let Some(usage) = obj.get("usage").and_then(parse_claude_usage) {
                            merge_usage(&mut last_usage, &usage);
                            let seq = sm_loop.lock().await.next_seq();
                            let _ = event_tx
                                .send(LocalHarnessEvent::new(
                                    run_id.clone(),
                                    server_id.clone(),
                                    conversation_id.clone(),
                                    seq,
                                    LocalHarnessEventPayload::Usage {
                                        usage,
                                        billing_mode: Some(effective_billing.to_string()),
                                    },
                                ))
                                .await;
                        }
                        let is_error = obj
                            .get("is_error")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let maybe_ev = {
                            let mut sm = sm_loop.lock().await;
                            if is_error {
                                if sm.mark_failed() {
                                    let msg = obj
                                        .get("result")
                                        .or_else(|| obj.get("error"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("Claude run failed")
                                        .to_string();
                                    let seq = sm.next_seq();
                                    Some(LocalHarnessEvent::new(
                                        run_id.clone(),
                                        server_id.clone(),
                                        conversation_id.clone(),
                                        seq,
                                        LocalHarnessEventPayload::Error {
                                            code: "CLAUDE_RESULT_ERROR".into(),
                                            message: msg,
                                            recoverable: Some(false),
                                        },
                                    ))
                                } else {
                                    None
                                }
                            } else if sm.mark_completed() {
                                if accumulated_text.is_empty()
                                    && let Some(res_text) =
                                        obj.get("result").and_then(|v| v.as_str())
                                {
                                    accumulated_text = res_text.to_string();
                                }
                                let seq = sm.next_seq();
                                Some(LocalHarnessEvent::new(
                                    run_id.clone(),
                                    server_id.clone(),
                                    conversation_id.clone(),
                                    seq,
                                    LocalHarnessEventPayload::Done {
                                        stop_reason: obj
                                            .get("subtype")
                                            .and_then(|v| v.as_str())
                                            .map(ToString::to_string)
                                            .or_else(|| Some("success".into())),
                                        external_session_id: session_id.clone(),
                                        content: if accumulated_text.is_empty() {
                                            None
                                        } else {
                                            Some(accumulated_text.clone())
                                        },
                                        usage: last_usage.clone(),
                                        billing_mode: Some(effective_billing.to_string()),
                                    },
                                ))
                            } else {
                                None
                            }
                        };
                        if let Some(ev) = maybe_ev {
                            let _ = event_tx.send(ev).await;
                        }
                        broke_on_turn_end = true;
                        break;
                    }
                    "error" => {
                        let msg = obj
                            .get("message")
                            .or_else(|| obj.get("error"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("Claude CLI error")
                            .to_string();
                        let maybe_ev = {
                            let mut sm = sm_loop.lock().await;
                            if sm.mark_failed() {
                                let seq = sm.next_seq();
                                Some(LocalHarnessEvent::new(
                                    run_id.clone(),
                                    server_id.clone(),
                                    conversation_id.clone(),
                                    seq,
                                    LocalHarnessEventPayload::Error {
                                        code: "CLAUDE_ERROR".into(),
                                        message: msg,
                                        recoverable: Some(false),
                                    },
                                ))
                            } else {
                                None
                            }
                        };
                        if let Some(ev) = maybe_ev {
                            let _ = event_tx.send(ev).await;
                        }
                    }
                    _ => {}
                }
            }

            done_for_loop.cancel();
            drop(stdin_reader);
            drop(line_rx);

            let status = if broke_on_turn_end {
                proc_loop
                    .wait_or_kill(
                        kill_grace.clamp(Duration::from_millis(50), Duration::from_millis(300)),
                        kill_grace,
                    )
                    .await
            } else {
                proc_loop.wait_or_kill(POST_EOF_EXIT_WAIT, kill_grace).await
            };
            reader_task.abort();
            let _ = reader_task.await;

            let detail = stderr_buf.lock().await.trim().to_string();
            let final_ev = {
                let mut sm = sm_loop.lock().await;
                if !sm.is_terminal() {
                    if sm.state() == RunLifecycleState::Cancelling {
                        sm.mark_cancelled();
                        let seq = sm.next_seq();
                        Some(LocalHarnessEvent::new(
                            run_id.clone(),
                            server_id.clone(),
                            conversation_id.clone(),
                            seq,
                            LocalHarnessEventPayload::Done {
                                stop_reason: Some("cancelled".into()),
                                external_session_id: session_id,
                                content: None,
                                usage: None,
                                billing_mode: Some(effective_billing.to_string()),
                            },
                        ))
                    } else if status.as_ref().is_ok_and(|s| s.success()) {
                        sm.mark_completed();
                        let seq = sm.next_seq();
                        Some(LocalHarnessEvent::new(
                            run_id.clone(),
                            server_id.clone(),
                            conversation_id.clone(),
                            seq,
                            LocalHarnessEventPayload::Done {
                                stop_reason: Some("end_turn".into()),
                                external_session_id: session_id,
                                content: if accumulated_text.is_empty() {
                                    None
                                } else {
                                    Some(accumulated_text)
                                },
                                usage: None,
                                billing_mode: Some(effective_billing.to_string()),
                            },
                        ))
                    } else {
                        sm.mark_failed();
                        let seq = sm.next_seq();
                        Some(LocalHarnessEvent::new(
                            run_id.clone(),
                            server_id.clone(),
                            conversation_id.clone(),
                            seq,
                            LocalHarnessEventPayload::Error {
                                code: "PROCESS_EXIT".into(),
                                message: format_unexpected_exit("claude", &status, &detail),
                                recoverable: Some(false),
                            },
                        ))
                    }
                } else {
                    None
                }
            };
            if let Some(ev) = final_ev {
                let _ = event_tx.send(ev).await;
            }
        });

        Ok(LocalHarnessSession {
            run_id: ctx.request.run_id,
            engine: ctx.request.engine,
            protocol: Self::PROTOCOL,
            pid,
            state_machine,
            process: spawned.process,
            steer_tx,
            cancel_tx,
            control_tx: None,
            exit_handle: Mutex::new(Some(exit_handle)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_byok_strips_oauth_token_and_requires_api_key_by_default() {
        let mut extra = HashMap::new();
        extra.insert("CLAUDE_CODE_OAUTH_TOKEN".into(), "oauth-secret".into());
        // Unless ANTHROPIC_API_KEY is in process env, strict BYOK fails closed
        if std::env::var("ANTHROPIC_API_KEY").is_err() {
            assert!(build_claude_byok_env(&extra, false).is_err());
        }
        let (env, billing) = build_claude_byok_env(&extra, true).unwrap();
        assert!(!env.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
        assert!(billing == "byos_local" || billing == "byok_api");

        extra.insert("ANTHROPIC_API_KEY".into(), "sk-ant-test".into());
        let (env2, billing2) = build_claude_byok_env(&extra, false).unwrap();
        assert_eq!(billing2, "byok_api");
        assert!(!env2.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
        assert_eq!(
            env2.get("ANTHROPIC_API_KEY").map(String::as_str),
            Some("sk-ant-test")
        );
    }

    #[test]
    fn claude_diff_synthesis_and_256kib_cap() {
        let edit_in = serde_json::json!({
            "file_path": "src/main.rs",
            "old_string": "fn main() {\n    println!(\"old\");\n}",
            "new_string": "fn main() {\n    println!(\"new\");\n}"
        });
        let (path, diff) = synthesize_claude_tool_diff("Edit", &edit_in).unwrap();
        assert_eq!(path, "src/main.rs");
        assert!(diff.contains("--- a/src/main.rs"));
        assert!(diff.contains("-    println!(\"old\");"));
        assert!(diff.contains("+    println!(\"new\");"));

        let write_in = serde_json::json!({
            "file_path": "hello.py",
            "content": "print('hi')\n"
        });
        let (wpath, wdiff) = synthesize_claude_tool_diff("Write", &write_in).unwrap();
        assert_eq!(wpath, "hello.py");
        assert!(wdiff.contains("--- /dev/null"));
        assert!(wdiff.contains("+print('hi')"));

        let multi_in = serde_json::json!({
            "file_path": "lib.ts",
            "edits": [
                {"old_string": "a = 1", "new_string": "a = 2"},
                {"old_string": "b = 3", "new_string": "b = 4"}
            ]
        });
        let (mpath, mdiff) = synthesize_claude_tool_diff("MultiEdit", &multi_in).unwrap();
        assert_eq!(mpath, "lib.ts");
        assert!(mdiff.contains("+a = 2"));
        assert!(mdiff.contains("+b = 4"));

        // Huge Write content is strictly capped at 256 KiB
        let huge_in = serde_json::json!({
            "file_path": "big.txt",
            "content": "x\n".repeat(200_000)
        });
        let (_, huge_diff) = synthesize_claude_tool_diff("Write", &huge_in).unwrap();
        assert!(huge_diff.len() <= MAX_DIFF_PATCH_BYTES);
        assert!(huge_diff.contains("[diff truncated]"));
    }

    #[test]
    fn claude_structured_patch_and_usage_parsing() {
        let structured = serde_json::json!({
            "filePath": "src/app.rs",
            "structuredPatch": [{
                "oldStart": 10,
                "oldLines": 1,
                "newStart": 10,
                "newLines": 1,
                "lines": ["-let x = 1;", "+let x = 2;"]
            }]
        });
        let patches = extract_claude_structured_patches(&structured);
        assert_eq!(patches.len(), 1);
        assert_eq!(patches[0].0, "src/app.rs");
        assert!(patches[0].1.contains("@@ -10,1 +10,1 @@"));
        assert!(patches[0].1.contains("+let x = 2;"));

        let usage = parse_claude_usage(&serde_json::json!({
            "input_tokens": 120,
            "output_tokens": 45,
            "cache_read_input_tokens": 80,
            "cache_creation_input_tokens": 10
        }))
        .unwrap();
        assert_eq!(usage.input_tokens, Some(120));
        assert_eq!(usage.output_tokens, Some(45));
        assert_eq!(usage.cache_read_tokens, Some(80));
        assert_eq!(usage.cache_write_tokens, Some(10));
    }

    #[test]
    fn materialize_claude_cli_args_writes_private_fixed_files_and_cleans_orphans() {
        let tmp = tempfile::tempdir().unwrap();
        let long_prompt = format!("Line 1\n{}", "a".repeat(600));
        let mut args = vec![
            "-p".to_string(),
            "--settings".to_string(),
            r#"{"permissions":{"allow":["Read"]}}"#.to_string(),
            "--mcp-config".to_string(),
            r#"{"mcpServers":{"hub":{"command":"fdbase"}}}"#.to_string(),
            "--system-prompt".to_string(),
            long_prompt.clone(),
        ];

        let dir = materialize_claude_cli_args(tmp.path(), "conv-42", &mut args)
            .unwrap()
            .unwrap();
        assert!(dir.ends_with("claude-sessions/conv-42"));

        let settings_idx = args.iter().position(|a| a == "--settings").unwrap();
        let settings_path = PathBuf::from(&args[settings_idx + 1]);
        assert_eq!(settings_path, dir.join("settings.json"));
        assert_eq!(
            std::fs::read_to_string(&settings_path).unwrap(),
            r#"{"permissions":{"allow":["Read"]}}"#
        );

        let mcp_idx = args.iter().position(|a| a == "--mcp-config").unwrap();
        let mcp_path = PathBuf::from(&args[mcp_idx + 1]);
        assert_eq!(mcp_path, dir.join("mcp-config.json"));

        let sp_idx = args
            .iter()
            .position(|a| a == "--system-prompt-file")
            .unwrap();
        let sp_path = PathBuf::from(&args[sp_idx + 1]);
        assert_eq!(sp_path, dir.join("system-prompt.txt"));
        assert_eq!(std::fs::read_to_string(&sp_path).unwrap(), long_prompt);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            let file_mode = std::fs::metadata(&settings_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        // Cleanup with zero TTL removes orphan session dir
        let removed = cleanup_expired_claude_session_dirs(
            &tmp.path().join("claude-sessions"),
            Duration::ZERO,
        );
        assert_eq!(removed, 1);
        assert!(!dir.exists());
    }
}
