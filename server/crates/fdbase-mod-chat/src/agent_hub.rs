//! Pure domain logic for ADR-0008 unified `core.agent` runtime:
//! - Space Supervisor metadata & canonical defaults
//! - Isomorphic worker batch validation (`1..=16`) and closure report formatting
//! - Mid-session executor validation & bounded deterministic Handoff Recap (`<= 4 KiB`)
//! - Canonical single-dot priority computation (`needs_you > failed > unread > null`)
//! - Prompt Prefix Cache freeze invariant auditor (ADR-0008 §4.1)

use fdbase_proto::dto::agent::{
    DispatchSupervisorWorkerTask, HandoffRecapDto, MAX_SUPERVISOR_DISPATCH_TASKS,
    WorkerConversationSummary,
};
use fdbase_proto::dto::chat::{AgentDotPriority, ExecutorTargetDto, WorkerConversationStatus};
use fdbase_proto::{AppError, SpaceId};
use serde_json::{Value, json};
use uuid::Uuid;

/// Default display title of a Space's single pinned Super Agent conversation.
pub const SUPERVISOR_DEFAULT_TITLE: &str = "★ 总管（Super Agent）";
/// Default agent display name of a Space Supervisor conversation.
pub const SUPERVISOR_DEFAULT_AGENT_NAME: &str = "总管";
/// Default warm amber accent color for a Space Supervisor conversation.
pub const SUPERVISOR_DEFAULT_AGENT_COLOR: &str = "#d97706";
/// Canonical marker prepended to mid-session executor Handoff Recap messages so `CoreChatBridge`
/// routes them outside the frozen `<system>` prefix (`<context_data>`).
pub const HANDOFF_RECAP_HEADER: &str = "[Executor Handoff Recap]";
/// Maximum UTF-8 byte budget for a deterministic Handoff Recap summary (4 KiB).
pub const MAX_HANDOFF_RECAP_BYTES: usize = 4_096;
/// Maximum number of recent verbatim user lines included in a Handoff Recap.
pub const MAX_HANDOFF_USER_LINES: usize = 6;
/// Maximum number of open task anchors included in a Handoff Recap.
pub const MAX_HANDOFF_TASK_ANCHORS: usize = 8;

/// Allowed execution engines for mid-session hot-switching and worker dispatch.
const ALLOWED_EXECUTOR_ENGINES: &[&str] = &[
    "zeroclaw", "builtin", "react", "claude", "codex", "pi", "acp",
];
/// Allowed reasoning effort settings.
const ALLOWED_REASONING_EFFORTS: &[&str] = &["low", "medium", "high"];
/// Allowed approval mode presets.
const ALLOWED_APPROVAL_MODES: &[&str] = &["ask", "auto", "read_only"];

/// Validates and normalizes an [`ExecutorTargetDto`], rejecting unrecognized engine/effort/mode
/// values and trimming whitespace.
pub fn validate_and_normalize_executor(
    input: &ExecutorTargetDto,
) -> Result<ExecutorTargetDto, AppError> {
    let engine = match input
        .engine
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let lower = raw.to_ascii_lowercase();
            if !ALLOWED_EXECUTOR_ENGINES.contains(&lower.as_str()) {
                return Err(AppError::BadRequest(format!(
                    "unsupported executor engine '{raw}'"
                )));
            }
            Some(lower)
        }
        None => None,
    };

    let reasoning_effort = match input
        .reasoning_effort
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let lower = raw.to_ascii_lowercase();
            if !ALLOWED_REASONING_EFFORTS.contains(&lower.as_str()) {
                return Err(AppError::BadRequest(format!(
                    "unsupported reasoning_effort '{raw}' (expected low|medium|high)"
                )));
            }
            Some(lower)
        }
        None => None,
    };

    let approval_mode = match input
        .approval_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let lower = raw.to_ascii_lowercase();
            if !ALLOWED_APPROVAL_MODES.contains(&lower.as_str()) {
                return Err(AppError::BadRequest(format!(
                    "unsupported approval_mode '{raw}' (expected ask|auto|read_only)"
                )));
            }
            Some(lower)
        }
        None => None,
    };

    let model = input
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let compute_node_id = input
        .compute_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let project_root = input
        .project_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref root) = project_root
        && (root.contains("..") || root.contains('\0'))
    {
        return Err(AppError::BadRequest(
            "project_root must not contain '..' or NUL bytes".into(),
        ));
    }

    Ok(ExecutorTargetDto {
        engine,
        provider_id: input.provider_id,
        model,
        compute_node_id,
        project_root,
        reasoning_effort,
        approval_mode,
    })
}

/// Validates a supervisor dispatch batch (`1..=16` tasks with non-empty title & prompt).
pub fn validate_dispatch_tasks(tasks: &[DispatchSupervisorWorkerTask]) -> Result<(), AppError> {
    if tasks.is_empty() || tasks.len() > MAX_SUPERVISOR_DISPATCH_TASKS {
        return Err(AppError::BadRequest(format!(
            "supervisor dispatch requires between 1 and {MAX_SUPERVISOR_DISPATCH_TASKS} tasks"
        )));
    }
    for (idx, task) in tasks.iter().enumerate() {
        if task.title.trim().is_empty() {
            return Err(AppError::BadRequest(format!(
                "task[{idx}] requires a non-empty title"
            )));
        }
        if task.prompt.trim().is_empty() {
            return Err(AppError::BadRequest(format!(
                "task[{idx}] requires a non-empty prompt"
            )));
        }
        if let Some(ref exec) = task.executor {
            let _ = validate_and_normalize_executor(exec)?;
        }
    }
    Ok(())
}

/// Truncates UTF-8 text cleanly on a character boundary so it never exceeds `max_bytes`.
#[must_use]
pub fn truncate_utf8_safe(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    input[..end].to_string()
}

/// Builds a bounded, deterministic Handoff Recap for mid-session executor hot-switching.
///
/// Includes:
/// 1. Recent user verbatim lines (up to [`MAX_HANDOFF_USER_LINES`]),
/// 2. Open task anchors (up to [`MAX_HANDOFF_TASK_ANCHORS`]),
/// 3. Canonical Space memory pointer (`fdb://{space_id}/memory`).
#[must_use]
pub fn build_handoff_recap(
    space_id: SpaceId,
    from_executor: Option<&ExecutorTargetDto>,
    to_executor: &ExecutorTargetDto,
    recent_user_messages: &[String],
    open_task_anchors: &[String],
    reason: Option<&str>,
) -> HandoffRecapDto {
    let space_memory_pointer = format!("fdb://{space_id}/memory");

    let recent_user_lines: Vec<String> = recent_user_messages
        .iter()
        .rev()
        .take(MAX_HANDOFF_USER_LINES)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|raw| {
            let single_line = raw.split_whitespace().collect::<Vec<_>>().join(" ");
            truncate_utf8_safe(&single_line, 280)
        })
        .filter(|s| !s.is_empty())
        .collect();

    let anchors: Vec<String> = open_task_anchors
        .iter()
        .take(MAX_HANDOFF_TASK_ANCHORS)
        .map(|raw| truncate_utf8_safe(raw.trim(), 200))
        .filter(|s| !s.is_empty())
        .collect();

    let from_label = from_executor.map_or_else(|| "default".to_string(), format_executor_label);
    let to_label = format_executor_label(to_executor);

    let mut md = format!(
        "{HANDOFF_RECAP_HEADER}\n\
         - Transition: `{from_label}` -> `{to_label}`\n\
         - Space Memory Pointer: `{space_memory_pointer}`\n"
    );
    if let Some(note) = reason.map(str::trim).filter(|s| !s.is_empty()) {
        md.push_str(&format!(
            "- Switch Note: {}\n",
            truncate_utf8_safe(note, 200)
        ));
    }
    if !anchors.is_empty() {
        md.push_str("\n### Open Task Anchors\n");
        for anchor in &anchors {
            md.push_str(&format!("- {anchor}\n"));
        }
    }
    if !recent_user_lines.is_empty() {
        md.push_str("\n### Recent User Verbatim Lines\n");
        for (idx, line) in recent_user_lines.iter().enumerate() {
            md.push_str(&format!("{}. {}\n", idx + 1, line));
        }
    }

    let bounded_md = if md.len() <= MAX_HANDOFF_RECAP_BYTES {
        md
    } else {
        let suffix = "\n…(truncated)";
        let prefix = truncate_utf8_safe(&md, MAX_HANDOFF_RECAP_BYTES.saturating_sub(suffix.len()));
        format!("{prefix}{suffix}")
    };
    let byte_len = bounded_md.len();

    HandoffRecapDto {
        summary_markdown: bounded_md,
        recent_user_lines,
        open_task_anchors: anchors,
        space_memory_pointer,
        byte_len,
    }
}

/// Formats a compact human-readable label for an [`ExecutorTargetDto`].
#[must_use]
pub fn format_executor_label(exec: &ExecutorTargetDto) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(engine) = exec.engine.as_deref() {
        parts.push(engine.to_string());
    }
    if let Some(model) = exec.model.as_deref() {
        parts.push(model.to_string());
    }
    if let Some(node) = exec.compute_node_id.as_deref() {
        parts.push(format!("node:{node}"));
    }
    if let Some(root) = exec.project_root.as_deref() {
        parts.push(format!("root:{root}"));
    }
    if parts.is_empty() {
        "default".to_string()
    } else {
        parts.join(" / ")
    }
}

/// Computes the canonical single-dot priority (`needs_you > failed > unread > null`).
#[must_use]
pub fn compute_dot_priority(
    pending_approvals: usize,
    blocked_or_failed: usize,
    has_unread: bool,
) -> Option<AgentDotPriority> {
    if pending_approvals > 0 {
        Some(AgentDotPriority::NeedsYou)
    } else if blocked_or_failed > 0 {
        Some(AgentDotPriority::Failed)
    } else if has_unread {
        Some(AgentDotPriority::Unread)
    } else {
        None
    }
}

/// Computes the single-dot state for a conversation given its approval count and worker status.
#[must_use]
pub fn derive_conversation_dot(
    pending_approval_count: i64,
    worker_status: Option<WorkerConversationStatus>,
    has_unread: bool,
) -> Option<AgentDotPriority> {
    if pending_approval_count > 0 {
        Some(AgentDotPriority::NeedsYou)
    } else if worker_status == Some(WorkerConversationStatus::Blocked) {
        Some(AgentDotPriority::Failed)
    } else if has_unread {
        Some(AgentDotPriority::Unread)
    } else {
        None
    }
}

/// Formats a single consolidated supervisor closure summary when all workers in a `batch_id`
/// have settled into `Completed` or `Blocked`.
#[must_use]
pub fn format_supervisor_batch_closure_report(
    batch_id: Uuid,
    workers: &[WorkerConversationSummary],
) -> String {
    let completed = workers
        .iter()
        .filter(|w| w.status == WorkerConversationStatus::Completed)
        .count();
    let blocked = workers
        .iter()
        .filter(|w| w.status == WorkerConversationStatus::Blocked)
        .count();

    let header = if blocked == 0 {
        format!(
            "📋 后台批次 `{batch_id}` 已全部完成（{completed}/{} 项 Completed）",
            workers.len()
        )
    } else {
        format!(
            "⚠️ 后台批次 `{batch_id}` 已收口（{completed} 项 Completed · {blocked} 项 Blocked）"
        )
    };

    let mut lines = vec![header];
    for w in workers {
        let icon = match w.status {
            WorkerConversationStatus::Completed => "✓",
            WorkerConversationStatus::Blocked => "✕",
            WorkerConversationStatus::Running => "◐",
        };
        let detail = match w.status {
            WorkerConversationStatus::Blocked => w
                .blocked_reason
                .as_deref()
                .or(w.closure_summary.as_deref())
                .unwrap_or("等待人工处理"),
            _ => w.closure_summary.as_deref().unwrap_or("已完成"),
        };
        lines.push(format!(
            "- {icon} **{}**（{}）：{}",
            w.conversation.title,
            w.status.as_str(),
            truncate_utf8_safe(detail.trim(), 280)
        ));
    }
    lines.join("\n")
}

/// Parses optional structured conversation metadata stored in `conversations.metadata_json`.
#[derive(Debug, Clone, Default)]
pub struct ParsedConversationMetadata {
    pub worker_status: Option<WorkerConversationStatus>,
    pub batch_id: Option<Uuid>,
    pub bot_id: Option<Uuid>,
    pub active_executor: Option<ExecutorTargetDto>,
    pub closure_summary: Option<String>,
    pub blocked_reason: Option<String>,
    pub has_unread: bool,
}

/// Extracts typed ADR-0008 conversation metadata fields from `conversations.metadata_json`.
#[must_use]
pub fn parse_conversation_metadata(meta: &Value) -> ParsedConversationMetadata {
    let worker_status = meta
        .get("worker_status")
        .and_then(Value::as_str)
        .and_then(WorkerConversationStatus::parse);
    let batch_id = meta
        .get("batch_id")
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<Uuid>().ok());
    let bot_id = meta
        .get("bot_id")
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<Uuid>().ok());
    let active_executor = meta
        .get("active_executor")
        .and_then(|v| serde_json::from_value::<ExecutorTargetDto>(v.clone()).ok());
    let closure_summary = meta
        .get("closure_summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let blocked_reason = meta
        .get("blocked_reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let has_unread = meta
        .get("has_unread")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    ParsedConversationMetadata {
        worker_status,
        batch_id,
        bot_id,
        active_executor,
        closure_summary,
        blocked_reason,
        has_unread,
    }
}

/// Builds the initial `metadata_json` object for a newly dispatched worker conversation.
#[must_use]
pub fn build_initial_worker_metadata(
    batch_id: Uuid,
    bot_id: Option<Uuid>,
    executor: Option<&ExecutorTargetDto>,
) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("worker_status".to_string(), json!("running"));
    obj.insert("batch_id".to_string(), json!(batch_id));
    obj.insert("closure_reported".to_string(), json!(false));
    if let Some(bid) = bot_id {
        obj.insert("bot_id".to_string(), json!(bid));
    }
    if let Some(exec) = executor
        && let Ok(val) = serde_json::to_value(exec)
    {
        obj.insert("active_executor".to_string(), val);
    }
    Value::Object(obj)
}

/// Audits a frozen `<system>` prompt prefix to ensure zero dynamic leakage (timestamps,
/// live online node status tables, dynamic task counters, or per-turn warm patches) violates
/// ADR-0008 §4.1 Prefix Cache freeze.
pub fn audit_frozen_system_prefix(system_prompt: &str) -> Result<(), AppError> {
    const FORBIDDEN_DYNAMIC_MARKERS: &[(&str, &str)] = &[
        (
            "current_timestamp",
            "dynamic timestamp leaked into <system>",
        ),
        ("Current time:", "dynamic clock leaked into <system>"),
        (
            "online_compute_nodes",
            "live node list leaked into <system>",
        ),
        ("<warm_patch", "per-turn <warm_patch> leaked into <system>"),
        (
            "<recalled_memory nonce=",
            "per-turn <recalled_memory> leaked into <system>",
        ),
        (
            "[Executor Handoff Recap]",
            "mid-session handoff recap leaked into <system>",
        ),
        (
            "<space_skills>",
            "per-turn <space_skills> leaked into <system>",
        ),
    ];
    for (marker, reason) in FORBIDDEN_DYNAMIC_MARKERS {
        if system_prompt.contains(marker) {
            return Err(AppError::Internal(format!(
                "prompt prefix cache violation: {reason}"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handoff_recap_is_deterministic_and_strictly_bounded_to_4kib() {
        let space_id = SpaceId::new();
        let from = ExecutorTargetDto {
            engine: Some("zeroclaw".to_string()),
            model: Some("gpt-4o".to_string()),
            ..ExecutorTargetDto::default()
        };
        let to = ExecutorTargetDto {
            engine: Some("claude".to_string()),
            compute_node_id: Some("mac-studio".to_string()),
            project_root: Some("server".to_string()),
            ..ExecutorTargetDto::default()
        };
        let huge_lines: Vec<String> = (0..12)
            .map(|i| format!("User turn #{i}: {}", "very long detail ".repeat(40)))
            .collect();
        let anchors: Vec<String> = (0..12).map(|i| format!("Open task anchor #{i}")).collect();

        let recap1 = build_handoff_recap(
            space_id,
            Some(&from),
            &to,
            &huge_lines,
            &anchors,
            Some("quota reached"),
        );
        let recap2 = build_handoff_recap(
            space_id,
            Some(&from),
            &to,
            &huge_lines,
            &anchors,
            Some("quota reached"),
        );
        assert_eq!(recap1, recap2);
        assert!(recap1.byte_len <= MAX_HANDOFF_RECAP_BYTES);
        assert_eq!(recap1.summary_markdown.len(), recap1.byte_len);
        assert_eq!(recap1.recent_user_lines.len(), MAX_HANDOFF_USER_LINES);
        assert_eq!(recap1.open_task_anchors.len(), MAX_HANDOFF_TASK_ANCHORS);
        assert_eq!(
            recap1.space_memory_pointer,
            format!("fdb://{space_id}/memory")
        );
        assert!(recap1.summary_markdown.starts_with(HANDOFF_RECAP_HEADER));
        assert!(recap1.summary_markdown.contains("User turn #11"));
        assert!(!recap1.summary_markdown.contains("User turn #0"));
    }

    #[test]
    fn executor_validation_rejects_bad_engine_mode_and_path_traversal() {
        assert!(
            validate_and_normalize_executor(&ExecutorTargetDto {
                engine: Some("unknown".to_string()),
                ..ExecutorTargetDto::default()
            })
            .is_err()
        );

        assert!(
            validate_and_normalize_executor(&ExecutorTargetDto {
                approval_mode: Some("yolo".to_string()),
                ..ExecutorTargetDto::default()
            })
            .is_err()
        );

        assert!(
            validate_and_normalize_executor(&ExecutorTargetDto {
                project_root: Some("../../etc".to_string()),
                ..ExecutorTargetDto::default()
            })
            .is_err()
        );

        let valid = validate_and_normalize_executor(&ExecutorTargetDto {
            engine: Some(" Claude ".to_string()),
            reasoning_effort: Some("HIGH".to_string()),
            approval_mode: Some("ASK".to_string()),
            project_root: Some("apps/web".to_string()),
            ..ExecutorTargetDto::default()
        });
        assert!(valid.is_ok());
        if let Ok(exec) = valid {
            assert_eq!(exec.engine.as_deref(), Some("claude"));
            assert_eq!(exec.reasoning_effort.as_deref(), Some("high"));
            assert_eq!(exec.approval_mode.as_deref(), Some("ask"));
        }
    }

    #[test]
    fn dispatch_validation_enforces_1_to_16_tasks() {
        assert!(validate_dispatch_tasks(&[]).is_err());
        let seventeen: Vec<DispatchSupervisorWorkerTask> = (0..17)
            .map(|i| DispatchSupervisorWorkerTask {
                title: format!("Task {i}"),
                prompt: "Do work".to_string(),
                bot_id: None,
                executor: None,
            })
            .collect();
        assert!(validate_dispatch_tasks(&seventeen).is_err());
        assert!(validate_dispatch_tasks(&seventeen[..16]).is_ok());
    }

    #[test]
    fn frozen_system_prefix_auditor_rejects_dynamic_leaks() {
        assert!(audit_frozen_system_prefix("<system>Static FDBase Copilot</system>").is_ok());
        assert!(
            audit_frozen_system_prefix("<system><warm_patch kind=\"memory\"/></system>").is_err()
        );
        assert!(audit_frozen_system_prefix("<system>Current time: 2027-01-01</system>").is_err());
        assert!(
            audit_frozen_system_prefix("<system>online_compute_nodes: [mac]</system>").is_err()
        );
    }
}
