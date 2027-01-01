//! Built-in zero-external-binary local Coding Agent harness (`zeroclaw`).
//!
//! Wires `fdbase-agent-zeroclaw::FdbZeroClawEngine` inside `edge-core` with:
//! - `sandbox`: `cap-std::fs::Dir` capability-hardened workspace boundary (`LocalWorkspaceSandbox`)
//!   enforcing `allowed_roots`, optional `FolderTrustStore`, path-traversal / symlink-escape
//!   prevention, and `.env`/`.ssh`/secret-path denylist.
//! - `tools`: Sandboxed local Coding Agent toolset (`file_read`, `file_search`, `grep_files`,
//!   `file_edit`, `file_write`, `run_shell`) with unified diff synthesis (`DiffPatch`) and
//!   `process-wrap` + OS-native confinement (`SandboxConfig`).
//! - `provider`: Pure-Rust `rustls/ring` LLM provider bridge (`EdgeLlmConfig` /
//!   `EdgeHttpModelProvider`) implementing `AgentModelProvider::stream_turn` and `summarize`
//!   (zero `aws-lc-rs`, zero `rusqlite`).
//! - `memory`: Pure-Rust `rustls/ring` Space `MemoryHub` bridge (`SpaceMemoryHubProvider`)
//!   enforcing ADR-0006 session opening freeze and `<warm_patch>` incremental updates with
//!   graceful offline/error degradation to `NoopMemoryProvider`.
//! - `adapter`: `LocalHitlApprovalHandler`, `LocalHarnessEventSink`, and `ZeroClawLocalAdapter`.

pub mod adapter;
mod events;
pub mod memory;
pub mod plan_policy;
pub mod provider;
mod provider_config;
mod provider_wire;
pub mod sandbox;
mod sandbox_fs;
mod sandbox_shell;
mod sandbox_write;
pub mod tools;

pub use adapter::{
    LocalHarnessEventSink, LocalHitlApprovalHandler, ZeroClawLocalAdapter, ZeroClawStartOptions,
};
pub use memory::{
    DEFAULT_MEMORY_LIMIT, DEFAULT_MEMORY_TIMEOUT_MS, LocalMemoryConnectionMode,
    LocalMemoryDriverKind, LocalMemoryDriverStatus, SpaceMemoryConfig, SpaceMemoryHubProvider,
    probe_local_memory_driver, resolve_space_memory_provider,
    resolve_space_memory_provider_with_mcp, resolve_space_memory_provider_with_status,
    resolve_space_memory_provider_with_status_and_mcp,
};
pub use plan_policy::{
    BotLocalProjectBinding, ENV_BOT_LOCAL_PROJECTS_JSON, ENV_PLAN_READ_ONLY,
    LocalProjectAccessMode, PlanReadOnlyCapability, evaluate_plan_read_only_capability,
    is_plan_read_only_requested, parse_bot_local_projects, validate_bot_local_project_access,
};
pub use provider::{
    DEFAULT_LLM_TIMEOUT_SECS, DEFAULT_SUMMARIZE_TIMEOUT_MS, EdgeHttpModelProvider, EdgeLlmBackend,
    EdgeLlmConfig, validate_llm_base_url,
};
pub use sandbox::{
    DEFAULT_LOCAL_READ_BYTES, DEFAULT_SHELL_TIMEOUT_MS, LocalDiffPatch, LocalToolExecution,
    LocalWorkspaceSandbox, MAX_GREP_FILE_BYTES, MAX_LOCAL_READ_BYTES, MAX_LOCAL_WRITE_BYTES,
    MAX_SEARCH_FILES_SCANNED, MAX_SEARCH_RESULTS, MAX_SHELL_OUTPUT_BYTES, MAX_SHELL_TIMEOUT_MS,
};
pub use sandbox_shell::{
    BACKGROUND_SHELL_TAIL_BYTES, BackgroundShellInfo, BackgroundShellTail,
    MAX_BACKGROUND_SHELL_LOG_BYTES, cancel_background_shell, list_background_shells,
    read_background_shell_tail, read_file_tail_utf8,
};
pub use tools::{
    LocalToolAccessMode, LocalWorkspaceToolRegistry, is_read_only_local_tool,
    local_coding_tool_specs, local_read_only_tool_specs,
};
