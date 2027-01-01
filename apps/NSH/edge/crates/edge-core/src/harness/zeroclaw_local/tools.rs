//! Slot 2 (`AgentToolRegistry`) adapter and declarative `AgentToolSpec` catalog
//! for the sandboxed local Coding Agent toolset.

use std::sync::Arc;

use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentResult, AgentToolCall, AgentToolRegistry, AgentToolResult,
    AgentToolRiskLevel, AgentToolSpec,
};
use tokio_util::sync::CancellationToken;

use super::sandbox::LocalWorkspaceSandbox;

/// Access mode controlling which local tools are physically exposed to the LLM.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LocalToolAccessMode {
    /// Full local Coding Agent toolset (read + write + shell).
    #[default]
    Standard,
    /// Read-only `/plan` mode: physically removes `file_edit`, `file_write`, and `run_shell`.
    ReadOnlyPlan,
}

/// Returns `true` for the strictly read-only local inspection tools allowed in `/plan` threads.
#[must_use]
pub fn is_read_only_local_tool(name: &str) -> bool {
    matches!(name, "file_read" | "file_search" | "grep_files")
}

/// Slot 2 (`AgentToolRegistry`) adapter exposing the sandboxed local Coding Agent tools
/// to `fdbase-agent-zeroclaw::FdbZeroClawEngine`.
pub struct LocalWorkspaceToolRegistry {
    sandbox: Arc<LocalWorkspaceSandbox>,
    mode: LocalToolAccessMode,
    specs: Vec<AgentToolSpec>,
}

impl LocalWorkspaceToolRegistry {
    pub fn new(sandbox: Arc<LocalWorkspaceSandbox>) -> Self {
        Self::with_mode(sandbox, LocalToolAccessMode::Standard)
    }

    /// Creates a read-only `/plan` registry that physically removes all write tools from
    /// `list_tools()` and deterministically rejects any write tool call in `execute()`.
    pub fn new_read_only(sandbox: Arc<LocalWorkspaceSandbox>) -> Self {
        Self::with_mode(sandbox, LocalToolAccessMode::ReadOnlyPlan)
    }

    /// Creates a registry toggled by `plan_mode` (`true` -> `ReadOnlyPlan`, `false` -> `Standard`).
    pub fn new_with_plan_mode(sandbox: Arc<LocalWorkspaceSandbox>, plan_mode: bool) -> Self {
        let mode = if plan_mode {
            LocalToolAccessMode::ReadOnlyPlan
        } else {
            LocalToolAccessMode::Standard
        };
        Self::with_mode(sandbox, mode)
    }

    pub fn with_mode(sandbox: Arc<LocalWorkspaceSandbox>, mode: LocalToolAccessMode) -> Self {
        let specs = match mode {
            LocalToolAccessMode::Standard => local_coding_tool_specs(),
            LocalToolAccessMode::ReadOnlyPlan => local_read_only_tool_specs(),
        };
        Self {
            sandbox,
            mode,
            specs,
        }
    }

    #[must_use]
    pub const fn access_mode(&self) -> LocalToolAccessMode {
        self.mode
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
        let mode = self.mode;
        Box::pin(async move {
            if mode == LocalToolAccessMode::ReadOnlyPlan && !is_read_only_local_tool(&call.name) {
                return Ok(AgentToolResult {
                    call_id: call.id,
                    tool_name: call.name.clone(),
                    output: serde_json::json!({
                        "code": "PLAN_READ_ONLY_DENIED",
                        "error": format!(
                            "PLAN_MODE_READ_ONLY: write tool '{}' is physically disabled in read-only /plan mode",
                            call.name
                        )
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

/// Strictly read-only `AgentToolSpec` catalog for `/plan` threads (`file_edit`, `file_write`,
/// and `run_shell` are physically absent).
pub fn local_read_only_tool_specs() -> Vec<AgentToolSpec> {
    local_coding_tool_specs()
        .into_iter()
        .filter(|spec| {
            spec.risk_level == AgentToolRiskLevel::ReadOnly && is_read_only_local_tool(&spec.name)
        })
        .collect()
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
                    "timeout_ms": { "type": "integer", "description": "Optional timeout in milliseconds" },
                    "background": { "type": "boolean", "description": "Run immediately in background with disk-spooled output" },
                    "background_on_timeout": { "type": "boolean", "description": "Promote long-running command to background on timeout" }
                },
                "required": ["command"]
            }),
            risk_level: AgentToolRiskLevel::WriteRequiresApproval,
            plugin_id: Some("local.shell".to_string()),
            required_capabilities: vec!["shell.exec".to_string()],
        },
    ]
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    async fn read_only_plan_registry_physically_removes_and_rejects_write_tools()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp = tempfile::tempdir()?;
        let root = std::fs::canonicalize(tmp.path())?;
        std::fs::write(root.join("README.md"), "# Plan Target\n")?;

        let sandbox = Arc::new(LocalWorkspaceSandbox::open_read_only(
            &root.to_string_lossy(),
            std::slice::from_ref(&root),
            None,
            None,
            &HashMap::new(),
            Duration::from_millis(200),
        )?);
        let registry = LocalWorkspaceToolRegistry::new_read_only(Arc::clone(&sandbox));

        let tool_names: Vec<String> = registry.list_tools().into_iter().map(|t| t.name).collect();
        assert_eq!(tool_names, vec!["file_read", "file_search", "grep_files"]);
        assert!(!tool_names.contains(&"file_edit".to_string()));
        assert!(!tool_names.contains(&"file_write".to_string()));
        assert!(!tool_names.contains(&"run_shell".to_string()));

        // Calling any write tool via registry MUST be deterministically rejected.
        for forbidden in ["file_write", "file_edit", "run_shell"] {
            let res = registry
                .execute(
                    AgentToolCall {
                        id: format!("call-{forbidden}"),
                        name: forbidden.to_string(),
                        arguments: serde_json::json!({ "path": "x.txt", "content": "hack", "command": "touch x" }),
                    },
                    CancellationToken::new(),
                )
                .await?;
            assert!(!res.success, "{forbidden} must fail in read-only plan mode");
            assert!(res.output.contains("PLAN_READ_ONLY_DENIED"));
        }

        // Sandbox layer also rejects write calls directly (defense in depth).
        let sandbox_err = sandbox
            .execute_tool(
                "file_write",
                &serde_json::json!({ "path": "x.txt", "content": "hack" }),
                CancellationToken::new(),
            )
            .await;
        assert!(sandbox_err.is_err());
        assert!(!root.join("x.txt").exists());

        // Read-only tool succeeds cleanly.
        let read_res = registry
            .execute(
                AgentToolCall {
                    id: "call-read".to_string(),
                    name: "file_read".to_string(),
                    arguments: serde_json::json!({ "path": "README.md" }),
                },
                CancellationToken::new(),
            )
            .await?;
        assert!(read_res.success);
        assert!(read_res.output.contains("Plan Target"));
        Ok(())
    }
}
