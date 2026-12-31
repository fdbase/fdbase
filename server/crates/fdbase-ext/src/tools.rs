//! Thread-safe L2 agent tool registry and handler trait.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, RwLock};

use fdbase_proto::serde_json::Value;
use fdbase_proto::{
    AppError, Principal, Role, SpaceId, SpaceRole, ToolDescriptor, ToolExecutionOutput,
    ToolRiskLevel,
};
use serde::{Deserialize, Serialize};

/// Object-safe heap-allocated future alias for async extension traits.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Ordered tool permission ceiling level (`Deny < Read < Ask < Allow`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolAccessLevel {
    Deny = 0,
    Read = 1,
    Ask = 2,
    Allow = 3,
}

impl ToolAccessLevel {
    /// Maps a space membership role to its maximum tool access ceiling.
    ///
    /// Write operations for `Editor` and `Admin` still require explicit HITL approval (`Ask`),
    /// never silently escalating to `Allow`.
    #[must_use]
    pub const fn from_space_role(role: SpaceRole) -> Self {
        match role {
            SpaceRole::Viewer => Self::Read,
            SpaceRole::Editor | SpaceRole::Admin => Self::Ask,
        }
    }

    /// Maps an organization role to its maximum tool access ceiling.
    ///
    /// Write operations still require explicit HITL approval (`Ask`).
    #[must_use]
    pub const fn from_org_role(role: Role) -> Self {
        match role {
            Role::Member | Role::Admin | Role::Owner => Self::Ask,
        }
    }
}

/// Composed tool execution ceiling combining plugin enablement, caller role, and token scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ToolScopeCeiling {
    pub plugin_enabled: bool,
    pub caller_role: ToolAccessLevel,
    pub token_ceiling: ToolAccessLevel,
}

impl ToolScopeCeiling {
    /// Creates a new [`ToolScopeCeiling`].
    #[must_use]
    pub const fn new(
        plugin_enabled: bool,
        caller_role: ToolAccessLevel,
        token_ceiling: ToolAccessLevel,
    ) -> Self {
        Self {
            plugin_enabled,
            caller_role,
            token_ceiling,
        }
    }

    /// Computes the effective access ceiling:
    /// `min(if plugin_enabled { Allow } else { Deny }, caller_role, token_ceiling)`.
    #[must_use]
    pub fn effective(&self) -> ToolAccessLevel {
        let plugin_level = if self.plugin_enabled {
            ToolAccessLevel::Allow
        } else {
            ToolAccessLevel::Deny
        };
        plugin_level.min(self.caller_role).min(self.token_ceiling)
    }

    /// Authorizes execution of `descriptor` under this ceiling and HITL approval flag.
    pub fn authorize(&self, descriptor: &ToolDescriptor, approved: bool) -> Result<(), AppError> {
        if !self.plugin_enabled {
            return Err(AppError::NotFound(format!(
                "plugin_disabled: module '{}' is disabled for this context",
                descriptor.module_id
            )));
        }
        let effective = self.effective();
        if effective == ToolAccessLevel::Deny {
            return Err(AppError::Forbidden(format!(
                "mode_escalation_denied: tool '{}' is denied by scope ceiling",
                descriptor.name
            )));
        }
        if descriptor.risk_level == ToolRiskLevel::WriteRequiresApproval {
            if effective < ToolAccessLevel::Ask {
                return Err(AppError::Forbidden(format!(
                    "mode_escalation_denied: write tool '{}' exceeds read-only scope ceiling",
                    descriptor.name
                )));
            }
            if effective == ToolAccessLevel::Ask && !approved {
                return Err(AppError::Forbidden(format!(
                    "tool '{}' requires HITL approval before execution",
                    descriptor.name
                )));
            }
        }
        Ok(())
    }
}

/// Pluggable agent tool contract implemented by server-wired module adapters.
pub trait ToolHandler: Send + Sync {
    /// Returns the static tool descriptor including risk level and JSON parameter schema.
    fn descriptor(&self) -> ToolDescriptor;

    /// Executes the tool strictly scoped to `(principal.org_id, space_id)`.
    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>>;
}

/// Thread-safe registry of agent tools enforcing read-only vs. HITL-approved execution boundaries.
#[derive(Default)]
pub struct ToolRegistry {
    handlers: RwLock<HashMap<String, Arc<dyn ToolHandler>>>,
}

impl std::fmt::Debug for ToolRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.handlers.read().map(|g| g.len()).unwrap_or(0);
        f.debug_struct("ToolRegistry")
            .field("tool_count", &count)
            .finish()
    }
}

impl ToolRegistry {
    /// Creates an empty [`ToolRegistry`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            handlers: RwLock::new(HashMap::new()),
        }
    }

    /// Registers a tool handler, rejecting empty or duplicate tool names.
    pub fn register(&self, handler: Arc<dyn ToolHandler>) -> Result<(), AppError> {
        let descriptor = handler.descriptor();
        let name = descriptor.name.trim();
        if name.is_empty() {
            return Err(AppError::BadRequest(
                "tool descriptor name must not be empty".into(),
            ));
        }

        let mut guard = self
            .handlers
            .write()
            .map_err(|_| AppError::Internal("tool registry lock poisoned".into()))?;
        if guard.contains_key(name) {
            return Err(AppError::Conflict(format!(
                "tool '{name}' is already registered"
            )));
        }
        tracing::debug!(
            tool_name = name,
            module_id = descriptor.module_id,
            risk_level = %descriptor.risk_level,
            "registered agent tool"
        );
        guard.insert(name.to_string(), handler);
        Ok(())
    }

    /// Returns all registered tool descriptors sorted deterministically by tool name.
    #[must_use]
    pub fn list_descriptors(&self) -> Vec<ToolDescriptor> {
        self.list_descriptors_filtered(|_| true)
    }

    /// Returns registered tool descriptors whose `module_id` satisfies `allow_module`,
    /// sorted deterministically by tool name.
    #[must_use]
    pub fn list_descriptors_filtered<F>(&self, allow_module: F) -> Vec<ToolDescriptor>
    where
        F: Fn(&str) -> bool,
    {
        let Ok(guard) = self.handlers.read() else {
            return Vec::new();
        };
        let mut descriptors: Vec<ToolDescriptor> = guard
            .values()
            .map(|h| h.descriptor())
            .filter(|d| allow_module(&d.module_id))
            .collect();
        descriptors.sort_by(|a, b| a.name.cmp(&b.name));
        descriptors
    }

    /// Looks up a registered tool handler by name.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<Arc<dyn ToolHandler>> {
        let guard = self.handlers.read().ok()?;
        guard.get(name).cloned()
    }

    /// Unregisters a single tool handler by exact name. Returns `true` if removed.
    #[must_use]
    pub fn unregister(&self, name: &str) -> bool {
        let Ok(mut guard) = self.handlers.write() else {
            return false;
        };
        let removed = guard.remove(name).is_some();
        if removed {
            tracing::debug!(tool_name = name, "unregistered agent tool");
        }
        removed
    }

    /// Unregisters all tool handlers whose `descriptor().module_id == module_id`.
    /// Returns the deterministically sorted list of removed tool names.
    #[must_use]
    pub fn unregister_by_module(&self, module_id: &str) -> Vec<String> {
        let Ok(mut guard) = self.handlers.write() else {
            return Vec::new();
        };
        let mut removed: Vec<String> = guard
            .iter()
            .filter(|(_, handler)| handler.descriptor().module_id == module_id)
            .map(|(name, _)| name.clone())
            .collect();
        removed.sort();
        for name in &removed {
            guard.remove(name);
            tracing::debug!(tool_name = name, module_id, "unregistered module tool");
        }
        removed
    }

    /// Executes a `ReadOnly` tool inline. Rejects `WriteRequiresApproval` tools with
    /// `AppError::Forbidden` so write operations can never bypass HITL approval.
    pub async fn execute_read_only(
        &self,
        tool_name: &str,
        principal: &Principal,
        space_id: SpaceId,
        args: Value,
    ) -> Result<ToolExecutionOutput, AppError> {
        let handler = self
            .get(tool_name)
            .ok_or_else(|| AppError::NotFound(format!("tool '{tool_name}' not found")))?;
        let descriptor = handler.descriptor();
        if descriptor.risk_level != ToolRiskLevel::ReadOnly {
            return Err(AppError::Forbidden(format!(
                "tool '{tool_name}' requires HITL approval before execution"
            )));
        }
        handler.execute(principal, space_id, args).await
    }

    /// Executes any registered tool (including `WriteRequiresApproval` tools) after an explicit
    /// HITL approval decision has been recorded.
    pub async fn execute_approved(
        &self,
        tool_name: &str,
        principal: &Principal,
        space_id: SpaceId,
        args: Value,
    ) -> Result<ToolExecutionOutput, AppError> {
        let handler = self
            .get(tool_name)
            .ok_or_else(|| AppError::NotFound(format!("tool '{tool_name}' not found")))?;
        handler.execute(principal, space_id, args).await
    }

    /// Executes a registered tool after verifying `ceiling.authorize(&descriptor, approved)`.
    pub async fn execute_with_ceiling(
        &self,
        tool_name: &str,
        principal: &Principal,
        space_id: SpaceId,
        args: Value,
        ceiling: ToolScopeCeiling,
        approved: bool,
    ) -> Result<ToolExecutionOutput, AppError> {
        let handler = self
            .get(tool_name)
            .ok_or_else(|| AppError::NotFound(format!("tool '{tool_name}' not found")))?;
        let descriptor = handler.descriptor();
        ceiling.authorize(&descriptor, approved)?;
        handler.execute(principal, space_id, args).await
    }
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::sync::Arc;
    use std::task::{Context, Poll, Wake, Waker};

    use fdbase_proto::serde_json::json;
    use fdbase_proto::{OrgId, SessionId, UserId};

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

    struct ModuleTool {
        name: &'static str,
        module_id: &'static str,
        risk: ToolRiskLevel,
    }

    impl ToolHandler for ModuleTool {
        fn descriptor(&self) -> ToolDescriptor {
            ToolDescriptor {
                name: self.name.to_string(),
                module_id: self.module_id.to_string(),
                description: format!("Tool {}", self.name),
                risk_level: self.risk,
                parameters_schema: json!({"type": "object"}),
            }
        }

        fn execute<'a>(
            &'a self,
            _principal: &'a Principal,
            space_id: SpaceId,
            args: Value,
        ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
            let name = self.name.to_string();
            Box::pin(async move {
                Ok(ToolExecutionOutput {
                    tool_name: name,
                    ok: true,
                    summary: format!("executed in {space_id}"),
                    result_json: args,
                })
            })
        }
    }

    #[test]
    fn access_level_ordering_and_role_mappings() -> Result<(), Box<dyn std::error::Error>> {
        assert!(ToolAccessLevel::Deny < ToolAccessLevel::Read);
        assert!(ToolAccessLevel::Read < ToolAccessLevel::Ask);
        assert!(ToolAccessLevel::Ask < ToolAccessLevel::Allow);

        assert_eq!(
            ToolAccessLevel::from_space_role(SpaceRole::Viewer),
            ToolAccessLevel::Read
        );
        assert_eq!(
            ToolAccessLevel::from_space_role(SpaceRole::Editor),
            ToolAccessLevel::Ask
        );
        assert_eq!(
            ToolAccessLevel::from_space_role(SpaceRole::Admin),
            ToolAccessLevel::Ask
        );
        assert_eq!(
            ToolAccessLevel::from_org_role(Role::Member),
            ToolAccessLevel::Ask
        );
        assert_eq!(
            ToolAccessLevel::from_org_role(Role::Admin),
            ToolAccessLevel::Ask
        );
        assert_eq!(
            ToolAccessLevel::from_org_role(Role::Owner),
            ToolAccessLevel::Ask
        );

        for (level, expected) in [
            (ToolAccessLevel::Deny, "\"deny\""),
            (ToolAccessLevel::Read, "\"read\""),
            (ToolAccessLevel::Ask, "\"ask\""),
            (ToolAccessLevel::Allow, "\"allow\""),
        ] {
            let encoded = serde_json::to_string(&level)?;
            assert_eq!(encoded, expected);
            let decoded: ToolAccessLevel = serde_json::from_str(&encoded)?;
            assert_eq!(decoded, level);
        }
        Ok(())
    }

    #[test]
    fn scope_ceiling_effective_min_all_combinations() {
        let levels = [
            ToolAccessLevel::Deny,
            ToolAccessLevel::Read,
            ToolAccessLevel::Ask,
            ToolAccessLevel::Allow,
        ];
        for plugin_enabled in [false, true] {
            for &caller_role in &levels {
                for &token_ceiling in &levels {
                    let ceiling = ToolScopeCeiling::new(plugin_enabled, caller_role, token_ceiling);
                    let expected = if !plugin_enabled {
                        ToolAccessLevel::Deny
                    } else {
                        caller_role.min(token_ceiling)
                    };
                    assert_eq!(ceiling.effective(), expected);
                }
            }
        }
    }

    #[test]
    fn scope_ceiling_authorize_enforces_plugin_and_escalation_rules() {
        let read_desc = ToolDescriptor {
            name: "kb.search".to_string(),
            module_id: "kb".to_string(),
            description: "Search KB".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({}),
        };
        let write_desc = ToolDescriptor {
            name: "kb.create_doc".to_string(),
            module_id: "kb".to_string(),
            description: "Create KB doc".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({}),
        };

        // Disabled plugin -> NotFound(plugin_disabled) even with Allow + approved
        let disabled = ToolScopeCeiling::new(false, ToolAccessLevel::Allow, ToolAccessLevel::Allow);
        for desc in [&read_desc, &write_desc] {
            for approved in [false, true] {
                let err = disabled.authorize(desc, approved).err();
                assert!(matches!(
                    err,
                    Some(AppError::NotFound(ref msg)) if msg.contains("plugin_disabled")
                ));
            }
        }

        // Deny ceiling -> Forbidden(mode_escalation_denied)
        let denied_by_token =
            ToolScopeCeiling::new(true, ToolAccessLevel::Allow, ToolAccessLevel::Deny);
        assert!(matches!(
            denied_by_token.authorize(&read_desc, true),
            Err(AppError::Forbidden(ref msg)) if msg.contains("mode_escalation_denied")
        ));
        let denied_by_role =
            ToolScopeCeiling::new(true, ToolAccessLevel::Deny, ToolAccessLevel::Allow);
        assert!(matches!(
            denied_by_role.authorize(&write_desc, true),
            Err(AppError::Forbidden(ref msg)) if msg.contains("mode_escalation_denied")
        ));

        // token_ceiling == Read calling write tool -> Forbidden(mode_escalation_denied)
        // whether approved is false or true
        let read_token = ToolScopeCeiling::new(true, ToolAccessLevel::Ask, ToolAccessLevel::Read);
        assert!(read_token.authorize(&read_desc, false).is_ok());
        for approved in [false, true] {
            assert!(matches!(
                read_token.authorize(&write_desc, approved),
                Err(AppError::Forbidden(ref msg)) if msg.contains("mode_escalation_denied")
            ));
        }

        // caller_role == Read calling write tool -> Forbidden(mode_escalation_denied)
        // whether approved is false or true
        let read_role = ToolScopeCeiling::new(true, ToolAccessLevel::Read, ToolAccessLevel::Allow);
        assert!(read_role.authorize(&read_desc, false).is_ok());
        for approved in [false, true] {
            assert!(matches!(
                read_role.authorize(&write_desc, approved),
                Err(AppError::Forbidden(ref msg)) if msg.contains("mode_escalation_denied")
            ));
        }

        // Ask + !approved -> Forbidden requiring HITL approval; Ask + approved -> Ok
        let ask_ceiling = ToolScopeCeiling::new(true, ToolAccessLevel::Ask, ToolAccessLevel::Allow);
        assert!(ask_ceiling.authorize(&read_desc, false).is_ok());
        assert!(matches!(
            ask_ceiling.authorize(&write_desc, false),
            Err(AppError::Forbidden(ref msg)) if msg.contains("requires HITL approval")
        ));
        assert!(ask_ceiling.authorize(&write_desc, true).is_ok());

        // Allow + !approved -> Ok
        let allow_ceiling =
            ToolScopeCeiling::new(true, ToolAccessLevel::Allow, ToolAccessLevel::Allow);
        assert!(allow_ceiling.authorize(&write_desc, false).is_ok());
    }

    #[test]
    fn registry_filters_descriptors_and_executes_with_ceiling()
    -> Result<(), Box<dyn std::error::Error>> {
        let registry = ToolRegistry::new();
        registry.register(Arc::new(ModuleTool {
            name: "tables.create_row",
            module_id: "tables",
            risk: ToolRiskLevel::WriteRequiresApproval,
        }))?;
        registry.register(Arc::new(ModuleTool {
            name: "kb.search",
            module_id: "kb",
            risk: ToolRiskLevel::ReadOnly,
        }))?;
        registry.register(Arc::new(ModuleTool {
            name: "chat.send",
            module_id: "chat",
            risk: ToolRiskLevel::WriteRequiresApproval,
        }))?;

        let enabled_only = registry.list_descriptors_filtered(|m| m != "tables");
        let names: Vec<&str> = enabled_only.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, vec!["chat.send", "kb.search"]);

        let principal = test_principal();
        let space_id = SpaceId::new();

        // Disabled plugin blocked via execute_with_ceiling
        let disabled = ToolScopeCeiling::new(false, ToolAccessLevel::Ask, ToolAccessLevel::Allow);
        let disabled_res = block_on(registry.execute_with_ceiling(
            "kb.search",
            &principal,
            space_id,
            json!({"q": "test"}),
            disabled,
            true,
        ));
        assert!(matches!(
            disabled_res,
            Err(AppError::NotFound(ref msg)) if msg.contains("plugin_disabled")
        ));

        // Read-only token cannot escalate write tool even with approved=true
        let read_only = ToolScopeCeiling::new(true, ToolAccessLevel::Ask, ToolAccessLevel::Read);
        let esc_res = block_on(registry.execute_with_ceiling(
            "tables.create_row",
            &principal,
            space_id,
            json!({"row": 1}),
            read_only,
            true,
        ));
        assert!(matches!(
            esc_res,
            Err(AppError::Forbidden(ref msg)) if msg.contains("mode_escalation_denied")
        ));

        // Ask ceiling blocks unapproved write tool and allows approved write tool
        let ask = ToolScopeCeiling::new(true, ToolAccessLevel::Ask, ToolAccessLevel::Ask);
        let unapproved = block_on(registry.execute_with_ceiling(
            "tables.create_row",
            &principal,
            space_id,
            json!({"row": 1}),
            ask,
            false,
        ));
        assert!(matches!(unapproved, Err(AppError::Forbidden(_))));

        let approved = block_on(registry.execute_with_ceiling(
            "tables.create_row",
            &principal,
            space_id,
            json!({"row": 1}),
            ask,
            true,
        ))?;
        assert!(approved.ok);
        assert_eq!(approved.tool_name, "tables.create_row");
        assert_eq!(approved.result_json, json!({"row": 1}));

        // Unknown tool -> NotFound
        let missing = block_on(registry.execute_with_ceiling(
            "nonexistent",
            &principal,
            space_id,
            json!({}),
            ask,
            true,
        ));
        assert!(matches!(missing, Err(AppError::NotFound(_))));
        Ok(())
    }
}
