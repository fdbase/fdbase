//! Hardened Stdio MCP transport policy and child-process environment isolation.

use std::collections::HashMap;
use std::process::Stdio;
use std::time::Duration;

use fdbase_proto::AppError;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::mcp::{MCP_PROTOCOL_VERSION, MCP_RPC_TIMEOUT_SECS, extract_jsonrpc_result};

/// Environment variable that must be explicitly set to `true` or `1` to enable Stdio MCP servers.
pub const FDBASE_ALLOW_STDIO_MCP_ENV: &str = "FDBASE_ALLOW_STDIO_MCP";

/// Host environment variables permitted to pass through to Stdio MCP child processes.
pub const STDIO_ENV_ALLOWLIST: &[&str] = &[
    "PATH", "HOME", "USER", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ",
];

/// Parses the `FDBASE_ALLOW_STDIO_MCP` value; only `"true"` (case-insensitive) or `"1"` enables it.
#[must_use]
pub fn parse_stdio_mcp_allowed(raw: Option<&str>) -> bool {
    raw.map(str::trim)
        .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1")
}

/// Returns `true` when `FDBASE_ALLOW_STDIO_MCP` is explicitly set to `true` or `1`.
#[must_use]
pub fn is_stdio_mcp_allowed() -> bool {
    let val = std::env::var(FDBASE_ALLOW_STDIO_MCP_ENV).ok();
    parse_stdio_mcp_allowed(val.as_deref())
}

/// Enforces the default-deny policy for Stdio MCP transport.
pub fn ensure_stdio_mcp_allowed() -> Result<(), AppError> {
    if is_stdio_mcp_allowed() {
        Ok(())
    } else {
        Err(AppError::Forbidden(format!(
            "Stdio MCP transport is disabled by default for security; set {FDBASE_ALLOW_STDIO_MCP_ENV}=true to enable"
        )))
    }
}

/// Returns `true` if an environment variable name matches a sensitive credential/secret pattern
/// that must never be leaked to Stdio MCP child processes.
#[must_use]
pub fn is_sensitive_env_key(key: &str) -> bool {
    let upper = key.trim().to_ascii_uppercase();
    upper == "DATABASE_URL"
        || upper == "PGPASSWORD"
        || upper == "PGPASSFILE"
        || upper.starts_with("FDBASE_")
        || upper.starts_with("AWS_SECRET_")
        || upper == "KEY"
        || upper.ends_with("_KEY")
        || upper == "SECRET"
        || upper.ends_with("_SECRET")
        || upper == "TOKEN"
        || upper.ends_with("_TOKEN")
        || upper == "PASSWORD"
        || upper.ends_with("_PASSWORD")
}

/// Builds a strictly sanitized child environment for Stdio MCP processes:
/// - Starts from an empty environment (paired with `Command::env_clear()`).
/// - Copies only [`STDIO_ENV_ALLOWLIST`] keys from `host_env`.
/// - Merges optional user-specified `explicit_env` keys only when non-sensitive and valid.
#[must_use]
pub fn build_sanitized_stdio_env<I>(
    host_env: I,
    explicit_env: &HashMap<String, String>,
) -> HashMap<String, String>
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut sanitized = HashMap::new();
    for (k, v) in host_env {
        if STDIO_ENV_ALLOWLIST.contains(&k.as_str()) && !is_sensitive_env_key(&k) {
            sanitized.insert(k, v);
        }
    }
    for (k, v) in explicit_env {
        let trimmed = k.trim();
        if trimmed.is_empty()
            || trimmed.contains('=')
            || trimmed.contains('\0')
            || v.contains('\0')
            || is_sensitive_env_key(trimmed)
        {
            continue;
        }
        sanitized.insert(trimmed.to_string(), v.clone());
    }
    sanitized
}

/// Executes an `initialize` + `notifications/initialized` + target JSON-RPC 2.0 request against a
/// stdio MCP child process with fail-closed policy enforcement, cleared/sanitized environment,
/// a strict 15-second timeout, and guaranteed child cleanup.
pub(crate) async fn call_stdio_rpc(
    command: &str,
    args: &[String],
    method: &str,
    params: Value,
) -> Result<Value, AppError> {
    ensure_stdio_mcp_allowed()?;
    let sanitized_env = build_sanitized_stdio_env(std::env::vars(), &HashMap::new());
    call_stdio_rpc_with_env(command, args, method, params, &sanitized_env).await
}

async fn call_stdio_rpc_with_env(
    command: &str,
    args: &[String],
    method: &str,
    params: Value,
    sanitized_env: &HashMap<String, String>,
) -> Result<Value, AppError> {
    let mut child = Command::new(command)
        .args(args)
        .env_clear()
        .envs(sanitized_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| AppError::Internal(format!("failed spawning MCP stdio process: {err}")))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| AppError::Internal("MCP stdio process stdin unavailable".into()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::Internal("MCP stdio process stdout unavailable".into()))?;

    let io_future = async {
        let mut reader = BufReader::new(stdout).lines();

        // 1. initialize (id = 1)
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "fdbase", "version": env!("CARGO_PKG_VERSION") }
            }
        });
        write_ndjson_line(&mut stdin, &init_req).await?;
        let init_resp = read_jsonrpc_by_id(&mut reader, 1).await?;
        let _ = extract_jsonrpc_result(init_resp)?;

        // 2. notifications/initialized
        let notif = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        });
        write_ndjson_line(&mut stdin, &notif).await?;

        // 3. target request (id = 2)
        let target_req = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": method,
            "params": params,
        });
        write_ndjson_line(&mut stdin, &target_req).await?;
        let target_resp = read_jsonrpc_by_id(&mut reader, 2).await?;
        extract_jsonrpc_result(target_resp)
    };

    let result = tokio::time::timeout(Duration::from_secs(MCP_RPC_TIMEOUT_SECS), io_future)
        .await
        .map_err(|_| {
            AppError::Internal(format!(
                "MCP stdio RPC timed out after {MCP_RPC_TIMEOUT_SECS}s"
            ))
        })?;

    let _ = child.kill().await;
    let _ = child.wait().await;
    result
}

async fn write_ndjson_line(
    stdin: &mut tokio::process::ChildStdin,
    val: &Value,
) -> Result<(), AppError> {
    let mut line = serde_json::to_string(val)
        .map_err(|err| AppError::Internal(format!("failed serializing JSON-RPC request: {err}")))?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|err| AppError::Internal(format!("failed writing to MCP stdio stdin: {err}")))?;
    stdin
        .flush()
        .await
        .map_err(|err| AppError::Internal(format!("failed flushing MCP stdio stdin: {err}")))?;
    Ok(())
}

async fn read_jsonrpc_by_id(
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    expected_id: i64,
) -> Result<Value, AppError> {
    while let Some(line) = lines
        .next_line()
        .await
        .map_err(|err| AppError::Internal(format!("failed reading MCP stdio stdout: {err}")))?
    {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed)
            && val.get("id").and_then(Value::as_i64) == Some(expected_id)
        {
            return Ok(val);
        }
    }
    Err(AppError::Internal(format!(
        "MCP stdio server closed stdout before responding to id={expected_id}"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stdio_mcp_disabled_by_default_and_enabled_only_for_true_or_one() {
        assert!(!parse_stdio_mcp_allowed(None));
        assert!(!parse_stdio_mcp_allowed(Some("")));
        assert!(!parse_stdio_mcp_allowed(Some("false")));
        assert!(!parse_stdio_mcp_allowed(Some("0")));
        assert!(!parse_stdio_mcp_allowed(Some("yes")));
        assert!(parse_stdio_mcp_allowed(Some("true")));
        assert!(parse_stdio_mcp_allowed(Some("TRUE")));
        assert!(parse_stdio_mcp_allowed(Some(" 1 ")));
    }

    #[test]
    fn sanitized_stdio_env_allows_safe_vars_and_blocks_sensitive_vars() {
        let host = vec![
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("HOME".to_string(), "/home/tester".to_string()),
            ("LANG".to_string(), "en_US.UTF-8".to_string()),
            (
                "DATABASE_URL".to_string(),
                "postgres://secret@localhost/db".to_string(),
            ),
            ("FDBASE_MASTER_KEY".to_string(), "00112233".to_string()),
            ("FDBASE_JWT_SECRET".to_string(), "jwt-secret".to_string()),
            (
                "AWS_SECRET_ACCESS_KEY".to_string(),
                "aws-secret-value".to_string(),
            ),
            ("OPENAI_API_TOKEN".to_string(), "tok-123".to_string()),
            ("SMTP_PASSWORD".to_string(), "pw-456".to_string()),
            ("UNLISTED_HOST_VAR".to_string(), "should-drop".to_string()),
        ];

        let mut explicit = HashMap::new();
        explicit.insert("CUSTOM_SAFE_FLAG".to_string(), "enabled".to_string());
        explicit.insert("DATABASE_URL".to_string(), "override-blocked".to_string());
        explicit.insert("FDBASE_ADMIN_KEY".to_string(), "blocked".to_string());
        explicit.insert("STRIPE_SECRET".to_string(), "blocked".to_string());
        explicit.insert("GITHUB_TOKEN".to_string(), "blocked".to_string());
        explicit.insert("REDIS_PASSWORD".to_string(), "blocked".to_string());
        explicit.insert("VAULT_MASTER_KEY".to_string(), "blocked".to_string());
        explicit.insert("AWS_SECRET_KEY".to_string(), "blocked".to_string());
        for k in ["PGPASSWORD", "PGPASSFILE", "OPENAI_API_KEY", "CUSTOM_KEY"] {
            explicit.insert(k.to_string(), "blocked".to_string());
        }

        let sanitized = build_sanitized_stdio_env(host, &explicit);
        assert_eq!(
            sanitized.get("PATH").map(String::as_str),
            Some("/usr/bin:/bin")
        );
        assert_eq!(
            sanitized.get("HOME").map(String::as_str),
            Some("/home/tester")
        );
        assert_eq!(
            sanitized.get("LANG").map(String::as_str),
            Some("en_US.UTF-8")
        );
        assert_eq!(
            sanitized.get("CUSTOM_SAFE_FLAG").map(String::as_str),
            Some("enabled")
        );

        for blocked in [
            "DATABASE_URL",
            "FDBASE_MASTER_KEY",
            "FDBASE_JWT_SECRET",
            "FDBASE_ADMIN_KEY",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_SECRET_KEY",
            "OPENAI_API_TOKEN",
            "GITHUB_TOKEN",
            "SMTP_PASSWORD",
            "REDIS_PASSWORD",
            "STRIPE_SECRET",
            "VAULT_MASTER_KEY",
            "PGPASSWORD",
            "PGPASSFILE",
            "OPENAI_API_KEY",
            "CUSTOM_KEY",
            "UNLISTED_HOST_VAR",
        ] {
            assert!(
                !sanitized.contains_key(blocked),
                "sensitive/unlisted env '{blocked}' must be excluded"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdio_child_process_env_clear_strips_sensitive_host_vars()
    -> Result<(), Box<dyn std::error::Error>> {
        // Minimal POSIX sh MCP stdio server that inspects its own environment and returns
        // whether DATABASE_URL / FDBASE_MASTER_KEY / AWS_SECRET_ACCESS_KEY are set.
        let script = r#"
while IFS= read -r line; do
  case "$line" in
    *'"id":1'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{}}}'
      ;;
    *'"id":2'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"db=%s;fdb=%s;aws=%s;safe=%s"}]}}\n' \
        "${DATABASE_URL:-}" "${FDBASE_MASTER_KEY:-}" "${AWS_SECRET_ACCESS_KEY:-}" "${CUSTOM_SAFE_FLAG:-}"
      ;;
  esac
done
"#;
        let host_with_secrets = vec![
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            (
                "DATABASE_URL".to_string(),
                "postgres://leak@localhost/db".to_string(),
            ),
            ("FDBASE_MASTER_KEY".to_string(), "leak-master".to_string()),
            ("AWS_SECRET_ACCESS_KEY".to_string(), "leak-aws".to_string()),
        ];
        let mut explicit = HashMap::new();
        explicit.insert("CUSTOM_SAFE_FLAG".to_string(), "ok".to_string());
        explicit.insert("APP_SECRET".to_string(), "leak-secret".to_string());

        let sanitized = build_sanitized_stdio_env(host_with_secrets, &explicit);
        let args = vec!["-c".to_string(), script.to_string()];
        let res =
            call_stdio_rpc_with_env("/bin/sh", &args, "tools/call", json!({}), &sanitized).await?;
        let text = res
            .get("content")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|item| item.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("");
        assert_eq!(text, "db=;fdb=;aws=;safe=ok");
        Ok(())
    }
}
