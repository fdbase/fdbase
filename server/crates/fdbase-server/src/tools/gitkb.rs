//! Built-in Git Knowledge Base (`core.gitkb`) agent tools wired in `fdbase-server`.

use std::sync::Arc;

use fdbase_core::plugins::PluginService;
use fdbase_ext::{BoxFuture, ToolHandler};
use fdbase_mod_gitkb::GitKbService;
use fdbase_mod_kb::KbService;
use fdbase_mod_tables::TablesService;
use fdbase_proto::{
    AppError, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};

use crate::routes::gitkb::export_space_obsidian_snapshots;

// ============================================================================
// 16. gitkb_status (ReadOnly)
// ============================================================================

pub(super) struct GitKbStatusTool {
    gitkb: Arc<GitKbService>,
}

impl GitKbStatusTool {
    pub(super) const fn new(gitkb: Arc<GitKbService>) -> Self {
        Self { gitkb }
    }
}

impl ToolHandler for GitKbStatusTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "gitkb_status".to_string(),
            module_id: "gitkb".to_string(),
            description: "Inspect the current space's GitKB repository binding (without secrets) and the 5 most recent sync runs."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {}
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        _args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let gitkb = Arc::clone(&self.gitkb);
        Box::pin(async move {
            let config = gitkb.get_config(principal, space_id).await?;
            let runs = gitkb.list_runs(principal, space_id, Some(5)).await?;
            let summary = match config.as_ref() {
                Some(cfg) => format!(
                    "GitKB configured for '{}' (branch '{}', status {:?}, {} recent run(s))",
                    cfg.remote_url,
                    cfg.branch,
                    cfg.last_sync_status,
                    runs.len()
                ),
                None => "GitKB is not configured for this space".to_string(),
            };

            Ok(ToolExecutionOutput {
                tool_name: "gitkb_status".to_string(),
                ok: true,
                summary,
                result_json: json!({
                    "configured": config.is_some(),
                    "config": config,
                    "recent_runs": runs,
                }),
            })
        })
    }
}

// ============================================================================
// 17. gitkb_sync_push (WriteRequiresApproval)
// ============================================================================

pub(super) struct GitKbSyncPushTool {
    gitkb: Arc<GitKbService>,
    kb: Arc<KbService>,
    tables: Arc<TablesService>,
    plugins: PluginService,
}

impl GitKbSyncPushTool {
    pub(super) const fn new(
        gitkb: Arc<GitKbService>,
        kb: Arc<KbService>,
        tables: Arc<TablesService>,
        plugins: PluginService,
    ) -> Self {
        Self {
            gitkb,
            kb,
            tables,
            plugins,
        }
    }
}

impl ToolHandler for GitKbSyncPushTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "gitkb_sync_push".to_string(),
            module_id: "gitkb".to_string(),
            description: "Export Markdown KB documents and enabled structured table Obsidian projections from the current space and push them to the configured remote Git repository (fast-forward only; requires HITL approval)."
                .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "commit_message": {
                        "type": "string",
                        "description": "Optional Git commit message for the sync commit"
                    },
                    "dry_run": {
                        "type": "boolean",
                        "description": "When true, calculates changes without pushing to the remote"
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
        let gitkb = Arc::clone(&self.gitkb);
        let kb = Arc::clone(&self.kb);
        let tables = Arc::clone(&self.tables);
        let plugins = self.plugins.clone();
        Box::pin(async move {
            let commit_message = args
                .get("commit_message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let dry_run = args
                .get("dry_run")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let snapshots =
                export_space_obsidian_snapshots(&kb, Some(&tables), &plugins, principal, space_id)
                    .await?;
            let result = gitkb
                .execute_push(
                    principal,
                    space_id,
                    &snapshots,
                    commit_message.as_deref(),
                    dry_run,
                    None,
                )
                .await?;

            let summary = if result.conflict_detected {
                format!(
                    "GitKB push stopped due to remote conflict ({} conflict path(s))",
                    result.run.conflict_paths.len()
                )
            } else {
                format!(
                    "GitKB push {:?}: +{} / ~{} / -{} file(s)",
                    result.run.status,
                    result.run.files_added,
                    result.run.files_updated,
                    result.run.files_deleted
                )
            };

            Ok(ToolExecutionOutput {
                tool_name: "gitkb_sync_push".to_string(),
                ok: !result.conflict_detected,
                summary,
                result_json: serde_json::to_value(&result).map_err(|err| {
                    AppError::Internal(format!("failed serializing gitkb push result: {err}"))
                })?,
            })
        })
    }
}
