//! Controlled cloud-to-local compute node delegation tools (`node_run_task`, `node_job_status`,
//! `node_job_cancel`, ADR-0007 Z-04 + C14).
//!
//! Security invariants:
//! - `node_run_task` and `node_job_cancel` are [`ToolRiskLevel::WriteRequiresApproval`].
//! - Cloud `fdbased` NEVER executes host shell commands or touches host FS; it strictly forwards
//!   validated JSON-RPC 2.0 requests over Reverse WS within `(org_id, space_id)`.
//! - Enforces 10-minute `task_id` idempotency, >60s background job promotion, 3s cascade kill on
//!   node revocation, and `<warm_patch kind="compute_nodes">` Prompt-Cache-safe announcements.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use fdbase_core::CoreServices;
use fdbase_ext::{BoxFuture, ToolHandler, ToolRegistry};
use fdbase_platform::memory::opening::{WarmPatchItem, WarmPatchKind, render_warm_patch_for_kind};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{
    AppError, OrgId, Principal, SpaceId, SpaceRole, ToolDescriptor, ToolExecutionOutput,
    ToolRiskLevel,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::compat_state::{
    CompatRuntimeState, DEFAULT_NODE_DISPATCH_TIMEOUT_SECS, MAX_NODE_DIFF_PATCH_BYTES,
    MAX_NODE_DISPATCH_TIMEOUT_SECS, MAX_NODE_OUTPUT_BYTES, NODE_TASK_METHOD,
    validate_compute_node_slug,
};

pub const TOOL_NODE_RUN_TASK: &str = "node_run_task";
pub const TOOL_NODE_JOB_STATUS: &str = "node_job_status";
pub const TOOL_NODE_JOB_CANCEL: &str = "node_job_cancel";
pub const NODE_JOB_STATUS_METHOD: &str = "node.job_status";
pub const NODE_JOB_CANCEL_METHOD: &str = "node.job_cancel";
pub const DEFAULT_NODE_HARNESS: &str = "zeroclaw";
pub const NODE_TASK_IDEMPOTENCY_TTL: Duration = Duration::from_secs(600);
pub const NODE_SYNC_PROMOTE_SECS: u64 = 60;
pub const NODE_REVOKE_CASCADE_TIMEOUT: Duration = Duration::from_secs(3);

const MAX_TASK_PROMPT_BYTES: usize = 64 * 1024;
const MAX_WORKING_DIR_BYTES: usize = 1024;
const MAX_HARNESS_LEN: usize = 32;
const MAX_TASK_ID_LEN: usize = 128;
const MAX_DIFF_PATCH_ITEMS: usize = 64;
const MAX_IDEMPOTENT_CACHE_ITEMS: usize = 512;
const MAX_TRACKED_SERVER_JOBS: usize = 256;
const JOB_STATUS_RPC_TIMEOUT_SECS: u64 = 15;

/// Registers `node_run_task`, `node_job_status`, and `node_job_cancel` sharing one tracker.
pub fn register_node_dispatch_tools(
    registry: &ToolRegistry,
    compat: Arc<CompatRuntimeState>,
    core: Option<Arc<CoreServices>>,
) -> Result<(), AppError> {
    let tracker = Arc::new(NodeDispatchTracker::default());
    registry.register(Arc::new(NodeRunTaskTool::with_tracker(
        Arc::clone(&compat),
        core.clone(),
        Arc::clone(&tracker),
    )))?;
    registry.register(Arc::new(NodeJobControlTool::status(
        Arc::clone(&compat),
        core.clone(),
        Arc::clone(&tracker),
    )))?;
    registry.register(Arc::new(NodeJobControlTool::cancel(compat, core, tracker)))?;
    Ok(())
}

/// Out-of-band compute node status change announced via `<warm_patch kind="compute_nodes">`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComputeNodeWarmPatchEvent {
    pub node_slug: String,
    pub status: String,
    pub capabilities_summary: String,
}

/// Renders `<warm_patch kind="compute_nodes">` without mutating `<system>` or frozen tool schemas.
#[must_use]
pub fn render_compute_nodes_warm_patch(events: &[ComputeNodeWarmPatchEvent]) -> Option<String> {
    if events.is_empty() {
        return None;
    }
    let items: Vec<WarmPatchItem> = events
        .iter()
        .map(|ev| {
            let cap = ev.capabilities_summary.trim();
            let st = ev.status.trim();
            let summary = if cap.is_empty() {
                st.to_string()
            } else {
                format!("{st} ({cap})")
            };
            WarmPatchItem {
                id: ev.node_slug.clone(),
                topic_path: Some("compute_nodes".to_string()),
                summary,
            }
        })
        .collect();
    render_warm_patch_for_kind(WarmPatchKind::ComputeNodes, &items)
}

#[derive(Debug, Clone)]
struct CachedDispatchOutput {
    stored_at: Instant,
    output: ToolExecutionOutput,
}

#[derive(Debug, Clone)]
pub struct TrackedServerNodeJob {
    pub job_id: String,
    pub node_slug: String,
    pub harness: String,
    pub status: String,
    pub updated_at: Instant,
}

#[derive(Default)]
struct NodeDispatchTrackerInner {
    idempotent: HashMap<(OrgId, SpaceId, String), CachedDispatchOutput>,
    jobs: HashMap<(OrgId, SpaceId, String), TrackedServerNodeJob>,
}

/// 10-minute `task_id` idempotency cache + background job tracker using [`LockExt::locked()`].
pub struct NodeDispatchTracker {
    idempotency_ttl: Duration,
    inner: Mutex<NodeDispatchTrackerInner>,
}

impl Default for NodeDispatchTracker {
    fn default() -> Self {
        Self::new(NODE_TASK_IDEMPOTENCY_TTL)
    }
}

impl NodeDispatchTracker {
    #[must_use]
    pub fn new(idempotency_ttl: Duration) -> Self {
        Self {
            idempotency_ttl,
            inner: Mutex::new(NodeDispatchTrackerInner::default()),
        }
    }

    #[must_use]
    pub fn lookup_idempotent(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        task_id: &str,
        now: Instant,
    ) -> Option<ToolExecutionOutput> {
        let mut g = self.inner.locked();
        g.idempotent
            .retain(|_, v| now.saturating_duration_since(v.stored_at) < self.idempotency_ttl);
        g.idempotent
            .get(&(org_id, space_id, task_id.to_string()))
            .map(|e| e.output.clone())
    }

    pub fn store_idempotent(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        task_id: &str,
        output: ToolExecutionOutput,
        now: Instant,
    ) {
        let mut g = self.inner.locked();
        g.idempotent
            .retain(|_, v| now.saturating_duration_since(v.stored_at) < self.idempotency_ttl);
        if g.idempotent.len() >= MAX_IDEMPOTENT_CACHE_ITEMS
            && let Some(oldest) = g
                .idempotent
                .iter()
                .min_by_key(|(_, v)| v.stored_at)
                .map(|(k, _)| k.clone())
        {
            g.idempotent.remove(&oldest);
        }
        g.idempotent.insert(
            (org_id, space_id, task_id.to_string()),
            CachedDispatchOutput {
                stored_at: now,
                output,
            },
        );
    }

    pub fn upsert_background_job(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        job_id: &str,
        node_slug: &str,
        harness: &str,
        status: &str,
    ) {
        let now = Instant::now();
        let mut g = self.inner.locked();
        if g.jobs.len() >= MAX_TRACKED_SERVER_JOBS
            && let Some(evict) = g
                .jobs
                .iter()
                .filter(|(_, j)| !matches!(j.status.as_str(), "running" | "backgrounded"))
                .min_by_key(|(_, j)| j.updated_at)
                .map(|(k, _)| k.clone())
        {
            g.jobs.remove(&evict);
        }
        g.jobs.insert(
            (org_id, space_id, job_id.to_string()),
            TrackedServerNodeJob {
                job_id: job_id.to_string(),
                node_slug: node_slug.to_string(),
                harness: harness.to_string(),
                status: status.to_string(),
                updated_at: now,
            },
        );
    }

    #[must_use]
    pub fn get_job(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        job_id: &str,
    ) -> Option<TrackedServerNodeJob> {
        self.inner
            .locked()
            .jobs
            .get(&(org_id, space_id, job_id.to_string()))
            .cloned()
    }

    #[must_use]
    pub fn active_jobs_for_node(&self, org_id: OrgId, node_slug: &str) -> Vec<(SpaceId, String)> {
        self.inner
            .locked()
            .jobs
            .iter()
            .filter(|((o, _, _), j)| {
                *o == org_id
                    && j.node_slug == node_slug
                    && matches!(j.status.as_str(), "running" | "backgrounded")
            })
            .map(|((_, sid, jid), _)| (*sid, jid.clone()))
            .collect()
    }

    pub fn mark_node_jobs_revoked(&self, org_id: OrgId, node_slug: &str) -> usize {
        let now = Instant::now();
        let mut g = self.inner.locked();
        let mut count = 0usize;
        for ((o, _, _), j) in g.jobs.iter_mut() {
            if *o == org_id
                && j.node_slug == node_slug
                && matches!(j.status.as_str(), "running" | "backgrounded")
            {
                j.status = "cancelled".to_string();
                j.updated_at = now;
                count += 1;
            }
        }
        count
    }

    /// 3-second cascade kill of all active background jobs for a revoked compute node.
    pub async fn cascade_cancel_node_jobs_on_revoke(
        &self,
        compat: &CompatRuntimeState,
        principal: &Principal,
        node_slug: &str,
        reason: &str,
    ) -> usize {
        let targets = self.active_jobs_for_node(principal.org_id, node_slug);
        if targets.is_empty() {
            return 0;
        }
        let _ = tokio::time::timeout(NODE_REVOKE_CASCADE_TIMEOUT, async {
            for (space_id, job_id) in &targets {
                let _ = compat
                    .dispatch_node_rpc(
                        principal,
                        *space_id,
                        node_slug,
                        NODE_JOB_CANCEL_METHOD,
                        json!({ "job_id": job_id, "reason": reason }),
                        NODE_REVOKE_CASCADE_TIMEOUT,
                    )
                    .await;
            }
        })
        .await;
        self.mark_node_jobs_revoked(principal.org_id, node_slug)
    }
}

pub struct NodeRunTaskTool {
    compat: Arc<CompatRuntimeState>,
    core: Option<Arc<CoreServices>>,
    tracker: Arc<NodeDispatchTracker>,
}

impl NodeRunTaskTool {
    #[must_use]
    pub fn new(compat: Arc<CompatRuntimeState>, core: Option<Arc<CoreServices>>) -> Self {
        Self::with_tracker(compat, core, Arc::new(NodeDispatchTracker::default()))
    }

    #[must_use]
    pub const fn with_tracker(
        compat: Arc<CompatRuntimeState>,
        core: Option<Arc<CoreServices>>,
        tracker: Arc<NodeDispatchTracker>,
    ) -> Self {
        Self {
            compat,
            core,
            tracker,
        }
    }
}

impl ToolHandler for NodeRunTaskTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: TOOL_NODE_RUN_TASK.to_string(),
            module_id: "compute_nodes".to_string(),
            description: "Delegate a sandboxed task to an authorized online local compute node over Reverse WS JSON-RPC. Always requires L1 HITL; tasks >60s promote to background jobs.".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["node_slug", "task_prompt"],
                "properties": {
                    "task_id": { "type": "string" },
                    "node_slug": { "type": "string" },
                    "task_prompt": { "type": "string" },
                    "working_dir": { "type": "string" },
                    "harness": { "type": "string" },
                    "timeout_secs": { "type": "integer", "minimum": 1, "maximum": MAX_NODE_DISPATCH_TIMEOUT_SECS }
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
        let (compat, core, tracker) = (
            Arc::clone(&self.compat),
            self.core.clone(),
            Arc::clone(&self.tracker),
        );
        Box::pin(async move {
            enforce_non_viewer_role(core.as_deref(), principal, space_id).await?;
            let parsed = parse_run_task_args(&args)?;

            if let Some(mut cached) = tracker.lookup_idempotent(
                principal.org_id,
                space_id,
                &parsed.task_id,
                Instant::now(),
            ) {
                if let Some(obj) = cached.result_json.as_object_mut() {
                    obj.insert("idempotent_replay".to_string(), json!(true));
                }
                return Ok(cached);
            }

            let promote_on_timeout = parsed.timeout_secs > NODE_SYNC_PROMOTE_SECS;
            let rpc_timeout = Duration::from_secs(if promote_on_timeout {
                NODE_SYNC_PROMOTE_SECS
            } else {
                parsed.timeout_secs
            });
            let params = json!({
                "task_id": parsed.task_id,
                "task_prompt": parsed.task_prompt,
                "working_dir": parsed.working_dir,
                "harness": parsed.harness,
                "timeout_secs": parsed.timeout_secs,
                "space_id": space_id.to_string(),
            });

            match compat
                .dispatch_node_rpc(
                    principal,
                    space_id,
                    &parsed.node_slug,
                    NODE_TASK_METHOD,
                    params,
                    rpc_timeout,
                )
                .await
            {
                Ok(raw) => {
                    let out = build_sanitized_tool_output(
                        TOOL_NODE_RUN_TASK,
                        &parsed.node_slug,
                        &parsed.harness,
                        &raw,
                    );
                    let status = opt_str(&out.result_json, "status").unwrap_or_default();
                    if matches!(status, "backgrounded" | "running") {
                        let jid = opt_str(&out.result_json, "job_id").unwrap_or(&parsed.task_id);
                        tracker.upsert_background_job(
                            principal.org_id,
                            space_id,
                            jid,
                            &parsed.node_slug,
                            &parsed.harness,
                            status,
                        );
                    } else if out.ok {
                        tracker.store_idempotent(
                            principal.org_id,
                            space_id,
                            &parsed.task_id,
                            out.clone(),
                            Instant::now(),
                        );
                    }
                    Ok(out)
                }
                Err(AppError::Internal(msg)) if promote_on_timeout && msg.contains("timed out") => {
                    tracker.upsert_background_job(
                        principal.org_id,
                        space_id,
                        &parsed.task_id,
                        &parsed.node_slug,
                        &parsed.harness,
                        "backgrounded",
                    );
                    Ok(build_background_promoted_output(
                        &parsed.node_slug,
                        &parsed.harness,
                        &parsed.task_id,
                    ))
                }
                Err(err) => Err(err),
            }
        })
    }
}

/// Unified handler for `node_job_status` (read-only) and `node_job_cancel` (write/3s kill).
pub struct NodeJobControlTool {
    compat: Arc<CompatRuntimeState>,
    core: Option<Arc<CoreServices>>,
    tracker: Arc<NodeDispatchTracker>,
    is_cancel: bool,
}

impl NodeJobControlTool {
    #[must_use]
    pub const fn status(
        compat: Arc<CompatRuntimeState>,
        core: Option<Arc<CoreServices>>,
        tracker: Arc<NodeDispatchTracker>,
    ) -> Self {
        Self {
            compat,
            core,
            tracker,
            is_cancel: false,
        }
    }

    #[must_use]
    pub const fn cancel(
        compat: Arc<CompatRuntimeState>,
        core: Option<Arc<CoreServices>>,
        tracker: Arc<NodeDispatchTracker>,
    ) -> Self {
        Self {
            compat,
            core,
            tracker,
            is_cancel: true,
        }
    }
}

impl ToolHandler for NodeJobControlTool {
    fn descriptor(&self) -> ToolDescriptor {
        let (name, description, risk_level, props) = if self.is_cancel {
            (
                TOOL_NODE_JOB_CANCEL,
                "Cancel a running background compute-node job (3s kill budget).",
                ToolRiskLevel::WriteRequiresApproval,
                json!({ "job_id": { "type": "string" }, "node_slug": { "type": "string" }, "reason": { "type": "string" } }),
            )
        } else {
            (
                TOOL_NODE_JOB_STATUS,
                "Poll status, stdout, and diff patches of a background compute-node job.",
                ToolRiskLevel::ReadOnly,
                json!({ "job_id": { "type": "string" }, "node_slug": { "type": "string" } }),
            )
        };
        ToolDescriptor {
            name: name.to_string(),
            module_id: "compute_nodes".to_string(),
            description: description.to_string(),
            risk_level,
            parameters_schema: json!({ "type": "object", "required": ["job_id"], "properties": props }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let (compat, core, tracker, is_cancel) = (
            Arc::clone(&self.compat),
            self.core.clone(),
            Arc::clone(&self.tracker),
            self.is_cancel,
        );
        Box::pin(async move {
            run_job_control_rpc(compat, core, tracker, principal, space_id, args, is_cancel).await
        })
    }
}

async fn run_job_control_rpc(
    compat: Arc<CompatRuntimeState>,
    core: Option<Arc<CoreServices>>,
    tracker: Arc<NodeDispatchTracker>,
    principal: &Principal,
    space_id: SpaceId,
    args: Value,
    is_cancel: bool,
) -> Result<ToolExecutionOutput, AppError> {
    if is_cancel {
        enforce_non_viewer_role(core.as_deref(), principal, space_id).await?;
    } else if let Some(core_services) = core.as_deref() {
        let _ = core_services
            .spaces
            .effective_space_role(principal, space_id)
            .await?;
    }
    let tool_name = if is_cancel {
        TOOL_NODE_JOB_CANCEL
    } else {
        TOOL_NODE_JOB_STATUS
    };
    let job_id = opt_str(&args, "job_id")
        .ok_or_else(|| AppError::BadRequest(format!("{tool_name} requires non-empty 'job_id'")))?;
    if job_id.len() > MAX_TASK_ID_LEN || job_id.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(AppError::BadRequest(format!(
            "job_id must be <= {MAX_TASK_ID_LEN} printable bytes"
        )));
    }
    let tracked = tracker.get_job(principal.org_id, space_id, job_id);
    let node_slug = match opt_str(&args, "node_slug") {
        Some(slug) => validate_compute_node_slug(slug)?,
        None => match tracked.as_ref() {
            Some(job) => validate_compute_node_slug(&job.node_slug)?,
            None => {
                return Err(AppError::BadRequest(
                    "node_slug is required when job_id is not tracked".into(),
                ));
            }
        },
    };
    let harness = tracked
        .as_ref()
        .map(|j| j.harness.as_str())
        .unwrap_or(DEFAULT_NODE_HARNESS);
    let (method, params, timeout) = if is_cancel {
        (
            NODE_JOB_CANCEL_METHOD,
            json!({ "job_id": job_id, "reason": opt_str(&args, "reason") }),
            NODE_REVOKE_CASCADE_TIMEOUT,
        )
    } else {
        (
            NODE_JOB_STATUS_METHOD,
            json!({ "job_id": job_id }),
            Duration::from_secs(JOB_STATUS_RPC_TIMEOUT_SECS),
        )
    };
    let raw = compat
        .dispatch_node_rpc(principal, space_id, &node_slug, method, params, timeout)
        .await?;
    let out = build_sanitized_tool_output(tool_name, &node_slug, harness, &raw);
    let status = if is_cancel {
        "cancelled"
    } else {
        opt_str(&out.result_json, "status").unwrap_or("running")
    };
    tracker.upsert_background_job(
        principal.org_id,
        space_id,
        job_id,
        &node_slug,
        harness,
        status,
    );
    if !is_cancel && status == "completed" {
        tracker.store_idempotent(
            principal.org_id,
            space_id,
            job_id,
            out.clone(),
            Instant::now(),
        );
    }
    Ok(out)
}

fn opt_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

struct ParsedRunTaskArgs {
    task_id: String,
    node_slug: String,
    task_prompt: String,
    working_dir: Option<String>,
    harness: String,
    timeout_secs: u64,
}

fn parse_run_task_args(args: &Value) -> Result<ParsedRunTaskArgs, AppError> {
    let raw_slug = args
        .get("node_slug")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::BadRequest("node_run_task requires 'node_slug'".into()))?;
    let node_slug = validate_compute_node_slug(raw_slug)?;
    let task_prompt = opt_str(args, "task_prompt").ok_or_else(|| {
        AppError::BadRequest("node_run_task requires non-empty 'task_prompt'".into())
    })?;
    if task_prompt.len() > MAX_TASK_PROMPT_BYTES {
        return Err(AppError::BadRequest(format!(
            "task_prompt exceeds {MAX_TASK_PROMPT_BYTES} bytes"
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
        Some(_) => return Err(AppError::BadRequest("working_dir must be a string".into())),
    };
    let harness = match args.get("harness") {
        None | Some(Value::Null) => DEFAULT_NODE_HARNESS.to_string(),
        Some(Value::String(raw)) => validate_harness_arg(raw)?,
        Some(_) => return Err(AppError::BadRequest("harness must be a string".into())),
    };
    let timeout_secs = match args.get("timeout_secs") {
        None | Some(Value::Null) => DEFAULT_NODE_DISPATCH_TIMEOUT_SECS,
        Some(v) => {
            let n = v.as_u64().ok_or_else(|| {
                AppError::BadRequest(format!(
                    "timeout_secs must be 1..={MAX_NODE_DISPATCH_TIMEOUT_SECS}"
                ))
            })?;
            if n == 0 || n > MAX_NODE_DISPATCH_TIMEOUT_SECS {
                return Err(AppError::BadRequest(format!(
                    "timeout_secs must be 1..={MAX_NODE_DISPATCH_TIMEOUT_SECS}"
                )));
            }
            n
        }
    };
    let task_id = match args.get("task_id") {
        None | Some(Value::Null) => format!("node-task-{}", Uuid::new_v4()),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                format!("node-task-{}", Uuid::new_v4())
            } else if trimmed.len() > MAX_TASK_ID_LEN
                || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
            {
                return Err(AppError::BadRequest(format!(
                    "task_id must be <= {MAX_TASK_ID_LEN} printable bytes"
                )));
            } else {
                trimmed.to_string()
            }
        }
        Some(_) => return Err(AppError::BadRequest("task_id must be a string".into())),
    };
    Ok(ParsedRunTaskArgs {
        task_id,
        node_slug,
        task_prompt: task_prompt.to_string(),
        working_dir,
        harness,
        timeout_secs,
    })
}

async fn enforce_non_viewer_role(
    core: Option<&CoreServices>,
    principal: &Principal,
    space_id: SpaceId,
) -> Result<(), AppError> {
    if let Some(cs) = core
        && cs.spaces.effective_space_role(principal, space_id).await? == SpaceRole::Viewer
    {
        return Err(AppError::Forbidden(format!(
            "space viewer cannot dispatch tasks in space '{space_id}'"
        )));
    }
    Ok(())
}

fn validate_working_dir_arg(raw: &str) -> Result<(), AppError> {
    if raw.len() > MAX_WORKING_DIR_BYTES {
        return Err(AppError::BadRequest(format!(
            "working_dir exceeds {MAX_WORKING_DIR_BYTES} bytes"
        )));
    }
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(AppError::BadRequest(
            "working_dir contains control characters".into(),
        ));
    }
    if raw.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(AppError::BadRequest(
            "working_dir must not contain '..' path traversal".into(),
        ));
    }
    Ok(())
}

fn validate_harness_arg(raw: &str) -> Result<String, AppError> {
    let norm = raw.trim().to_ascii_lowercase();
    if norm.is_empty() {
        return Ok(DEFAULT_NODE_HARNESS.to_string());
    }
    let ok_chars = norm
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    let ok_first = norm
        .bytes()
        .next()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if norm.len() > MAX_HARNESS_LEN || !ok_chars || !ok_first {
        return Err(AppError::BadRequest(
            "harness must match ^[a-z0-9][a-z0-9-_]{0,31}$".into(),
        ));
    }
    Ok(norm)
}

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

fn build_background_promoted_output(
    node_slug: &str,
    harness: &str,
    job_id: &str,
) -> ToolExecutionOutput {
    let summary_text = format!(
        "Task exceeded {NODE_SYNC_PROMOTE_SECS}s sync window and promoted to background job '{job_id}'. Poll via node_job_status or stop via node_job_cancel."
    );
    ToolExecutionOutput {
        tool_name: TOOL_NODE_RUN_TASK.to_string(),
        ok: true,
        summary: format!("Node '{node_slug}' ({harness}) backgrounded: {summary_text}"),
        result_json: json!({
            "task_id": job_id, "job_id": job_id, "node_slug": node_slug, "harness": harness,
            "status": "backgrounded", "backgrounded": true, "summary": summary_text,
            "stdout": "", "truncated": false, "diff_patches": [], "diff_truncated": false,
        }),
    }
}

fn build_sanitized_tool_output(
    tool_name: &str,
    node_slug: &str,
    default_harness: &str,
    raw: &Value,
) -> ToolExecutionOutput {
    let exit_code = raw
        .get("exit_code")
        .and_then(Value::as_i64)
        .and_then(|v| i32::try_from(v).ok())
        .unwrap_or(0);
    let status = opt_str(raw, "status")
        .unwrap_or(if exit_code == 0 {
            "completed"
        } else {
            "failed"
        })
        .to_string();
    let harness = opt_str(raw, "harness")
        .unwrap_or(default_harness)
        .to_string();
    let working_dir = raw
        .get("working_dir")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let duration_ms = raw.get("duration_ms").and_then(Value::as_u64).unwrap_or(0);
    let task_id = raw
        .get("task_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let job_id = opt_str(raw, "job_id").unwrap_or(task_id);
    let backgrounded = raw
        .get("backgrounded")
        .and_then(Value::as_bool)
        .unwrap_or(status == "backgrounded");

    let (stdout, stdout_cut) = truncate_utf8_safe(
        raw.get("stdout")
            .and_then(Value::as_str)
            .unwrap_or_default(),
        MAX_NODE_OUTPUT_BYTES,
    );
    let raw_summary = opt_str(raw, "summary").unwrap_or(if stdout.is_empty() {
        "Node task finished"
    } else {
        &stdout
    });
    let (summary_text, summary_cut) = truncate_utf8_safe(raw_summary, 4096);
    let truncated = raw
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || stdout_cut
        || summary_cut;

    let mut diff_patches = Vec::new();
    let mut diff_bytes = 0usize;
    let mut diff_truncated = false;
    if let Some(arr) = raw.get("diff_patches").and_then(Value::as_array) {
        for item in arr.iter().take(MAX_DIFF_PATCH_ITEMS) {
            let rem = MAX_NODE_DIFF_PATCH_BYTES.saturating_sub(diff_bytes);
            if rem == 0 {
                diff_truncated = true;
                break;
            }
            let (diff, cut) = truncate_utf8_safe(
                item.get("diff").and_then(Value::as_str).unwrap_or_default(),
                rem,
            );
            diff_bytes = diff_bytes.saturating_add(diff.len());
            diff_truncated |= cut;
            diff_patches.push(json!({
                "path": item.get("path").and_then(Value::as_str).unwrap_or_default(),
                "diff": diff,
                "language": item.get("language").and_then(Value::as_str),
                "worktree_id": item.get("worktree_id").and_then(Value::as_str),
            }));
        }
        diff_truncated |= arr.len() > MAX_DIFF_PATCH_ITEMS;
    }

    let ok = exit_code == 0 && !matches!(status.as_str(), "failed" | "error" | "timeout");
    let summary = format!(
        "Node '{node_slug}' ({harness}) {status} (exit_code={exit_code}, diffs={}): {summary_text}",
        diff_patches.len()
    );
    ToolExecutionOutput {
        tool_name: tool_name.to_string(),
        ok,
        summary,
        result_json: json!({
            "task_id": task_id, "job_id": job_id, "node_slug": node_slug, "harness": harness,
            "working_dir": working_dir, "status": status, "backgrounded": backgrounded,
            "exit_code": exit_code, "summary": summary_text, "stdout": stdout,
            "truncated": truncated, "diff_patches": diff_patches,
            "diff_truncated": diff_truncated, "duration_ms": duration_ms,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compat_state::NodeRpcResponse;
    use fdbase_proto::{Role, SessionId, UserId};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::mpsc;

    fn test_principal() -> Principal {
        Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role: Role::Owner,
            email: "owner@example.com".to_string(),
            display_name: "Owner".to_string(),
            session_id: SessionId::new(),
        }
    }

    #[test]
    fn truncate_utf8_safe_and_arg_validation() {
        let s = "hello世界!";
        assert_eq!(truncate_utf8_safe(s, 100), (s.to_string(), false));
        assert_eq!(truncate_utf8_safe(s, 5), ("hello".to_string(), true));
        assert_eq!(truncate_utf8_safe(s, 8), ("hello世".to_string(), true));
        assert!(validate_working_dir_arg("src/app").is_ok());
        assert!(validate_working_dir_arg("../etc/passwd").is_err());
        assert!(validate_working_dir_arg("foo\0bar").is_err());
        assert_eq!(
            validate_harness_arg("ZeroClaw").ok().as_deref(),
            Some("zeroclaw")
        );
        assert!(validate_harness_arg("bash;rm -rf").is_err());
    }

    #[test]
    fn compute_nodes_warm_patch_renders_canonical_tag() {
        assert_eq!(render_compute_nodes_warm_patch(&[]), None);
        let Some(text) = render_compute_nodes_warm_patch(&[ComputeNodeWarmPatchEvent {
            node_slug: "desktop-mac-studio".to_string(),
            status: "online".to_string(),
            capabilities_summary: "zeroclaw, files".to_string(),
        }]) else {
            panic!("expected warm_patch output");
        };
        assert!(text.starts_with("<warm_patch kind=\"compute_nodes\">"));
        assert!(text.contains("desktop-mac-studio"));
        assert!(text.ends_with("</warm_patch>"));
    }

    #[test]
    fn tracker_enforces_10m_idempotency_and_tracks_jobs() {
        let tracker = NodeDispatchTracker::new(Duration::from_secs(600));
        let (org_id, space_id, t0) = (OrgId::new(), SpaceId::new(), Instant::now());
        let out = ToolExecutionOutput {
            tool_name: TOOL_NODE_RUN_TASK.to_string(),
            ok: true,
            summary: "ok".to_string(),
            result_json: json!({ "task_id": "idem-1", "status": "completed" }),
        };
        tracker.store_idempotent(org_id, space_id, "idem-1", out, t0);
        assert!(
            tracker
                .lookup_idempotent(org_id, space_id, "idem-1", t0 + Duration::from_secs(599))
                .is_some()
        );
        assert!(
            tracker
                .lookup_idempotent(org_id, space_id, "idem-1", t0 + Duration::from_secs(601))
                .is_none()
        );
        tracker.upsert_background_job(
            org_id,
            space_id,
            "job-99",
            "mac-studio",
            "zeroclaw",
            "backgrounded",
        );
        assert_eq!(tracker.active_jobs_for_node(org_id, "mac-studio").len(), 1);
        assert_eq!(tracker.mark_node_jobs_revoked(org_id, "mac-studio"), 1);
        assert!(
            tracker
                .active_jobs_for_node(org_id, "mac-studio")
                .is_empty()
        );
    }

    #[tokio::test]
    async fn node_dispatch_idempotency_background_poll_and_3s_revoke_cascade() {
        let compat = Arc::new(CompatRuntimeState::new());
        let tracker = Arc::new(NodeDispatchTracker::default());
        let principal = test_principal();
        let space_id = SpaceId::new();
        let slug = "desktop-mac-c14";
        let (tx, mut rx) = mpsc::channel::<String>(16);
        compat
            .register_ws_session(
                principal.org_id,
                slug,
                principal.user_id,
                vec![space_id],
                tx,
            )
            .await;

        let compat_bg = Arc::clone(&compat);
        let org_id = principal.org_id;
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_bg = Arc::clone(&calls);
        let responder = tokio::spawn(async move {
            while let Some(raw) = rx.recv().await {
                let Ok(frame) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                let req_id = frame.get("id").and_then(Value::as_str).unwrap_or_default();
                let method = frame
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let params = frame.get("params").cloned().unwrap_or(Value::Null);
                calls_bg.fetch_add(1, Ordering::SeqCst);
                let result = match method {
                    NODE_TASK_METHOD => {
                        let tid = opt_str(&params, "task_id").unwrap_or_default();
                        if opt_str(&params, "task_prompt").is_some_and(|p| p.contains("promote")) {
                            json!({ "task_id": tid, "job_id": tid, "status": "backgrounded", "backgrounded": true, "harness": "zeroclaw", "summary": "Promoted" })
                        } else {
                            json!({ "task_id": tid, "status": "completed", "exit_code": 0, "harness": "zeroclaw", "summary": "Sync ok", "stdout": "done" })
                        }
                    }
                    NODE_JOB_STATUS_METHOD => {
                        let jid = opt_str(&params, "job_id").unwrap_or_default();
                        json!({ "task_id": jid, "job_id": jid, "status": "completed", "backgrounded": true, "exit_code": 0, "harness": "zeroclaw", "summary": "Bg done", "stdout": "log", "diff_patches": [{ "path": "src/lib.rs", "diff": "+ok" }] })
                    }
                    NODE_JOB_CANCEL_METHOD => {
                        let jid = opt_str(&params, "job_id").unwrap_or_default();
                        json!({ "task_id": jid, "job_id": jid, "status": "cancelled", "exit_code": 0, "summary": "Cancelled" })
                    }
                    _ => Value::Null,
                };
                compat_bg
                    .resolve_ws_response(
                        org_id,
                        slug,
                        req_id,
                        NodeRpcResponse {
                            result: Some(result),
                            error: None,
                        },
                    )
                    .await;
            }
        });

        let run_tool =
            NodeRunTaskTool::with_tracker(Arc::clone(&compat), None, Arc::clone(&tracker));
        let status_tool =
            NodeJobControlTool::status(Arc::clone(&compat), None, Arc::clone(&tracker));

        let sync_args =
            json!({ "task_id": "idem-sync-1", "node_slug": slug, "task_prompt": "lint" });
        assert!(
            run_tool
                .execute(&principal, space_id, sync_args.clone())
                .await
                .is_ok()
        );
        let Ok(replay) = run_tool.execute(&principal, space_id, sync_args).await else {
            panic!("expected idempotent replay");
        };
        assert_eq!(replay.result_json["idempotent_replay"], json!(true));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let Ok(bg) = run_tool.execute(&principal, space_id, json!({ "task_id": "bg-42", "node_slug": slug, "task_prompt": "promote", "timeout_secs": 180 })).await else { panic!("expected backgrounded response"); };
        assert_eq!(bg.result_json["status"], json!("backgrounded"));
        let Ok(polled) = status_tool
            .execute(&principal, space_id, json!({ "job_id": "bg-42" }))
            .await
        else {
            panic!("expected node_job_status ok");
        };
        assert_eq!(
            polled.result_json["diff_patches"][0]["path"],
            json!("src/lib.rs")
        );

        tracker.upsert_background_job(
            principal.org_id,
            space_id,
            "bg-rev",
            slug,
            "zeroclaw",
            "running",
        );
        let killed = tracker
            .cascade_cancel_node_jobs_on_revoke(&compat, &principal, slug, "revoked")
            .await;
        assert_eq!(killed, 1);
        assert!(
            tracker
                .active_jobs_for_node(principal.org_id, slug)
                .is_empty()
        );
        responder.abort();
    }
}
