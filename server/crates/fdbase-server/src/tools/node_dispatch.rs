//! Controlled cloud-to-local compute node delegation tool (`node_run_task`, ADR-0007 Z-04).
//!
//! Security invariants:
//! - Risk level is unconditionally [`ToolRiskLevel::WriteRequiresApproval`] (never bypasses L1 HITL).
//! - Cloud `fdbased` NEVER executes any host shell command or touches the host filesystem;
//!   `node_run_task` strictly forwards validated JSON-RPC 2.0 `node.run_task` requests over the
//!   authenticated Reverse WebSocket bridge to an authorized online compute node belonging to the
//!   caller's `(org_id, space_id)` boundary.
//! - Returned stdout, summaries, and diff patches are strictly truncated to UTF-8 char-boundary
//!   safe ceilings before entering the cloud conversation stream.

use std::sync::Arc;
use std::time::Duration;

use fdbase_core::CoreServices;
use fdbase_ext::{BoxFuture, ToolHandler, ToolRegistry};
use fdbase_proto::{
    AppError, Principal, SpaceId, SpaceRole, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::compat_state::{
    CompatRuntimeState, DEFAULT_NODE_DISPATCH_TIMEOUT_SECS, MAX_NODE_DIFF_PATCH_BYTES,
    MAX_NODE_DISPATCH_TIMEOUT_SECS, MAX_NODE_OUTPUT_BYTES, NODE_TASK_METHOD,
    validate_compute_node_slug,
};

/// Canonical tool name for controlled cloud-to-local compute node task delegation.
pub const TOOL_NODE_RUN_TASK: &str = "node_run_task";
/// Default local harness executed on the compute node when `harness` is omitted.
pub const DEFAULT_NODE_HARNESS: &str = "zeroclaw";
const MAX_TASK_PROMPT_BYTES: usize = 64 * 1024;
const MAX_WORKING_DIR_BYTES: usize = 1024;
const MAX_HARNESS_LEN: usize = 32;
const MAX_DIFF_PATCH_ITEMS: usize = 64;

/// Registers the ADR-0007 Z-04 `node_run_task` delegation tool onto an existing [`ToolRegistry`].
pub fn register_node_dispatch_tools(
    registry: &ToolRegistry,
    compat: Arc<CompatRuntimeState>,
    core: Option<Arc<CoreServices>>,
) -> Result<(), AppError> {
    registry.register(Arc::new(NodeRunTaskTool::new(compat, core)))?;
    Ok(())
}

/// Server-side `node_run_task` tool forwarding tasks to an authenticated online compute node
/// over Reverse WebSocket JSON-RPC 2.0 (strictly `WriteRequiresApproval`, zero host shell/FS).
pub struct NodeRunTaskTool {
    compat: Arc<CompatRuntimeState>,
    core: Option<Arc<CoreServices>>,
}

impl NodeRunTaskTool {
    /// Creates a new `node_run_task` tool backed by `compat` and optional `CoreServices` RBAC.
    #[must_use]
    pub const fn new(compat: Arc<CompatRuntimeState>, core: Option<Arc<CoreServices>>) -> Self {
        Self { compat, core }
    }
}

impl ToolHandler for NodeRunTaskTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: TOOL_NODE_RUN_TASK.to_string(),
            module_id: "compute_nodes".to_string(),
            description: "Delegate a sandboxed coding or file task to an authorized online local compute node (apps/NSH or fdbase-node) over Reverse WS JSON-RPC. Always requires L1 HITL approval.".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["node_slug", "task_prompt"],
                "properties": {
                    "node_slug": {
                        "type": "string",
                        "description": "Slug of the authorized online compute node (e.g. 'desktop-mac-studio')"
                    },
                    "task_prompt": {
                        "type": "string",
                        "description": "Clear instructions describing the local task to execute"
                    },
                    "working_dir": {
                        "type": "string",
                        "description": "Optional relative or authorized directory inside the node's allowed_roots / FolderTrustStore"
                    },
                    "harness": {
                        "type": "string",
                        "description": "Optional local harness engine (default: 'zeroclaw'; e.g. 'zeroclaw', 'claude', 'codex', 'pi')"
                    },
                    "timeout_secs": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": MAX_NODE_DISPATCH_TIMEOUT_SECS,
                        "description": "Optional execution timeout in seconds (default 60, max 300)"
                    }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let compat = Arc::clone(&self.compat);
        let core = self.core.clone();
        Box::pin(async move {
            if let Some(core_services) = core {
                let role = core_services
                    .spaces
                    .effective_space_role(principal, space_id)
                    .await?;
                if role == SpaceRole::Viewer {
                    return Err(AppError::Forbidden(format!(
                        "space viewer role cannot dispatch tasks to compute nodes in space '{space_id}'"
                    )));
                }
            }

            let raw_slug = args
                .get("node_slug")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "node_run_task requires a non-empty 'node_slug' string".into(),
                    )
                })?;
            let node_slug = validate_compute_node_slug(raw_slug)?;

            let task_prompt = args
                .get("task_prompt")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "node_run_task requires a non-empty 'task_prompt' string".into(),
                    )
                })?;
            if task_prompt.len() > MAX_TASK_PROMPT_BYTES {
                return Err(AppError::BadRequest(format!(
                    "task_prompt exceeds maximum length of {MAX_TASK_PROMPT_BYTES} bytes"
                )));
            }

            let working_dir = match args.get("working_dir") {
                None | Some(Value::Null) => None,
                Some(Value::String(raw)) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        validate_working_dir_arg(trimmed)?;
                        Some(trimmed.to_string())
                    }
                }
                Some(_) => {
                    return Err(AppError::BadRequest(
                        "working_dir must be a string when provided".into(),
                    ));
                }
            };

            let harness = match args.get("harness") {
                None | Some(Value::Null) => DEFAULT_NODE_HARNESS.to_string(),
                Some(Value::String(raw)) => validate_harness_arg(raw)?,
                Some(_) => {
                    return Err(AppError::BadRequest(
                        "harness must be a string when provided".into(),
                    ));
                }
            };

            let timeout_secs = match args.get("timeout_secs") {
                None | Some(Value::Null) => DEFAULT_NODE_DISPATCH_TIMEOUT_SECS,
                Some(v) => {
                    let parsed = v.as_u64().ok_or_else(|| {
                        AppError::BadRequest(format!(
                            "timeout_secs must be an integer between 1 and {MAX_NODE_DISPATCH_TIMEOUT_SECS}"
                        ))
                    })?;
                    if parsed == 0 || parsed > MAX_NODE_DISPATCH_TIMEOUT_SECS {
                        return Err(AppError::BadRequest(format!(
                            "timeout_secs must be between 1 and {MAX_NODE_DISPATCH_TIMEOUT_SECS} seconds"
                        )));
                    }
                    parsed
                }
            };

            let task_id = format!("node-task-{}", Uuid::new_v4());
            let rpc_params = json!({
                "task_id": task_id,
                "task_prompt": task_prompt,
                "working_dir": working_dir,
                "harness": harness,
                "timeout_secs": timeout_secs,
                "space_id": space_id.to_string(),
            });

            let raw_result = compat
                .dispatch_node_rpc(
                    principal,
                    space_id,
                    &node_slug,
                    NODE_TASK_METHOD,
                    rpc_params,
                    Duration::from_secs(timeout_secs),
                )
                .await?;

            Ok(build_sanitized_tool_output(
                &node_slug,
                &harness,
                &raw_result,
            ))
        })
    }
}

fn validate_working_dir_arg(raw: &str) -> Result<(), AppError> {
    if raw.len() > MAX_WORKING_DIR_BYTES {
        return Err(AppError::BadRequest(format!(
            "working_dir exceeds maximum length of {MAX_WORKING_DIR_BYTES} bytes"
        )));
    }
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(AppError::BadRequest(
            "working_dir contains disallowed control characters".into(),
        ));
    }
    for seg in raw.split(['/', '\\']).filter(|s| !s.is_empty()) {
        if seg == ".." {
            return Err(AppError::BadRequest(
                "working_dir must not contain '..' path traversal segments".into(),
            ));
        }
    }
    Ok(())
}

fn validate_harness_arg(raw: &str) -> Result<String, AppError> {
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Ok(DEFAULT_NODE_HARNESS.to_string());
    }
    if normalized.len() > MAX_HARNESS_LEN
        || !normalized
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        || !normalized
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return Err(AppError::BadRequest(
            "harness must start with [a-z0-9] and contain only [a-z0-9-_] (max 32 chars)".into(),
        ));
    }
    Ok(normalized)
}

/// UTF-8 char-boundary-safe byte truncation returning `(truncated_string, was_truncated)`.
#[must_use]
pub fn truncate_utf8_safe(input: &str, max_bytes: usize) -> (String, bool) {
    if input.len() <= max_bytes {
        return (input.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (input[..end].to_string(), true)
}

fn build_sanitized_tool_output(
    node_slug: &str,
    default_harness: &str,
    raw: &Value,
) -> ToolExecutionOutput {
    let exit_code = raw
        .get("exit_code")
        .and_then(Value::as_i64)
        .and_then(|v| i32::try_from(v).ok())
        .unwrap_or(0);
    let status = raw
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if exit_code == 0 {
            "completed"
        } else {
            "failed"
        })
        .to_string();
    let harness = raw
        .get("harness")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_harness)
        .to_string();
    let working_dir = raw
        .get("working_dir")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let duration_ms = raw.get("duration_ms").and_then(Value::as_u64).unwrap_or(0);
    let task_id = raw
        .get("task_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let raw_stdout = raw
        .get("stdout")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let (stdout, stdout_truncated) = truncate_utf8_safe(raw_stdout, MAX_NODE_OUTPUT_BYTES);

    let raw_summary = raw
        .get("summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if stdout.is_empty() {
            "Node task finished"
        } else {
            stdout.as_str()
        });
    let (summary_text, summary_truncated) = truncate_utf8_safe(raw_summary, 4096);
    let upstream_truncated = raw
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let truncated = upstream_truncated || stdout_truncated || summary_truncated;

    let mut diff_patches = Vec::new();
    let mut diff_bytes_used = 0usize;
    let mut diff_truncated = false;
    if let Some(arr) = raw.get("diff_patches").and_then(Value::as_array) {
        for item in arr.iter().take(MAX_DIFF_PATCH_ITEMS) {
            let path = item
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let raw_diff = item.get("diff").and_then(Value::as_str).unwrap_or_default();
            let remaining = MAX_NODE_DIFF_PATCH_BYTES.saturating_sub(diff_bytes_used);
            if remaining == 0 {
                diff_truncated = true;
                break;
            }
            let (diff, was_cut) = truncate_utf8_safe(raw_diff, remaining);
            diff_bytes_used = diff_bytes_used.saturating_add(diff.len());
            if was_cut {
                diff_truncated = true;
            }
            diff_patches.push(json!({
                "path": path,
                "diff": diff,
                "language": item.get("language").and_then(Value::as_str),
                "worktree_id": item.get("worktree_id").and_then(Value::as_str),
            }));
        }
        if arr.len() > MAX_DIFF_PATCH_ITEMS {
            diff_truncated = true;
        }
    }

    let ok = exit_code == 0 && !matches!(status.as_str(), "failed" | "error" | "timeout");
    let summary = format!(
        "Node '{node_slug}' ({harness}) {status} (exit_code={exit_code}, diffs={}): {summary_text}",
        diff_patches.len()
    );

    ToolExecutionOutput {
        tool_name: TOOL_NODE_RUN_TASK.to_string(),
        ok,
        summary,
        result_json: json!({
            "task_id": task_id,
            "node_slug": node_slug,
            "harness": harness,
            "working_dir": working_dir,
            "status": status,
            "exit_code": exit_code,
            "summary": summary_text,
            "stdout": stdout,
            "truncated": truncated,
            "diff_patches": diff_patches,
            "diff_truncated": diff_truncated,
            "duration_ms": duration_ms,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_utf8_safe_never_splits_multibyte_chars() {
        let s = "hello世界!";
        assert_eq!(truncate_utf8_safe(s, 100), (s.to_string(), false));
        assert_eq!(truncate_utf8_safe(s, 5), ("hello".to_string(), true));
        assert_eq!(truncate_utf8_safe(s, 6), ("hello".to_string(), true));
        assert_eq!(truncate_utf8_safe(s, 8), ("hello世".to_string(), true));
    }

    #[test]
    fn validation_blocks_traversal_and_invalid_harness() {
        assert!(validate_working_dir_arg("src/app").is_ok());
        assert!(validate_working_dir_arg("../etc/passwd").is_err());
        assert!(validate_working_dir_arg("foo\0bar").is_err());
        assert_eq!(
            validate_harness_arg("ZeroClaw").ok().as_deref(),
            Some("zeroclaw")
        );
        assert_eq!(validate_harness_arg("").ok().as_deref(), Some("zeroclaw"));
        assert!(validate_harness_arg("bash;rm -rf").is_err());
    }
}
