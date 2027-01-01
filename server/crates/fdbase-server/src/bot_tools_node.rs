//! Local compute-node (`node_run_task`) tool descriptor, default injection, and HITL execution.

use fdbase_core::CoreServices;
use fdbase_proto::dto::approvals::CreateApprovalRequest;
use fdbase_proto::dto::bots::{BotPluginBindingDto, BotSummary, LocalHarnessBinding};
use fdbase_proto::{
    AppError, ApprovalRiskLevel, Principal, SpaceId, SpaceRole, ToolDescriptor, ToolRiskLevel,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::bot_tools::{
    BotToolOutcome, TOOL_NODE_RUN_TASK, build_bot_tool_descriptors, truncate_chars,
};
use crate::compat_state::{MAX_NODE_DISPATCH_TIMEOUT_SECS, validate_compute_node_slug};

/// Builds the `node_run_task` tool descriptor customized with a bot's [`LocalHarnessBinding`]
/// defaults (always `WriteRequiresApproval` so L1 HITL is never bypassed).
#[must_use]
pub fn build_node_run_task_descriptor_for_bot(binding: &LocalHarnessBinding) -> ToolDescriptor {
    let mut description = format!(
        "向已授权在线本地算力节点下发沙箱任务（默认执行引擎：{}），严格经过 Space RBAC 与 L1 HITL 人工审批。",
        binding.harness.as_str()
    );
    if let Some(node_slug) = binding.compute_node_id.as_deref() {
        description.push_str(&format!(" 默认目标节点：'{node_slug}'。"));
    }
    if let Some(workspace_dir) = binding.workspace_dir.as_deref() {
        description.push_str(&format!(" 默认工作目录：'{workspace_dir}'。"));
    }

    let required = if binding.compute_node_id.is_some() {
        json!(["task_prompt"])
    } else {
        json!(["node_slug", "task_prompt"])
    };

    ToolDescriptor {
        name: TOOL_NODE_RUN_TASK.to_string(),
        module_id: "compute_nodes".to_string(),
        description,
        risk_level: ToolRiskLevel::WriteRequiresApproval,
        parameters_schema: json!({
            "type": "object",
            "required": required,
            "properties": {
                "node_slug": {
                    "type": "string",
                    "description": "目标在线算力节点 slug（若 Bot 已绑定默认 compute_node_id 可省略）"
                },
                "task_prompt": {
                    "type": "string",
                    "description": "需要在本地算力节点执行的清晰任务说明"
                },
                "working_dir": {
                    "type": "string",
                    "description": "可选工作目录（须位于节点授权目录内；省略时继承 Bot 绑定的 workspace_dir）"
                },
                "harness": {
                    "type": "string",
                    "enum": ["zeroclaw", "claude", "codex", "pi", "acp"],
                    "description": "可选本地 Harness 引擎（省略时继承 Bot 绑定的 harness）"
                },
                "timeout_secs": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": MAX_NODE_DISPATCH_TIMEOUT_SECS,
                    "description": "可选执行超时秒数（默认 60，最大 300）"
                }
            }
        }),
    }
}

/// Assembles tool descriptors for a bot, including `node_run_task` when a [`LocalHarnessBinding`]
/// is configured on the bot.
#[must_use]
pub fn build_bot_tool_descriptors_for_bot(
    allowed_plugins: &[BotPluginBindingDto],
    local_harness_binding: Option<&LocalHarnessBinding>,
) -> Vec<ToolDescriptor> {
    let mut tools = build_bot_tool_descriptors(allowed_plugins);
    if let Some(binding) = local_harness_binding {
        tools.push(build_node_run_task_descriptor_for_bot(binding));
    }
    tools
}

/// Injects a bot's [`LocalHarnessBinding`] defaults (`node_slug`, `harness`, `working_dir`) into
/// `node_run_task` arguments whenever the caller omitted or left them blank.
#[must_use]
pub fn apply_local_harness_defaults(args: &Value, binding: Option<&LocalHarnessBinding>) -> Value {
    let Some(binding) = binding else {
        return args.clone();
    };
    let Some(obj) = args.as_object() else {
        return args.clone();
    };

    let mut enriched = obj.clone();
    let missing_node_slug = enriched
        .get("node_slug")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_none_or(str::is_empty);
    if missing_node_slug && let Some(node_id) = binding.compute_node_id.as_deref() {
        enriched.insert("node_slug".to_string(), json!(node_id));
    }

    let missing_harness = enriched
        .get("harness")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_none_or(str::is_empty);
    if missing_harness {
        enriched.insert("harness".to_string(), json!(binding.harness.as_str()));
    }

    let missing_working_dir = enriched
        .get("working_dir")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_none_or(str::is_empty);
    if missing_working_dir && let Some(dir) = binding.workspace_dir.as_deref() {
        enriched.insert("working_dir".to_string(), json!(dir));
    }

    Value::Object(enriched)
}

/// Strictly enforces Space RBAC (`role != Viewer`) + unconditional L1 HITL approval creation
/// for `node_run_task` invocations from bots (cloud `fdbased` never runs host shell commands).
pub(crate) async fn exec_node_run_task_hitl(
    core: &CoreServices,
    principal: &Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: &BotSummary,
    args: &Value,
) -> Result<BotToolOutcome, AppError> {
    let Some(binding) = bot.local_harness_binding.as_ref() else {
        return Err(AppError::Forbidden(
            "bot has no local_harness_binding configured for node_run_task".into(),
        ));
    };

    let role = core
        .spaces
        .effective_space_role(principal, space_id)
        .await?;
    if role == SpaceRole::Viewer {
        return Err(AppError::Forbidden(format!(
            "space viewer role cannot dispatch local compute-node tasks in space '{space_id}'"
        )));
    }

    let enriched = apply_local_harness_defaults(args, Some(binding));
    let raw_slug = enriched
        .get("node_slug")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            AppError::BadRequest(
                "node_run_task requires 'node_slug' (or a default compute_node_id on the bot)"
                    .into(),
            )
        })?;
    let node_slug = validate_compute_node_slug(raw_slug)?;
    let task_prompt = enriched
        .get("task_prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("node_run_task requires a non-empty 'task_prompt'".into())
        })?;
    let harness = enriched
        .get("harness")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(binding.harness.as_str());

    let approval = core
        .approvals
        .create_approval(
            principal,
            CreateApprovalRequest {
                space_id,
                conversation_id: None,
                action_kind: format!("tool.{TOOL_NODE_RUN_TASK}"),
                title: format!(
                    "Bot @{} 请求在本地节点「{}」执行 {} 任务",
                    bot.slug,
                    truncate_chars(&node_slug, 24),
                    truncate_chars(harness, 16)
                ),
                summary: format!(
                    "Bot @{} ({}) 申请通过本地算力节点「{}」({harness}) 执行任务：{}（严格需人工审批确认）",
                    bot.slug,
                    bot.name,
                    node_slug,
                    truncate_chars(task_prompt, 80)
                ),
                payload_json: Some(json!({
                    "tool_name": TOOL_NODE_RUN_TASK,
                    "arguments": enriched,
                    "bot_id": bot.id,
                    "bot_slug": bot.slug,
                    "thread_id": thread_id,
                    "space_id": space_id,
                    "compute_node_id": node_slug,
                    "harness": harness,
                })),
                risk_level: Some(ApprovalRiskLevel::High),
                expires_at: None,
            },
        )
        .await?;

    let approval_uuid = approval.id.as_uuid();
    Ok(BotToolOutcome {
        status: "pending_approval",
        summary: format!(
            "本地节点「{}」({}) 任务已提交人工审批",
            truncate_chars(&node_slug, 24),
            truncate_chars(harness, 16)
        ),
        approval_id: Some(approval_uuid),
        result_json: json!({
            "status": "pending_approval",
            "approval_id": approval_uuid,
            "node_slug": node_slug,
            "harness": harness,
            "message": "本地算力节点任务已提交 L1 人工审批，等待用户确认后执行",
        }),
    })
}
