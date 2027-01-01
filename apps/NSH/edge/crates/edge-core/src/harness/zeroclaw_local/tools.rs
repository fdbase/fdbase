//! Slot 2 (`AgentToolRegistry`) adapter and declarative `AgentToolSpec` catalog
//! for the sandboxed local Coding Agent toolset.

use std::sync::Arc;

use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentResult, AgentToolCall, AgentToolRegistry, AgentToolResult,
    AgentToolRiskLevel, AgentToolSpec,
};
use tokio_util::sync::CancellationToken;

use super::sandbox::LocalWorkspaceSandbox;

/// Slot 2 (`AgentToolRegistry`) adapter exposing the sandboxed local Coding Agent tools
/// to `fdbase-agent-zeroclaw::FdbZeroClawEngine`.
pub struct LocalWorkspaceToolRegistry {
    sandbox: Arc<LocalWorkspaceSandbox>,
    specs: Vec<AgentToolSpec>,
    plan_mode: bool,
}

impl LocalWorkspaceToolRegistry {
    pub fn new(sandbox: Arc<LocalWorkspaceSandbox>) -> Self {
        Self::new_with_plan_mode(sandbox, false)
    }

    pub fn new_with_plan_mode(sandbox: Arc<LocalWorkspaceSandbox>, plan_mode: bool) -> Self {
        let mut specs = local_coding_tool_specs();
        if plan_mode {
            specs.retain(|s| s.risk_level == AgentToolRiskLevel::ReadOnly);
        }
        Self {
            sandbox,
            specs,
            plan_mode,
        }
    }
}

impl AgentToolRegistry for LocalWorkspaceToolRegistry {
    fn list_tools(&self) -> Vec<AgentToolSpec> {
        self.specs.clone()
    }

    fn execute<'a>(
        &'a self,
        call: AgentToolCall,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>> {
        let sandbox = Arc::clone(&self.sandbox);
        let plan_mode = self.plan_mode;
        Box::pin(async move {
            if plan_mode && matches!(call.name.as_str(), "file_edit" | "file_write" | "run_shell") {
                return Ok(AgentToolResult {
                    call_id: call.id,
                    tool_name: call.name,
                    output: serde_json::json!({
                        "error": "PLAN_MODE_READ_ONLY: mutating and shell tools are blocked while plan_mode is active"
                    })
                    .to_string(),
                    success: false,
                    metadata: None,
                });
            }
            match sandbox
                .execute_tool(&call.name, &call.arguments, cancel)
                .await
            {
                Ok(exec) => {
                    let metadata = exec.diff_patch.map(|patch| {
                        serde_json::json!({
                            "diffPatch": patch,
                        })
                    });
                    Ok(AgentToolResult {
                        call_id: call.id,
                        tool_name: call.name,
                        output: exec.output.to_string(),
                        success: !exec.is_error,
                        metadata,
                    })
                }
                Err(err) => Ok(AgentToolResult {
                    call_id: call.id,
                    tool_name: call.name,
                    output: serde_json::json!({ "error": err.to_string() }).to_string(),
                    success: false,
                    metadata: None,
                }),
            }
        })
    }
}

/// Declarative `AgentToolSpec` catalog for the sandboxed local Coding Agent toolset.
pub fn local_coding_tool_specs() -> Vec<AgentToolSpec> {
    vec![
        AgentToolSpec {
            name: "file_read".to_string(),
            description: "Read a UTF-8 text file inside the sandboxed workspace (bounded bytes)."
                .to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative file path" },
                    "start_line": { "type": "integer", "description": "Optional 1-indexed start line" },
                    "end_line": { "type": "integer", "description": "Optional 1-indexed inclusive end line" },
                    "max_bytes": { "type": "integer", "description": "Optional max byte cap" }
                },
                "required": ["path"]
            }),
            risk_level: AgentToolRiskLevel::ReadOnly,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.read".to_string()],
        },
        AgentToolSpec {
            name: "file_search".to_string(),
            description: "List or glob-search files inside the sandboxed workspace (skips .git, target, node_modules).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Optional glob or substring filter" },
                    "path": { "type": "string", "description": "Optional workspace-relative subdirectory" },
                    "max_results": { "type": "integer", "description": "Optional max results (<= 200)" }
                }
            }),
            risk_level: AgentToolRiskLevel::ReadOnly,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.read".to_string()],
        },
        AgentToolSpec {
            name: "grep_files".to_string(),
            description: "Search file contents inside the sandboxed workspace using regex or literal text.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Regex or literal search pattern" },
                    "path": { "type": "string", "description": "Optional workspace-relative subdirectory" },
                    "literal": { "type": "boolean", "description": "Treat pattern as literal string" },
                    "case_insensitive": { "type": "boolean", "description": "Case-insensitive matching" },
                    "max_results": { "type": "integer", "description": "Optional max matches (<= 200)" }
                },
                "required": ["pattern"]
            }),
            risk_level: AgentToolRiskLevel::ReadOnly,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.read".to_string()],
        },
        AgentToolSpec {
            name: "file_edit".to_string(),
            description: "Replace an exact snippet in an existing workspace file and emit a unified diff.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative file path" },
                    "old_string": { "type": "string", "description": "Exact existing text to replace" },
                    "new_string": { "type": "string", "description": "Replacement text" },
                    "replace_all": { "type": "boolean", "description": "Replace all occurrences" }
                },
                "required": ["path", "old_string", "new_string"]
            }),
            risk_level: AgentToolRiskLevel::WriteRequiresApproval,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.write".to_string()],
        },
        AgentToolSpec {
            name: "file_write".to_string(),
            description: "Create or overwrite a UTF-8 file inside the sandboxed workspace and emit a unified diff.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative file path" },
                    "content": { "type": "string", "description": "Full UTF-8 file content" }
                },
                "required": ["path", "content"]
            }),
            risk_level: AgentToolRiskLevel::WriteRequiresApproval,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.write".to_string()],
        },
        AgentToolSpec {
            name: "run_shell".to_string(),
            description: "Run a shell command inside the sandboxed workspace cwd with OS confinement and process tree supervision.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "Shell command to execute" },
                    "timeout_ms": { "type": "integer", "description": "Optional timeout in milliseconds" }
                },
                "required": ["command"]
            }),
            risk_level: AgentToolRiskLevel::WriteRequiresApproval,
            plugin_id: Some("local.shell".to_string()),
            required_capabilities: vec!["shell.exec".to_string()],
        },
    ]
}
