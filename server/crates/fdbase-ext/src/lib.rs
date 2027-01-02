//! L2 extension hub: module registry with LIFO shutdown & space delete hooks,
//! canonical `fdb://` URI parsing, agent tool registry, global cross-module search hub,
//! sandboxed Wasmtime execution host, and Wire v2 JSON-RPC 2.0 external plugin hub.

pub mod activation;
pub mod connect_driver;
pub mod dependency_graph;
pub mod fitout;
pub mod host_sql;
pub mod manifest;
pub mod manifest_constitution;
pub mod mcp;
mod mcp_stdio;
pub mod media_plugins;
pub mod memory;
pub mod memory_evolution;
pub mod memory_governance;
mod memory_helpers;
mod memory_ops;
pub mod memory_recall;
mod memory_versions;
pub mod overlay;
pub mod package;
pub mod registry;
pub mod search;
pub mod skills;
pub mod skills_builtin;
pub mod tools;
pub mod uri;
pub mod wasm_host;
pub mod wire;
mod wire_types;

use std::sync::Arc;

use fdbase_proto::{AppError, FdbModule, ModuleMeta, Principal, SpaceId};
use tokio_util::sync::CancellationToken;

pub use activation::{
    ActivationError, ActivationScheduler, ActivationState, infer_activation_events,
};
pub use connect_driver::{
    ConnectDriver, ConnectDriverContext, ConnectDriverStatus, RouteChangeStream,
    validate_advertised_routes,
};
pub use dependency_graph::{
    DependencyError, DependencyResolver, DisablePlan, EnablePlan, PackExpansion,
    PluginDependencyNode,
};
pub use fdbase_ext_schema::{
    ChatParticipantContribution, CommandContribution, ContributesSpec, EditorEmbedContribution,
    EnginesSpec, HostApisSpec, HostLlmSlotDecl, HostLocksSpec, HostPublicRoutesSpec,
    HostStorageSpec, MANIFEST_SCHEMA_VERSION_V3, MAX_ACTIVATION_EVENTS, MAX_EXTENSION_PACK,
    MAX_OPTIONAL_DEPENDS_ON, MAX_WHEN_ARRAY_ITEMS, MAX_WHEN_DEPTH, MAX_WHEN_EXPR_LENGTH,
    MAX_WHEN_TOKENS, ManifestAny, ManifestV3, MenuContribution, PublicRouteContribution, SemVer,
    SemVerRange, StandalonePageContribution, ViewContribution, WhenContext, WhenError,
    WhenErrorCode, WhenEvaluator, WhenExpr, WhenValue, WorkspaceNodeContribution,
    normalize_core_plugin_id,
};
pub use fitout::{FitoutService, MAX_FITOUT_LIST_LIMIT};
pub use host_sql::{
    DEFAULT_SANDBOX_MAX_BYTES, DEFAULT_SANDBOX_MAX_ROWS, DEFAULT_SANDBOX_TIMEOUT_MS,
    HARD_SANDBOX_MAX_BYTES, HARD_SANDBOX_MAX_ROWS, HARD_SANDBOX_TIMEOUT_MS, MAX_SANDBOX_SQL_CHARS,
    ScopedReadOnlySql, SqlSandboxConfig, SqlSandboxResult, derive_extension_schema_name,
    enforce_result_caps, execute_scoped_readonly_sql, rewrite_scoped_readonly_sql,
};
pub use manifest::{
    EventHooksSpec, MANIFEST_SCHEMA_VERSION_V2, MAX_DEPENDS_ON, MAX_PUBLIC_ROUTES, ManifestV2,
    NetworkPolicy, PermissionsSpec, PgIsolationMode, PluginCapabilitySlot, PluginDriver,
    PluginGrade, PluginWidgetDecl, PluginWidgetQuickActions, ResourceQuotaSpec, RuntimeSpec,
    RuntimeTier, SchemaError, TransportType, UiSlot, VaultSecretDecl, validate_constitution,
    validate_manifest_parent_hierarchy, validate_parent_plugin,
};
pub use mcp::{
    MCP_CIRCUIT_FAILURE_THRESHOLD, MCP_CIRCUIT_OPEN_DURATION_SECS, MCP_PROTOCOL_VERSION,
    MCP_RPC_TIMEOUT_SECS, McpService, is_circuit_open,
};
pub use media_plugins::{
    EditorEmbedSlotDecl, MEDIA_FALLBACK_EMBED_MODE, MEDIA_FALLBACK_ICON, MEDIA_FALLBACK_NODE_KIND,
    MEDIA_FALLBACK_PLUGIN, MEDIA_PLUGIN_AUDIO, MEDIA_PLUGIN_PHOTOS, MEDIA_PLUGIN_VIDEOS,
    MEDIA_PLUGIN_WHITEBOARD, MediaDegradationReason, MediaNodePresentation, MediaPluginDescriptor,
    MediaPluginKind, MediaPresentationStatus, WorkspaceNodeSlotDecl, descriptor_for_kind,
    flagship_media_plugin_descriptors, media_plugin_descriptor, resolve_media_node_presentation,
};
pub use memory::{
    AccessStatUpdate, DEFAULT_MEMORY_LIST_LIMIT, DEFAULT_MEMORY_RECALL_LIMIT,
    MAX_MEMORY_CONTENT_CHARS, MAX_MEMORY_LIST_LIMIT, MEMORY_POLICY_422_PREFIX,
    MEMORY_WARNING_HEADER, MemoryHub, MemoryOpeningOutcome, MemoryPolicyViolation, MemoryProvider,
    MemoryWriteOutcome, enforce_policy_for_write, enforce_policy_kind_allowed,
    evaluate_hot_tier_soft_warning, is_memory_policy_422_error, normalize_memory_tags,
    resolve_policy_from_markdown, score_memory_match, validate_memory_source_uri,
    validate_provider_config,
};
pub use memory_evolution::{
    ForgetSubjectRequest, MemoryScope, MemoryScopeFilter, SpaceNorthStarTelemetry,
    build_rtbf_proof, extract_entry_scope_metadata, matches_memory_scope,
};
pub use memory_governance::{
    CrossSpacePreferenceViolation, DreamBatchDispatchOutcome, DreamProposalAction,
    DreamProposalInput, DreamRunRecord, DreamRunSnapshotEntry, DreamUndoResult,
    MEMORY_DREAM_BATCH_ACTION_KIND, SpaceGovernanceTier, build_dream_batch_approval_payload,
    filter_safe_cross_space_preferences, resolve_space_write_mode, validate_cross_space_preference,
};
pub use memory_recall::{
    DEFAULT_HISTORY_SEARCH_LIMIT, HistoryMessageSnippet, MAX_HISTORY_SEARCH_LIMIT,
    MemoryVectorRecallPlugin, SearchHistoryQuery, VectorRecallCandidate, extract_history_snippet,
    format_chat_history_source_uri, fuse_lexical_and_semantic_hits,
};
pub use overlay::{
    MAX_OVERLAY_DEPTH, collect_leaf_key_paths, compute_effective_fitout, rfc7396_merge,
    scan_fitout_for_plaintext_secrets, validate_oklch_theme_tokens,
};
pub use package::{
    FDBPKG_MANIFEST_FILENAME, FdbpkgLimits, VerifiedFdbpkg, build_test_fdbpkg_tar_gz,
    extract_fdbpkg_safely, validate_fdbpkg_bytes, verify_and_validate_fdbpkg,
};
pub use registry::{
    REGISTRY_INDEX_SCHEMA_VERSION_V1, RegistryIndexSnapshot, RegistryPackageEntry,
    RegistryTrustStore, TufLiteVerifier, encode_ed25519_spki_pem, fetch_verified_snapshot,
    parse_ed25519_public_key_pem_or_b64, verify_ed25519_signature,
};
pub use search::{GlobalSearchProvider, SearchHub};
pub use skills::{
    BuiltinSkillTemplate, MAX_SKILL_MARKDOWN_BYTES, SkillStore, builtin_memory_policy_templates,
    resolve_builtin_memory_policy_skill, resolve_space_skill_markdown, scan_skill_markdown,
};
pub use tools::{BoxFuture, ToolAccessLevel, ToolHandler, ToolRegistry, ToolScopeCeiling};
pub use uri::FdbUri;
pub use wasm_host::{WasmLimits, WasmSandbox};
pub use wire::{
    MAX_WIRE_FRAME_BYTES, WIRE_JSONRPC_VERSION, WIRE_MAX_EVENT_DEPTH, WireChannelAck,
    WireChannelCardActionParams, WireChannelInboundParams, WireChannelOutboundParams, WireFrame,
    WireHttpInvokeParams, WireHttpInvokeResult, WireHub, WirePluginInfo, WireRegisterParams,
    WireRpcCancelParams, WireRpcError, WireToolInvokeParams, WireToolResultParams,
};

/// Optional lifecycle hook invoked in LIFO order when a Space is deleted so L3 modules can
/// cleanly release associated external resources (blobs, caches, etc.).
pub trait SpaceDeleteHook: Send + Sync {
    /// Stable module identifier owning this hook.
    fn module_id(&self) -> &'static str;

    /// Invoked before/during space deletion to clean up module-owned assets.
    fn on_space_delete<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
    ) -> BoxFuture<'a, Result<(), AppError>>;
}

/// L2 module registry managing pluggable L3 business modules, LIFO shutdown hooks,
/// and optional `SpaceDeleteHook` cascade hooks.
#[derive(Default)]
pub struct ModuleRegistry {
    modules: Vec<Box<dyn FdbModule>>,
    space_delete_hooks: Vec<Arc<dyn SpaceDeleteHook>>,
}

impl ModuleRegistry {
    #[must_use]
    pub fn new() -> Self {
        Self {
            modules: Vec::new(),
            space_delete_hooks: Vec::new(),
        }
    }

    /// Registers a module, rejecting duplicate module IDs.
    pub fn register(&mut self, module: Box<dyn FdbModule>) -> Result<(), AppError> {
        let meta = module.meta();
        if self
            .modules
            .iter()
            .any(|existing| existing.meta().id == meta.id)
        {
            return Err(AppError::Conflict(format!(
                "module '{}' is already registered",
                meta.id
            )));
        }
        tracing::debug!(
            module_id = meta.id,
            version = meta.version,
            "registered module"
        );
        self.modules.push(module);
        Ok(())
    }

    /// Registers an optional [`SpaceDeleteHook`], rejecting duplicate module IDs.
    pub fn register_space_delete_hook(
        &mut self,
        hook: Arc<dyn SpaceDeleteHook>,
    ) -> Result<(), AppError> {
        let module_id = hook.module_id();
        if self
            .space_delete_hooks
            .iter()
            .any(|existing| existing.module_id() == module_id)
        {
            return Err(AppError::Conflict(format!(
                "space delete hook for module '{module_id}' is already registered"
            )));
        }
        self.space_delete_hooks.push(hook);
        Ok(())
    }

    /// Executes all registered [`SpaceDeleteHook`]s in reverse (LIFO) registration order.
    pub async fn run_space_delete_hooks_lifo(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<&'static str>, AppError> {
        let mut executed = Vec::with_capacity(self.space_delete_hooks.len());
        for hook in self.space_delete_hooks.iter().rev() {
            let module_id = hook.module_id();
            hook.on_space_delete(principal, space_id).await?;
            tracing::debug!(module_id, %space_id, "space delete hook complete");
            executed.push(module_id);
        }
        Ok(executed)
    }

    /// Returns metadata for all registered modules in registration order.
    #[must_use]
    pub fn list(&self) -> Vec<ModuleMeta> {
        self.modules.iter().map(|m| m.meta()).collect()
    }

    /// Cancels the shared shutdown token and tears down modules in reverse (LIFO) order.
    pub fn shutdown_lifo(&self, token: &CancellationToken) -> Result<Vec<&'static str>, AppError> {
        if !token.is_cancelled() {
            token.cancel();
        }
        let mut shut_down = Vec::with_capacity(self.modules.len());
        for module in self.modules.iter().rev() {
            let meta = module.meta();
            module.on_shutdown()?;
            tracing::debug!(module_id = meta.id, "module shutdown complete");
            shut_down.push(meta.id);
        }
        Ok(shut_down)
    }
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::str::FromStr;
    use std::sync::{Arc, Mutex};
    use std::task::{Context, Poll, Wake, Waker};

    use fdbase_proto::serde_json::json;
    use fdbase_proto::sync::LockExt;
    use fdbase_proto::{
        GlobalSearchHit, OrgId, Principal, Role, SessionId, SpaceId, ToolDescriptor,
        ToolExecutionOutput, ToolRiskLevel, UserId,
    };

    use super::*;

    struct ThreadWaker(std::thread::Thread);

    impl Wake for ThreadWaker {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }

    fn block_on<F: Future>(future: F) -> F::Output {
        let mut future = std::pin::pin!(future);
        let waker = Waker::from(Arc::new(ThreadWaker(std::thread::current())));
        let mut cx = Context::from_waker(&waker);
        loop {
            match future.as_mut().poll(&mut cx) {
                Poll::Ready(output) => return output,
                Poll::Pending => std::thread::park(),
            }
        }
    }

    fn test_principal() -> Principal {
        Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role: Role::Owner,
            email: "owner@fdbase.local".to_string(),
            display_name: "Owner".to_string(),
            session_id: SessionId::new(),
        }
    }

    struct TestModule {
        id: &'static str,
        log: Arc<Mutex<Vec<&'static str>>>,
    }

    impl FdbModule for TestModule {
        fn meta(&self) -> ModuleMeta {
            ModuleMeta {
                id: self.id,
                name: self.id,
                version: "0.1.0",
            }
        }

        fn on_shutdown(&self) -> Result<(), AppError> {
            let mut guard = self.log.locked();
            guard.push(self.id);
            Ok(())
        }
    }

    struct TestSpaceDeleteHook {
        id: &'static str,
        log: Arc<Mutex<Vec<&'static str>>>,
    }

    impl SpaceDeleteHook for TestSpaceDeleteHook {
        fn module_id(&self) -> &'static str {
            self.id
        }

        fn on_space_delete<'a>(
            &'a self,
            _principal: &'a Principal,
            _space_id: SpaceId,
        ) -> BoxFuture<'a, Result<(), AppError>> {
            let log = Arc::clone(&self.log);
            let id = self.id;
            Box::pin(async move {
                let mut guard = log.locked();
                guard.push(id);
                Ok(())
            })
        }
    }

    #[test]
    fn registers_and_shuts_down_in_lifo_order() -> Result<(), Box<dyn std::error::Error>> {
        let log = Arc::new(Mutex::new(Vec::new()));
        let mut registry = ModuleRegistry::new();

        registry.register(Box::new(TestModule {
            id: "alpha",
            log: Arc::clone(&log),
        }))?;
        registry.register(Box::new(TestModule {
            id: "beta",
            log: Arc::clone(&log),
        }))?;

        let dup = registry.register(Box::new(TestModule {
            id: "alpha",
            log: Arc::clone(&log),
        }));
        assert!(dup.is_err());

        let token = CancellationToken::new();
        let order = registry.shutdown_lifo(&token)?;
        assert!(token.is_cancelled());
        assert_eq!(order, vec!["beta", "alpha"]);

        let recorded = log.locked().clone();
        assert_eq!(recorded, vec!["beta", "alpha"]);
        Ok(())
    }

    #[test]
    fn runs_space_delete_hooks_in_lifo_order() -> Result<(), Box<dyn std::error::Error>> {
        let log = Arc::new(Mutex::new(Vec::new()));
        let mut registry = ModuleRegistry::new();

        registry.register_space_delete_hook(Arc::new(TestSpaceDeleteHook {
            id: "kb",
            log: Arc::clone(&log),
        }))?;
        registry.register_space_delete_hook(Arc::new(TestSpaceDeleteHook {
            id: "tables",
            log: Arc::clone(&log),
        }))?;
        assert!(
            registry
                .register_space_delete_hook(Arc::new(TestSpaceDeleteHook {
                    id: "kb",
                    log: Arc::clone(&log),
                }))
                .is_err()
        );

        let principal = test_principal();
        let order = block_on(registry.run_space_delete_hooks_lifo(&principal, SpaceId::new()))?;
        assert_eq!(order, vec!["tables", "kb"]);
        Ok(())
    }

    #[test]
    fn fdb_uri_parse_format_and_reject_invalid_cases() -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let uri = FdbUri::new(space_id, "kb", "doc", "doc-123", None)?;
        let formatted = uri.to_string();
        assert_eq!(formatted, format!("fdb://{space_id}/kb/doc/doc-123"));
        assert_eq!(FdbUri::parse(&formatted)?, uri);

        let with_anchor = FdbUri::new(
            space_id,
            "tables",
            "record",
            "rec_42",
            Some("section-2".to_string()),
        )?;
        let anchor_str = with_anchor.to_string();
        assert_eq!(
            anchor_str,
            format!("fdb://{space_id}/tables/record/rec_42#section-2")
        );
        assert_eq!(FdbUri::from_str(&anchor_str)?, with_anchor);

        // Invalid cases
        assert!(FdbUri::parse("badscheme://space/kb/doc/1").is_err());
        assert!(FdbUri::parse("fdb://not-a-uuid/kb/doc/1").is_err());
        assert!(FdbUri::parse(&format!("fdb://{space_id}/kb/doc")).is_err());
        assert!(FdbUri::parse(&format!("fdb://{space_id}/kb/doc/1/extra")).is_err());
        assert!(FdbUri::parse(&format!("fdb://{space_id}/KB/doc/1")).is_err());
        assert!(FdbUri::parse(&format!("fdb://{space_id}/kb/doc/1#")).is_err());
        assert!(FdbUri::parse(&format!("fdb://{space_id}/kb/doc/has space")).is_err());
        assert!(FdbUri::parse(&format!("fdb://{space_id}/kb/doc/1#bad#anchor")).is_err());
        Ok(())
    }

    struct DummyTool {
        name: &'static str,
        risk: ToolRiskLevel,
    }

    impl ToolHandler for DummyTool {
        fn descriptor(&self) -> ToolDescriptor {
            ToolDescriptor {
                name: self.name.to_string(),
                module_id: "test".to_string(),
                description: format!("Dummy {}", self.name),
                risk_level: self.risk,
                parameters_schema: json!({"type": "object"}),
            }
        }

        fn execute<'a>(
            &'a self,
            _principal: &'a Principal,
            space_id: SpaceId,
            args: fdbase_proto::serde_json::Value,
        ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
            let name = self.name.to_string();
            Box::pin(async move {
                Ok(ToolExecutionOutput {
                    tool_name: name,
                    ok: true,
                    summary: format!("ran in {space_id}"),
                    result_json: args,
                })
            })
        }
    }

    #[test]
    fn tool_registry_enforces_read_only_and_uniqueness() -> Result<(), Box<dyn std::error::Error>> {
        let registry = ToolRegistry::new();
        registry.register(Arc::new(DummyTool {
            name: "read_tool",
            risk: ToolRiskLevel::ReadOnly,
        }))?;
        registry.register(Arc::new(DummyTool {
            name: "write_tool",
            risk: ToolRiskLevel::WriteRequiresApproval,
        }))?;

        // Duplicate rejected
        assert!(matches!(
            registry.register(Arc::new(DummyTool {
                name: "read_tool",
                risk: ToolRiskLevel::ReadOnly,
            })),
            Err(AppError::Conflict(_))
        ));

        let descriptors = registry.list_descriptors();
        assert_eq!(descriptors.len(), 2);
        assert_eq!(descriptors[0].name, "read_tool");
        assert_eq!(descriptors[1].name, "write_tool");
        assert!(registry.get("read_tool").is_some());
        assert!(registry.get("missing").is_none());

        let principal = test_principal();
        let space_id = SpaceId::new();

        let out = block_on(registry.execute_read_only(
            "read_tool",
            &principal,
            space_id,
            json!({"q": "rust"}),
        ))?;
        assert!(out.ok);
        assert_eq!(out.result_json, json!({"q": "rust"}));

        // Write tool cannot be executed via execute_read_only
        let blocked = block_on(registry.execute_read_only(
            "write_tool",
            &principal,
            space_id,
            json!({"x": 1}),
        ));
        assert!(matches!(blocked, Err(AppError::Forbidden(_))));

        // Write tool succeeds via execute_approved
        let approved_out = block_on(registry.execute_approved(
            "write_tool",
            &principal,
            space_id,
            json!({"x": 1}),
        ))?;
        assert!(approved_out.ok);
        assert_eq!(approved_out.result_json, json!({"x": 1}));
        Ok(())
    }

    struct DummySearchProvider {
        module: &'static str,
        hits: Vec<GlobalSearchHit>,
    }

    impl GlobalSearchProvider for DummySearchProvider {
        fn module_id(&self) -> &'static str {
            self.module
        }

        fn search<'a>(
            &'a self,
            _principal: &'a Principal,
            _space_id: Option<SpaceId>,
            query: &'a str,
            _limit: i64,
        ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
            let needle = query.to_lowercase();
            let matched: Vec<GlobalSearchHit> = self
                .hits
                .iter()
                .filter(|h| h.title.to_lowercase().contains(&needle))
                .cloned()
                .collect();
            Box::pin(async move { Ok(matched) })
        }
    }

    #[test]
    fn search_hub_aggregates_and_limits_hits() -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let hub = SearchHub::new();

        hub.register(Arc::new(DummySearchProvider {
            module: "kb",
            hits: vec![GlobalSearchHit {
                uri: FdbUri::new(space_id, "kb", "doc", "d1", None)?.to_string(),
                module_id: "kb".to_string(),
                kind: "doc".to_string(),
                id: "d1".to_string(),
                space_id,
                title: "Rust Architecture".to_string(),
                snippet: "Microkernel overview".to_string(),
            }],
        }))?;
        hub.register(Arc::new(DummySearchProvider {
            module: "tables",
            hits: vec![GlobalSearchHit {
                uri: FdbUri::new(space_id, "tables", "table", "t1", None)?.to_string(),
                module_id: "tables".to_string(),
                kind: "table".to_string(),
                id: "t1".to_string(),
                space_id,
                title: "Rust Roadmap".to_string(),
                snippet: "Q4 table".to_string(),
            }],
        }))?;

        assert!(matches!(
            hub.register(Arc::new(DummySearchProvider {
                module: "kb",
                hits: Vec::new(),
            })),
            Err(AppError::Conflict(_))
        ));

        let principal = test_principal();
        let resp = block_on(hub.search(&principal, Some(space_id), "rust", 10))?;
        assert_eq!(resp.query, "rust");
        assert_eq!(resp.hits.len(), 2);

        let limited = block_on(hub.search(&principal, Some(space_id), "rust", 1))?;
        assert_eq!(limited.hits.len(), 1);

        let empty = block_on(hub.search(&principal, None, "   ", 10))?;
        assert!(empty.hits.is_empty());
        Ok(())
    }

    #[test]
    fn search_hub_filtered_skips_disabled_modules() -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let hub = SearchHub::new();

        hub.register(Arc::new(DummySearchProvider {
            module: "kb",
            hits: vec![GlobalSearchHit {
                uri: FdbUri::new(space_id, "kb", "doc", "d1", None)?.to_string(),
                module_id: "kb".to_string(),
                kind: "doc".to_string(),
                id: "d1".to_string(),
                space_id,
                title: "Rust Architecture".to_string(),
                snippet: "Microkernel overview".to_string(),
            }],
        }))?;
        hub.register(Arc::new(DummySearchProvider {
            module: "tables",
            hits: vec![GlobalSearchHit {
                uri: FdbUri::new(space_id, "tables", "table", "t1", None)?.to_string(),
                module_id: "tables".to_string(),
                kind: "table".to_string(),
                id: "t1".to_string(),
                space_id,
                title: "Rust Roadmap".to_string(),
                snippet: "Q4 table".to_string(),
            }],
        }))?;

        let principal = test_principal();
        let kb_only =
            block_on(hub.search_filtered(&principal, Some(space_id), "rust", 10, |m| m == "kb"))?;
        assert_eq!(kb_only.hits.len(), 1);
        assert_eq!(kb_only.hits[0].module_id, "kb");

        let none_enabled =
            block_on(hub.search_filtered(&principal, Some(space_id), "rust", 10, |_| false))?;
        assert!(none_enabled.hits.is_empty());
        Ok(())
    }
}
