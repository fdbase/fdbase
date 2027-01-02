//! Obsidian-style Core Plugin switch registry backed by PostgreSQL 17 (`plugin_states`) with
//! ADR-0008 two-layer parent-child cascade semantics.
//!
//! Disabling a plugin suppresses its routes, global search hits, and agent tools immediately
//! without deleting or mutating any underlying business data. Disabling a top-level parent
//! container (`core.workspace` or `core.chat` / `core.agent`) cascades `effective_enabled = false`
//! to all of its child plugins while preserving each child's own `self_enabled` state in
//! `plugin_states`.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_AGENT_HARNESS, CORE_PLUGIN_BOTS, CORE_PLUGIN_CALENDAR, CORE_PLUGIN_CHAT,
    CORE_PLUGIN_MEETINGS, CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKFLOWS, CORE_PLUGIN_WORKSPACE,
    PluginListResponse, PluginSummary, UpdatePluginStateRequest, core_plugin_aliases,
    normalize_core_plugin_id, plugin_id_for_module,
};
use fdbase_proto::{AppError, OrgId, Principal, Role, SpaceId, SpaceRole};
use serde_json::json;
use sqlx::Row;

use crate::audit::AuditService;
use crate::spaces::SpaceService;

#[path = "plugins_ext.rs"]
mod plugins_ext;

use plugins_ext::{build_extension_summary, eval_parent_enabled};

struct CorePluginSpec {
    id: &'static str,
    module_id: &'static str,
    parent_id: Option<&'static str>,
    name: &'static str,
    description: &'static str,
    category: &'static str,
    default_enabled: bool,
}

const CORE_PLUGINS: &[CorePluginSpec] = &[
    CorePluginSpec {
        id: CORE_PLUGIN_CHAT,
        module_id: "chat",
        parent_id: None,
        name: "统一 AI 中枢",
        description: "统一 AI 对话、置顶总管与 Agent 工具协作",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_BOTS,
        module_id: "bots",
        parent_id: Some(CORE_PLUGIN_CHAT),
        name: "专职 Bot 岗位",
        description: "1+N 专职 Bot 岗位、权限天花板与专属目录预设",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_WORKFLOWS,
        module_id: "workflows",
        parent_id: Some(CORE_PLUGIN_CHAT),
        name: "工作流与自动化",
        description: "自动化触发器、有向无环图编排、持久化检查点与 HITL 审批恢复",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_AGENT_HARNESS,
        module_id: "harness",
        parent_id: Some(CORE_PLUGIN_CHAT),
        name: "本机算力挂载",
        description: "本机算力节点与 CLI Harness（Claude Code / Codex / ACP）及 Worktree 隔离执行",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_WORKSPACE,
        module_id: "workspace",
        parent_id: None,
        name: "知识工作区",
        description: "统一目录树、Markdown 文档与基础文件",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_TABLES,
        module_id: "tables",
        parent_id: Some(CORE_PLUGIN_WORKSPACE),
        name: "多维表格",
        description: "结构化字段定义、记录视图与 CSV 导入导出",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_MEETINGS,
        module_id: "meetings",
        parent_id: Some(CORE_PLUGIN_WORKSPACE),
        name: "会议录音与纪要",
        description: "会议记录、音视频附件存储、结构化摘要与行动项跟进",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_CALENDAR,
        module_id: "calendar",
        parent_id: Some(CORE_PLUGIN_WORKSPACE),
        name: "日程日历",
        description: "团队日历、周期日程、忙闲冲突检测与 ICS 导入导出",
        category: "core",
        default_enabled: true,
    },
];

/// Validates that a `(plugin_id, parent_id)` registry obeys ADR-0008's strict two-layer rule
/// (`depth <= 2`, no grandchildren, no self-parenting, no unknown parents, no duplicate IDs).
pub fn validate_plugin_hierarchy<'a, I>(entries: I) -> Result<(), AppError>
where
    I: IntoIterator<Item = (&'a str, Option<&'a str>)>,
{
    let mut parent_map: HashMap<&'a str, Option<&'a str>> = HashMap::new();
    for (raw_id, raw_parent) in entries {
        let id = normalize_core_plugin_id(raw_id.trim());
        if id.is_empty() {
            return Err(AppError::BadRequest(
                "plugin hierarchy contains blank plugin_id".into(),
            ));
        }
        let parent = raw_parent.map(|p| normalize_core_plugin_id(p.trim()));
        if parent_map.insert(id, parent).is_some() {
            return Err(AppError::BadRequest(format!(
                "duplicate plugin_id '{id}' in plugin hierarchy"
            )));
        }
    }

    for (&id, &parent) in &parent_map {
        let Some(parent_id) = parent else {
            continue;
        };
        if parent_id.is_empty() {
            return Err(AppError::BadRequest(format!(
                "plugin '{id}' has blank parent_id"
            )));
        }
        if parent_id == id {
            return Err(AppError::BadRequest(format!(
                "plugin '{id}' cannot set itself as parent_id"
            )));
        }
        let Some(grandparent) = parent_map.get(parent_id) else {
            return Err(AppError::BadRequest(format!(
                "plugin '{id}' references unknown parent_id '{parent_id}'"
            )));
        };
        if grandparent.is_some() {
            return Err(AppError::BadRequest(format!(
                "plugin '{id}' violates strict two-layer hierarchy (depth <= 2): parent '{parent_id}' is itself a child plugin"
            )));
        }
    }

    Ok(())
}

/// Validates the built-in [`CORE_PLUGINS`] registry at microkernel startup.
pub fn validate_builtin_plugin_hierarchy() -> Result<(), AppError> {
    validate_plugin_hierarchy(CORE_PLUGINS.iter().map(|spec| (spec.id, spec.parent_id)))
}

#[derive(Debug, Clone, Copy)]
struct StoredPluginState {
    enabled: bool,
    updated_at: DateTime<Utc>,
    is_canonical: bool,
}

/// Manages organization defaults and optional per-space overrides for Core Plugins.
#[derive(Debug, Clone)]
pub struct PluginService {
    db: DbPool,
    spaces: SpaceService,
    audit: AuditService,
}

impl PluginService {
    #[must_use]
    pub const fn new(db: DbPool, spaces: SpaceService, audit: AuditService) -> Self {
        Self { db, spaces, audit }
    }

    /// Lists effective Core Plugin states for `principal.org_id` and optional `space_id`.
    pub async fn list_plugins(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
    ) -> Result<PluginListResponse, AppError> {
        if let Some(sid) = space_id {
            self.spaces
                .require_space_access(principal, sid, SpaceRole::Viewer)
                .await?;
        }

        let (org_states, space_states) = self.load_state_maps(principal.org_id, space_id).await?;
        let plugins = evaluate_all_summaries(&org_states, &space_states);

        Ok(PluginListResponse { space_id, plugins })
    }

    /// Updates an organization-level plugin state or per-space override.
    ///
    /// - Accepts canonical IDs (`core.chat`, `core.bots`, `core.workflows`) as well as ADR-0008
    ///   aliases (`core.agent`, `core.agent.bots`, `core.agent.workflows`, `core.agent.harness`).
    /// - `space_id == None`: requires Org `Owner`/`Admin`; `enabled` must be `Some(bool)`.
    /// - `space_id == Some(sid)`: requires Space `Admin`; `enabled == None` deletes the space
    ///   override so the space inherits the organization default.
    /// - Toggling a parent plugin never mutates or deletes its children's rows in `plugin_states`.
    pub async fn update_plugin_state(
        &self,
        principal: &Principal,
        req: UpdatePluginStateRequest,
    ) -> Result<PluginSummary, AppError> {
        let plugin_id = req.plugin_id.trim();
        let (canonical_id, aliases, core_spec, ext_meta) =
            if let Some(spec) = find_core_plugin(plugin_id) {
                (
                    spec.id.to_string(),
                    core_plugin_aliases(spec.id)
                        .iter()
                        .map(|s| (*s).to_string())
                        .collect::<Vec<_>>(),
                    Some(spec),
                    None,
                )
            } else {
                let ext = self
                    .find_installed_extension(plugin_id)
                    .await?
                    .ok_or_else(|| AppError::NotFound(format!("unknown plugin '{plugin_id}'")))?;
                let id = ext.id.clone();
                (id.clone(), vec![id], None, Some(ext))
            };
        let non_canonical_aliases: Vec<&str> = aliases
            .iter()
            .map(String::as_str)
            .filter(|&alias| alias != canonical_id.as_str())
            .collect();

        match (req.space_id, req.enabled) {
            (None, None) => {
                if !matches!(principal.role, Role::Owner | Role::Admin) {
                    return Err(AppError::Forbidden(
                        "organization owner or admin role is required to manage org plugins".into(),
                    ));
                }
                return Err(AppError::BadRequest(
                    "enabled is required for organization-level plugin state".into(),
                ));
            }
            (None, Some(enabled)) => {
                if !matches!(principal.role, Role::Owner | Role::Admin) {
                    return Err(AppError::Forbidden(
                        "organization owner or admin role is required to manage org plugins".into(),
                    ));
                }
                sqlx::query(
                    r#"
                    INSERT INTO plugin_states (org_id, space_id, plugin_id, enabled, updated_by, updated_at)
                    VALUES ($1, NULL, $2, $3, $4, NOW())
                    ON CONFLICT (org_id, plugin_id) WHERE space_id IS NULL
                    DO UPDATE SET
                        enabled = EXCLUDED.enabled,
                        updated_by = EXCLUDED.updated_by,
                        updated_at = NOW()
                    "#,
                )
                .bind(principal.org_id.as_uuid())
                .bind(&canonical_id)
                .bind(enabled)
                .bind(principal.user_id.as_uuid())
                .execute(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed upserting org plugin state: {err}"))
                })?;

                if !non_canonical_aliases.is_empty() {
                    sqlx::query(
                        r#"
                        DELETE FROM plugin_states
                        WHERE org_id = $1 AND space_id IS NULL AND plugin_id = ANY($2)
                        "#,
                    )
                    .bind(principal.org_id.as_uuid())
                    .bind(&non_canonical_aliases)
                    .execute(self.db.pool())
                    .await
                    .map_err(|err| {
                        AppError::Internal(format!("failed cleaning org plugin alias state: {err}"))
                    })?;
                }
            }
            (Some(sid), None) => {
                self.spaces
                    .require_space_access(principal, sid, SpaceRole::Admin)
                    .await?;
                sqlx::query(
                    r#"
                    DELETE FROM plugin_states
                    WHERE org_id = $1 AND space_id = $2 AND plugin_id = ANY($3)
                    "#,
                )
                .bind(principal.org_id.as_uuid())
                .bind(sid.as_uuid())
                .bind(&aliases)
                .execute(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed clearing space plugin override: {err}"))
                })?;
            }
            (Some(sid), Some(enabled)) => {
                self.spaces
                    .require_space_access(principal, sid, SpaceRole::Admin)
                    .await?;
                sqlx::query(
                    r#"
                    INSERT INTO plugin_states (org_id, space_id, plugin_id, enabled, updated_by, updated_at)
                    VALUES ($1, $2, $3, $4, $5, NOW())
                    ON CONFLICT (org_id, space_id, plugin_id) WHERE space_id IS NOT NULL
                    DO UPDATE SET
                        enabled = EXCLUDED.enabled,
                        updated_by = EXCLUDED.updated_by,
                        updated_at = NOW()
                    "#,
                )
                .bind(principal.org_id.as_uuid())
                .bind(sid.as_uuid())
                .bind(&canonical_id)
                .bind(enabled)
                .bind(principal.user_id.as_uuid())
                .execute(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed upserting space plugin state: {err}"))
                })?;

                if !non_canonical_aliases.is_empty() {
                    sqlx::query(
                        r#"
                        DELETE FROM plugin_states
                        WHERE org_id = $1 AND space_id = $2 AND plugin_id = ANY($3)
                        "#,
                    )
                    .bind(principal.org_id.as_uuid())
                    .bind(sid.as_uuid())
                    .bind(&non_canonical_aliases)
                    .execute(self.db.pool())
                    .await
                    .map_err(|err| {
                        AppError::Internal(format!(
                            "failed cleaning space plugin alias state: {err}"
                        ))
                    })?;
                }
            }
        }

        let (org_states, space_states) =
            self.load_state_maps(principal.org_id, req.space_id).await?;
        let summary = if let Some(spec) = core_spec {
            build_summary(spec, &org_states, &space_states)
        } else if let Some(ext) = ext_meta {
            build_extension_summary(ext, &org_states, &space_states)
        } else {
            return Err(AppError::NotFound(format!("unknown plugin '{plugin_id}'")));
        };

        self.audit
            .record(
                principal.org_id,
                req.space_id,
                Some(principal.user_id),
                "plugin.state.updated",
                "plugin",
                Some(&canonical_id),
                json!({
                    "plugin_id": canonical_id,
                    "parent_id": summary.parent_id,
                    "space_id": req.space_id,
                    "requested_enabled": req.enabled,
                    "org_enabled": summary.org_enabled,
                    "space_override": summary.space_override,
                    "self_enabled": summary.self_enabled,
                    "effective_enabled": summary.effective_enabled,
                    "enabled": summary.enabled,
                }),
                None,
            )
            .await?;

        Ok(summary)
    }

    /// Returns `true` when `plugin_id` is one of the built-in Core Plugins.
    #[must_use]
    pub fn is_core_plugin(plugin_id: &str) -> bool {
        find_core_plugin(plugin_id).is_some()
    }

    /// Returns explicit non-core plugin enablement overrides stored in `plugin_states`
    /// for `(org_id, space_id)`, combining org-level defaults with per-space overrides.
    pub async fn explicit_extension_states(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
    ) -> Result<HashMap<String, bool>, AppError> {
        let (org_states, space_states) = self.load_state_maps(org_id, space_id).await?;
        let mut ids: HashSet<&str> = HashSet::new();
        for id in org_states.keys() {
            if find_core_plugin(id).is_none() {
                ids.insert(id.as_str());
            }
        }
        for id in space_states.keys() {
            if find_core_plugin(id).is_none() {
                ids.insert(id.as_str());
            }
        }
        let mut resolved = HashMap::with_capacity(ids.len());
        for id in ids {
            let org_enabled = org_states.get(id).is_none_or(|r| r.enabled);
            let space_enabled = space_states.get(id).is_none_or(|r| r.enabled);
            resolved.insert(id.to_string(), org_enabled && space_enabled);
        }
        Ok(resolved)
    }

    /// Returns whether `plugin_id` (canonical or ADR-0008 alias) is effectively enabled for
    /// `(org_id, space_id)`, applying parent-child cascade (`parent.effective_enabled && self_enabled`).
    ///
    /// Built-in Core Plugins evaluate defaults + org/space overrides; non-core plugins respect
    /// explicit `plugin_states` overrides when present and default to `true` otherwise.
    pub async fn is_plugin_enabled(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
        plugin_id: &str,
    ) -> Result<bool, AppError> {
        let (org_states, space_states) = self.load_state_maps(org_id, space_id).await?;
        if let Some(spec) = find_core_plugin(plugin_id) {
            return Ok(build_summary(spec, &org_states, &space_states).effective_enabled);
        }
        let installed = self.find_installed_extension(plugin_id).await?;
        let (canonical_id, slug_opt, parent_opt) = match installed {
            Some(ext) => (ext.id, Some(ext.slug), ext.parent_plugin),
            None => (plugin_id.to_string(), None, None),
        };
        let lookup_enabled = |map: &HashMap<String, StoredPluginState>| -> bool {
            map.get(&canonical_id)
                .or_else(|| slug_opt.as_deref().and_then(|s| map.get(s)))
                .or_else(|| map.get(plugin_id))
                .is_none_or(|r| r.enabled)
        };
        let self_enabled = lookup_enabled(&org_states) && lookup_enabled(&space_states);
        let parent_enabled = parent_opt
            .as_deref()
            .is_none_or(|parent_id| eval_parent_enabled(parent_id, &org_states, &space_states));
        Ok(parent_enabled && self_enabled)
    }

    /// Returns whether `module_id` (`"chat"`, `"agent"`, `"bots"`, `"workspace"`, `"kb"`,
    /// `"tables"`, `"meetings"`, `"workflows"`, `"calendar"`, `"harness"`, `"agent_harness"`) is
    /// effectively enabled for `(org_id, space_id)`, applying parent-child cascade.
    ///
    /// Unknown module IDs default to `true` so external/non-core modules are unaffected.
    pub async fn is_module_enabled(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
        module_id: &str,
    ) -> Result<bool, AppError> {
        let Some(plugin_id) = plugin_id_for_module(module_id) else {
            return Ok(true);
        };
        self.is_plugin_enabled(org_id, space_id, plugin_id).await
    }

    /// Ensures `plugin_id` is effectively enabled for `(org_id, space_id)`, returning
    /// `404 NotFound` with a `plugin_disabled` marker when disabled (either directly or via parent).
    pub async fn require_plugin_enabled(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
        plugin_id: &str,
    ) -> Result<(), AppError> {
        if self.is_plugin_enabled(org_id, space_id, plugin_id).await? {
            Ok(())
        } else {
            Err(AppError::NotFound(format!(
                "plugin_disabled: plugin '{plugin_id}' is disabled"
            )))
        }
    }

    /// Returns the set of effectively enabled core module IDs (`"chat"`, `"bots"`, `"workspace"`,
    /// `"kb"`, `"tables"`, `"meetings"`, `"workflows"`, `"calendar"`, `"harness"`) for
    /// `(org_id, space_id)`, honoring parent-child cascade.
    ///
    /// Note: `"kb"` is governed by `core.workspace` and is included whenever `core.workspace` is
    /// effectively enabled.
    pub async fn enabled_module_ids(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
    ) -> Result<HashSet<String>, AppError> {
        let (org_states, space_states) = self.load_state_maps(org_id, space_id).await?;
        Ok(evaluate_enabled_module_ids(&org_states, &space_states))
    }

    /// Returns all spaces in `org_id` where `plugin_id` (or its parent container) is disabled via
    /// a per-space override.
    pub async fn disabled_space_ids(
        &self,
        org_id: OrgId,
        plugin_id: &str,
    ) -> Result<HashSet<SpaceId>, AppError> {
        let target_ids: Vec<&str> = if let Some(spec) = find_core_plugin(plugin_id) {
            let mut ids = core_plugin_aliases(spec.id).to_vec();
            if let Some(parent_id) = spec.parent_id {
                ids.extend_from_slice(core_plugin_aliases(parent_id));
            }
            ids
        } else {
            vec![plugin_id]
        };

        let rows = sqlx::query(
            r#"
            SELECT space_id, plugin_id, enabled, updated_at
            FROM plugin_states
            WHERE org_id = $1 AND plugin_id = ANY($2) AND space_id IS NOT NULL
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(&target_ids)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed querying disabled spaces for plugin '{plugin_id}': {err}"
            ))
        })?;

        let mut per_space: HashMap<SpaceId, HashMap<String, StoredPluginState>> = HashMap::new();
        for row in rows {
            let sid: uuid::Uuid = row
                .try_get("space_id")
                .map_err(|e| AppError::Internal(format!("read space_id: {e}")))?;
            let row_plugin_id: String = row
                .try_get("plugin_id")
                .map_err(|e| AppError::Internal(format!("read plugin_id: {e}")))?;
            let enabled: bool = row
                .try_get("enabled")
                .map_err(|e| AppError::Internal(format!("read enabled: {e}")))?;
            let updated_at: DateTime<Utc> = row
                .try_get("updated_at")
                .map_err(|e| AppError::Internal(format!("read updated_at: {e}")))?;

            let space_entry = per_space.entry(SpaceId::from_uuid(sid)).or_default();
            insert_normalized_state(space_entry, &row_plugin_id, enabled, updated_at);
        }

        let mut spaces = HashSet::new();
        for (space_id, space_states) in per_space {
            if space_states.values().any(|state| !state.enabled) {
                spaces.insert(space_id);
            }
        }
        Ok(spaces)
    }

    /// Returns a map from core `module_id` (`"chat"`, `"bots"`, `"workflows"`, `"harness"`,
    /// `"workspace"`, `"kb"`, `"tables"`, `"meetings"`, `"calendar"`) to the set of spaces in
    /// `org_id` where that module is disabled via a space override (including parent cascade).
    pub async fn disabled_module_spaces(
        &self,
        org_id: OrgId,
    ) -> Result<HashMap<String, HashSet<SpaceId>>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT space_id, plugin_id, enabled, updated_at
            FROM plugin_states
            WHERE org_id = $1 AND space_id IS NOT NULL
            "#,
        )
        .bind(org_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed querying disabled module spaces for org '{org_id}': {err}"
            ))
        })?;

        let mut per_space: HashMap<SpaceId, HashMap<String, StoredPluginState>> = HashMap::new();
        for row in rows {
            let sid: uuid::Uuid = row
                .try_get("space_id")
                .map_err(|e| AppError::Internal(format!("read space_id: {e}")))?;
            let plugin_id: String = row
                .try_get("plugin_id")
                .map_err(|e| AppError::Internal(format!("read plugin_id: {e}")))?;
            let enabled: bool = row
                .try_get("enabled")
                .map_err(|e| AppError::Internal(format!("read enabled: {e}")))?;
            let updated_at: DateTime<Utc> = row
                .try_get("updated_at")
                .map_err(|e| AppError::Internal(format!("read updated_at: {e}")))?;

            let space_entry = per_space.entry(SpaceId::from_uuid(sid)).or_default();
            insert_normalized_state(space_entry, &plugin_id, enabled, updated_at);
        }

        Ok(evaluate_disabled_module_spaces(&per_space))
    }

    async fn load_state_maps(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
    ) -> Result<
        (
            HashMap<String, StoredPluginState>,
            HashMap<String, StoredPluginState>,
        ),
        AppError,
    > {
        let rows = if let Some(sid) = space_id {
            sqlx::query(
                r#"
                SELECT space_id, plugin_id, enabled, updated_at
                FROM plugin_states
                WHERE org_id = $1 AND (space_id IS NULL OR space_id = $2)
                "#,
            )
            .bind(org_id.as_uuid())
            .bind(sid.as_uuid())
            .fetch_all(self.db.pool())
            .await
        } else {
            sqlx::query(
                r#"
                SELECT space_id, plugin_id, enabled, updated_at
                FROM plugin_states
                WHERE org_id = $1 AND space_id IS NULL
                "#,
            )
            .bind(org_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
        }
        .map_err(|err| AppError::Internal(format!("failed querying plugin_states: {err}")))?;

        let mut org_map = HashMap::new();
        let mut space_map = HashMap::new();
        for row in rows {
            let row_space: Option<uuid::Uuid> = row
                .try_get("space_id")
                .map_err(|e| AppError::Internal(format!("read space_id: {e}")))?;
            let plugin_id: String = row
                .try_get("plugin_id")
                .map_err(|e| AppError::Internal(format!("read plugin_id: {e}")))?;
            let enabled: bool = row
                .try_get("enabled")
                .map_err(|e| AppError::Internal(format!("read enabled: {e}")))?;
            let updated_at: DateTime<Utc> = row
                .try_get("updated_at")
                .map_err(|e| AppError::Internal(format!("read updated_at: {e}")))?;

            if row_space.is_some() {
                insert_normalized_state(&mut space_map, &plugin_id, enabled, updated_at);
            } else {
                insert_normalized_state(&mut org_map, &plugin_id, enabled, updated_at);
            }
        }

        Ok((org_map, space_map))
    }
}

fn insert_normalized_state(
    map: &mut HashMap<String, StoredPluginState>,
    raw_plugin_id: &str,
    enabled: bool,
    updated_at: DateTime<Utc>,
) {
    let canonical = normalize_core_plugin_id(raw_plugin_id.trim());
    let is_canonical = canonical == raw_plugin_id.trim();
    let incoming = StoredPluginState {
        enabled,
        updated_at,
        is_canonical,
    };

    match map.get(canonical) {
        Some(existing)
            if existing.updated_at > incoming.updated_at
                || (existing.updated_at == incoming.updated_at
                    && existing.is_canonical
                    && !incoming.is_canonical) => {}
        _ => {
            map.insert(canonical.to_string(), incoming);
        }
    }
}

fn find_core_plugin(plugin_id: &str) -> Option<&'static CorePluginSpec> {
    let normalized = normalize_core_plugin_id(plugin_id.trim());
    CORE_PLUGINS.iter().find(|spec| spec.id == normalized)
}

fn compute_self_enabled(
    spec: &CorePluginSpec,
    org_states: &HashMap<String, StoredPluginState>,
    space_states: &HashMap<String, StoredPluginState>,
) -> bool {
    let org_enabled = org_states
        .get(spec.id)
        .map_or(spec.default_enabled, |r| r.enabled);
    let space_override = space_states.get(spec.id).map(|r| r.enabled);
    org_enabled && space_override.unwrap_or(true)
}

fn build_summary(
    spec: &CorePluginSpec,
    org_states: &HashMap<String, StoredPluginState>,
    space_states: &HashMap<String, StoredPluginState>,
) -> PluginSummary {
    let org_row = org_states.get(spec.id);
    let space_row = space_states.get(spec.id);
    let org_enabled = org_row.map_or(spec.default_enabled, |r| r.enabled);
    let space_override = space_row.map(|r| r.enabled);
    let self_enabled = org_enabled && space_override.unwrap_or(true);
    let parent_effective_enabled = spec
        .parent_id
        .and_then(find_core_plugin)
        .is_none_or(|parent_spec| compute_self_enabled(parent_spec, org_states, space_states));
    let effective_enabled = parent_effective_enabled && self_enabled;
    let updated_at = space_row
        .map(|r| r.updated_at)
        .or_else(|| org_row.map(|r| r.updated_at));

    PluginSummary {
        id: spec.id.to_string(),
        module_id: spec.module_id.to_string(),
        parent_id: spec.parent_id.map(str::to_string),
        name: spec.name.to_string(),
        description: spec.description.to_string(),
        category: spec.category.to_string(),
        default_enabled: spec.default_enabled,
        org_enabled,
        space_override,
        self_enabled,
        effective_enabled,
        enabled: effective_enabled,
        updated_at,
    }
}

fn evaluate_all_summaries(
    org_states: &HashMap<String, StoredPluginState>,
    space_states: &HashMap<String, StoredPluginState>,
) -> Vec<PluginSummary> {
    CORE_PLUGINS
        .iter()
        .map(|spec| build_summary(spec, org_states, space_states))
        .collect()
}

fn evaluate_enabled_module_ids(
    org_states: &HashMap<String, StoredPluginState>,
    space_states: &HashMap<String, StoredPluginState>,
) -> HashSet<String> {
    let mut enabled = HashSet::with_capacity(CORE_PLUGINS.len() + 1);
    for spec in CORE_PLUGINS {
        if build_summary(spec, org_states, space_states).effective_enabled {
            enabled.insert(spec.module_id.to_string());
            if spec.id == CORE_PLUGIN_WORKSPACE {
                enabled.insert("kb".to_string());
            }
        }
    }
    enabled
}

fn evaluate_disabled_module_spaces(
    per_space: &HashMap<SpaceId, HashMap<String, StoredPluginState>>,
) -> HashMap<String, HashSet<SpaceId>> {
    let empty_org = HashMap::new();
    let mut map: HashMap<String, HashSet<SpaceId>> = HashMap::new();
    for (&space_id, space_states) in per_space {
        for spec in CORE_PLUGINS {
            let summary = build_summary(spec, &empty_org, space_states);
            if !summary.effective_enabled {
                map.entry(spec.module_id.to_string())
                    .or_default()
                    .insert(space_id);
                if spec.id == CORE_PLUGIN_WORKSPACE {
                    map.entry("kb".to_string()).or_default().insert(space_id);
                }
            }
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use chrono::Duration;
    use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault};
    use fdbase_proto::dto::plugins::{
        CORE_PLUGIN_AGENT, CORE_PLUGIN_AGENT_BOTS, CORE_PLUGIN_AGENT_WORKFLOWS,
    };
    use fdbase_proto::dto::spaces::{CreateSpaceRequest, UpsertSpaceMemberRequest};
    use fdbase_proto::{SessionId, UserId};
    use uuid::Uuid;

    use super::*;
    use crate::CoreServices;
    use crate::auth::AuthService;

    #[test]
    fn builtin_plugin_hierarchy_passes_depth_two_validation()
    -> Result<(), Box<dyn std::error::Error>> {
        validate_builtin_plugin_hierarchy()?;
        assert_eq!(CORE_PLUGINS.len(), 8);

        let summaries = evaluate_all_summaries(&HashMap::new(), &HashMap::new());
        let by_id: HashMap<&str, &PluginSummary> =
            summaries.iter().map(|s| (s.id.as_str(), s)).collect();

        assert_eq!(by_id[CORE_PLUGIN_WORKSPACE].parent_id, None);
        assert_eq!(
            by_id[CORE_PLUGIN_TABLES].parent_id.as_deref(),
            Some(CORE_PLUGIN_WORKSPACE)
        );
        assert_eq!(
            by_id[CORE_PLUGIN_MEETINGS].parent_id.as_deref(),
            Some(CORE_PLUGIN_WORKSPACE)
        );
        assert_eq!(
            by_id[CORE_PLUGIN_CALENDAR].parent_id.as_deref(),
            Some(CORE_PLUGIN_WORKSPACE)
        );

        assert_eq!(by_id[CORE_PLUGIN_CHAT].parent_id, None);
        assert_eq!(
            by_id[CORE_PLUGIN_BOTS].parent_id.as_deref(),
            Some(CORE_PLUGIN_CHAT)
        );
        assert_eq!(
            by_id[CORE_PLUGIN_WORKFLOWS].parent_id.as_deref(),
            Some(CORE_PLUGIN_CHAT)
        );
        assert_eq!(
            by_id[CORE_PLUGIN_AGENT_HARNESS].parent_id.as_deref(),
            Some(CORE_PLUGIN_CHAT)
        );
        assert!(
            summaries
                .iter()
                .all(|s| s.self_enabled && s.effective_enabled && s.enabled)
        );
        Ok(())
    }

    #[test]
    fn hierarchy_validator_rejects_grandchildren_self_parent_cycles_and_unknown_parents() {
        // Depth 3 (grandchild) -> rejected
        let grandchild = [
            ("core.workspace", None),
            ("core.tables", Some("core.workspace")),
            ("ext.table_charts", Some("core.tables")),
        ];
        assert!(validate_plugin_hierarchy(grandchild).is_err());

        // Alias targeting a child plugin -> normalized and rejected as grandchild
        let alias_grandchild = [
            (CORE_PLUGIN_CHAT, None),
            (CORE_PLUGIN_BOTS, Some(CORE_PLUGIN_AGENT)),
            ("ext.bot_addon", Some(CORE_PLUGIN_AGENT_BOTS)),
        ];
        assert!(validate_plugin_hierarchy(alias_grandchild).is_err());

        // Self-parenting -> rejected
        assert!(validate_plugin_hierarchy([("core.workspace", Some("core.workspace"))]).is_err());
        assert!(validate_plugin_hierarchy([(CORE_PLUGIN_CHAT, Some(CORE_PLUGIN_AGENT))]).is_err());

        // Unknown parent -> rejected
        assert!(validate_plugin_hierarchy([("ext.child", Some("core.missing"))]).is_err());

        // 2-node cycle -> rejected
        assert!(
            validate_plugin_hierarchy([("ext.a", Some("ext.b")), ("ext.b", Some("ext.a"))])
                .is_err()
        );

        // Duplicate canonical ID via alias -> rejected
        assert!(
            validate_plugin_hierarchy([(CORE_PLUGIN_CHAT, None), (CORE_PLUGIN_AGENT, None)])
                .is_err()
        );
    }

    #[test]
    fn parent_cascade_disables_children_and_preserves_child_self_state_on_restore() {
        let now = Utc::now();
        let org_states = HashMap::new();
        let mut space_states = HashMap::new();

        // User explicitly turns off `core.meetings` in this space, while keeping `core.tables`
        // and `core.calendar` on.
        insert_normalized_state(&mut space_states, CORE_PLUGIN_MEETINGS, false, now);

        // Now user turns off parent `core.workspace`.
        insert_normalized_state(&mut space_states, CORE_PLUGIN_WORKSPACE, false, now);

        let while_parent_off = evaluate_all_summaries(&org_states, &space_states);
        let off_map: HashMap<&str, &PluginSummary> = while_parent_off
            .iter()
            .map(|s| (s.id.as_str(), s))
            .collect();

        assert!(!off_map[CORE_PLUGIN_WORKSPACE].self_enabled);
        assert!(!off_map[CORE_PLUGIN_WORKSPACE].effective_enabled);
        assert!(!off_map[CORE_PLUGIN_WORKSPACE].enabled);

        // `core.tables` & `core.calendar` preserve `self_enabled == true`, but cascade to false.
        for child_id in [CORE_PLUGIN_TABLES, CORE_PLUGIN_CALENDAR] {
            let child = off_map[child_id];
            assert!(
                child.self_enabled,
                "{child_id} must preserve self_enabled=true"
            );
            assert!(
                !child.effective_enabled,
                "{child_id} must cascade effective_enabled=false"
            );
            assert!(
                !child.enabled,
                "{child_id} enabled must equal effective_enabled"
            );
        }
        // `core.meetings` preserves its own `self_enabled == false` and `space_override == Some(false)`.
        assert!(!off_map[CORE_PLUGIN_MEETINGS].self_enabled);
        assert_eq!(off_map[CORE_PLUGIN_MEETINGS].space_override, Some(false));
        assert!(!off_map[CORE_PLUGIN_MEETINGS].effective_enabled);

        // Sibling parent `core.chat` and its children remain untouched.
        assert!(off_map[CORE_PLUGIN_CHAT].effective_enabled);
        assert!(off_map[CORE_PLUGIN_BOTS].effective_enabled);
        assert!(off_map[CORE_PLUGIN_WORKFLOWS].effective_enabled);
        assert!(off_map[CORE_PLUGIN_AGENT_HARNESS].effective_enabled);

        let mods_while_off = evaluate_enabled_module_ids(&org_states, &space_states);
        assert!(!mods_while_off.contains("workspace"));
        assert!(!mods_while_off.contains("kb"));
        assert!(!mods_while_off.contains("tables"));
        assert!(!mods_while_off.contains("meetings"));
        assert!(!mods_while_off.contains("calendar"));
        assert!(mods_while_off.contains("chat"));
        assert!(mods_while_off.contains("bots"));
        assert!(mods_while_off.contains("workflows"));
        assert!(mods_while_off.contains("harness"));

        // Re-enable parent `core.workspace` (remove space override): `tables` & `calendar`
        // automatically restore to effective_enabled=true, while `meetings` stays off!
        space_states.remove(CORE_PLUGIN_WORKSPACE);
        let after_restore = evaluate_all_summaries(&org_states, &space_states);
        let on_map: HashMap<&str, &PluginSummary> =
            after_restore.iter().map(|s| (s.id.as_str(), s)).collect();

        assert!(on_map[CORE_PLUGIN_WORKSPACE].effective_enabled);
        assert!(on_map[CORE_PLUGIN_TABLES].self_enabled);
        assert!(on_map[CORE_PLUGIN_TABLES].effective_enabled);
        assert!(on_map[CORE_PLUGIN_CALENDAR].self_enabled);
        assert!(on_map[CORE_PLUGIN_CALENDAR].effective_enabled);
        assert!(!on_map[CORE_PLUGIN_MEETINGS].self_enabled);
        assert!(!on_map[CORE_PLUGIN_MEETINGS].effective_enabled);
        assert_eq!(on_map[CORE_PLUGIN_MEETINGS].space_override, Some(false));
    }

    #[test]
    fn legacy_and_adr0008_alias_states_cascade_and_resolve_latest_wins() {
        let t1 = Utc::now();
        let t2 = t1 + Duration::seconds(10);

        // Stored DB state using ADR-0008 alias `core.agent` disables parent `core.chat` and all
        // its children (`core.bots`, `core.workflows`, `core.agent.harness`).
        let mut org_states = HashMap::new();
        insert_normalized_state(&mut org_states, CORE_PLUGIN_AGENT, false, t1);

        let mut space_states = HashMap::new();
        // Child explicitly enabled via alias `core.agent.bots` cannot override disabled parent.
        insert_normalized_state(&mut space_states, CORE_PLUGIN_AGENT_BOTS, true, t1);
        insert_normalized_state(&mut space_states, CORE_PLUGIN_AGENT_WORKFLOWS, false, t1);

        let summaries = evaluate_all_summaries(&org_states, &space_states);
        let by_id: HashMap<&str, &PluginSummary> =
            summaries.iter().map(|s| (s.id.as_str(), s)).collect();

        assert!(!by_id[CORE_PLUGIN_CHAT].effective_enabled);
        assert!(!by_id[CORE_PLUGIN_BOTS].effective_enabled);
        assert!(by_id[CORE_PLUGIN_BOTS].self_enabled);
        assert_eq!(by_id[CORE_PLUGIN_BOTS].space_override, Some(true));
        assert!(!by_id[CORE_PLUGIN_WORKFLOWS].self_enabled);
        assert!(!by_id[CORE_PLUGIN_WORKFLOWS].effective_enabled);
        assert!(by_id[CORE_PLUGIN_AGENT_HARNESS].self_enabled);
        assert!(!by_id[CORE_PLUGIN_AGENT_HARNESS].effective_enabled);

        let mods = evaluate_enabled_module_ids(&org_states, &space_states);
        assert!(!mods.contains("chat"));
        assert!(!mods.contains("bots"));
        assert!(!mods.contains("workflows"));
        assert!(!mods.contains("harness"));
        assert!(mods.contains("workspace"));
        assert!(mods.contains("tables"));

        // Newer canonical row (`core.chat = true` at t2) wins over older alias row (`core.agent = false` at t1).
        insert_normalized_state(&mut org_states, CORE_PLUGIN_CHAT, true, t2);
        let restored = evaluate_all_summaries(&org_states, &space_states);
        let by_id_restored: HashMap<&str, &PluginSummary> =
            restored.iter().map(|s| (s.id.as_str(), s)).collect();
        assert!(by_id_restored[CORE_PLUGIN_CHAT].effective_enabled);
        assert!(by_id_restored[CORE_PLUGIN_BOTS].effective_enabled);
        assert!(by_id_restored[CORE_PLUGIN_AGENT_HARNESS].effective_enabled);
        assert!(
            !by_id_restored[CORE_PLUGIN_WORKFLOWS].effective_enabled,
            "explicitly disabled core.agent.workflows must remain disabled after parent re-enable"
        );
    }

    #[test]
    fn disabled_module_spaces_cascades_parent_disable_to_children() {
        let now = Utc::now();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();

        let mut per_space: HashMap<SpaceId, HashMap<String, StoredPluginState>> = HashMap::new();
        insert_normalized_state(
            per_space.entry(space_a).or_default(),
            CORE_PLUGIN_WORKSPACE,
            false,
            now,
        );
        insert_normalized_state(
            per_space.entry(space_b).or_default(),
            CORE_PLUGIN_AGENT,
            false,
            now,
        );

        let disabled = evaluate_disabled_module_spaces(&per_space);
        for ws_mod in ["workspace", "kb", "tables", "meetings", "calendar"] {
            assert!(
                disabled.get(ws_mod).is_some_and(|s| s.contains(&space_a)),
                "expected {ws_mod} disabled in space_a"
            );
            assert!(
                !disabled.get(ws_mod).is_some_and(|s| s.contains(&space_b)),
                "expected {ws_mod} enabled in space_b"
            );
        }
        for agent_mod in ["chat", "bots", "workflows", "harness"] {
            assert!(
                disabled
                    .get(agent_mod)
                    .is_some_and(|s| s.contains(&space_b)),
                "expected {agent_mod} disabled in space_b"
            );
            assert!(
                !disabled
                    .get(agent_mod)
                    .is_some_and(|s| s.contains(&space_a)),
                "expected {agent_mod} enabled in space_a"
            );
        }
    }

    #[tokio::test]
    async fn pg17_plugin_states_org_cascade_space_override_and_rbac()
    -> Result<(), Box<dyn std::error::Error>> {
        let _guard = crate::tests::pg_test_lock().lock().await;
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        db.run_migrations(&migrations_dir, "0.1.0").await?;

        let vault = MasterVault::from_bytes([0x6b; MASTER_KEY_LEN]);
        let core = CoreServices::new(db.clone(), vault)?;

        let unique = Uuid::new_v4().simple().to_string();
        let org_id = OrgId::new();
        let owner_id = UserId::new();
        let member_id = UserId::new();
        let pw_hash = AuthService::hash_password("PluginTestPass123!")?;

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("plug-org-{unique}"))
            .bind("Plugin Test Org")
            .execute(db.pool())
            .await?;
        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, 'Owner', $4, 'owner', 'active')",
        )
        .bind(owner_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("owner-{unique}@fdbase.local"))
        .bind(&pw_hash)
        .execute(db.pool())
        .await?;
        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, 'Member', $4, 'member', 'active')",
        )
        .bind(member_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("member-{unique}@fdbase.local"))
        .bind(&pw_hash)
        .execute(db.pool())
        .await?;

        let owner = Principal {
            user_id: owner_id,
            org_id,
            role: Role::Owner,
            email: format!("owner-{unique}@fdbase.local"),
            display_name: "Owner".to_string(),
            session_id: SessionId::new(),
        };
        let member = Principal {
            user_id: member_id,
            org_id,
            role: Role::Member,
            email: format!("member-{unique}@fdbase.local"),
            display_name: "Member".to_string(),
            session_id: SessionId::new(),
        };

        let space = core
            .spaces
            .create_space(
                &owner,
                CreateSpaceRequest {
                    slug: Some(format!("sp-{unique}")),
                    name: "Plugin Space".to_string(),
                    description: None,
                    accent_color: None,
                },
            )
            .await?;
        core.spaces
            .upsert_member(
                &owner,
                space.id,
                UpsertSpaceMemberRequest {
                    user_id: member_id,
                    role: SpaceRole::Viewer,
                },
            )
            .await?;

        // 1. All 8 core plugins are registered and default enabled with two-layer parent links.
        let initial = core.plugins.list_plugins(&owner, Some(space.id)).await?;
        assert_eq!(initial.plugins.len(), 8);
        let ws_plugin = initial
            .plugins
            .iter()
            .find(|p| p.id == CORE_PLUGIN_WORKSPACE)
            .ok_or("missing core.workspace plugin")?;
        assert_eq!(ws_plugin.parent_id, None);
        assert!(
            ws_plugin.default_enabled
                && ws_plugin.org_enabled
                && ws_plugin.self_enabled
                && ws_plugin.effective_enabled
                && ws_plugin.enabled
        );
        assert!(initial.plugins.iter().all(|p| {
            p.default_enabled && p.org_enabled && p.self_enabled && p.effective_enabled && p.enabled
        }));

        // 2. Non-admin member cannot toggle org or space plugin states.
        assert!(matches!(
            core.plugins
                .update_plugin_state(
                    &member,
                    UpdatePluginStateRequest {
                        plugin_id: CORE_PLUGIN_WORKSPACE.to_string(),
                        space_id: None,
                        enabled: Some(false),
                    },
                )
                .await,
            Err(AppError::Forbidden(_))
        ));
        assert!(matches!(
            core.plugins
                .update_plugin_state(
                    &member,
                    UpdatePluginStateRequest {
                        plugin_id: CORE_PLUGIN_WORKSPACE.to_string(),
                        space_id: Some(space.id),
                        enabled: Some(false),
                    },
                )
                .await,
            Err(AppError::Forbidden(_))
        ));

        // 3. Unknown plugin -> NotFound; org enabled: None -> BadRequest.
        assert!(matches!(
            core.plugins
                .update_plugin_state(
                    &owner,
                    UpdatePluginStateRequest {
                        plugin_id: "core.does_not_exist".to_string(),
                        space_id: None,
                        enabled: Some(false),
                    },
                )
                .await,
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            core.plugins
                .update_plugin_state(
                    &owner,
                    UpdatePluginStateRequest {
                        plugin_id: CORE_PLUGIN_WORKSPACE.to_string(),
                        space_id: None,
                        enabled: None,
                    },
                )
                .await,
            Err(AppError::BadRequest(_))
        ));

        // 4. Space override disables core.workspace only for this space -> cascades to
        //    kb, tables, meetings, calendar while preserving child self_enabled!
        let _ = core
            .plugins
            .update_plugin_state(
                &owner,
                UpdatePluginStateRequest {
                    plugin_id: CORE_PLUGIN_MEETINGS.to_string(),
                    space_id: Some(space.id),
                    enabled: Some(false),
                },
            )
            .await?;

        let space_disabled = core
            .plugins
            .update_plugin_state(
                &owner,
                UpdatePluginStateRequest {
                    plugin_id: CORE_PLUGIN_WORKSPACE.to_string(),
                    space_id: Some(space.id),
                    enabled: Some(false),
                },
            )
            .await?;
        assert!(space_disabled.org_enabled);
        assert_eq!(space_disabled.space_override, Some(false));
        assert!(!space_disabled.self_enabled);
        assert!(!space_disabled.effective_enabled);
        assert!(!space_disabled.enabled);

        assert!(
            core.plugins
                .is_plugin_enabled(org_id, None, CORE_PLUGIN_WORKSPACE)
                .await?
        );
        assert!(
            !core
                .plugins
                .is_plugin_enabled(org_id, Some(space.id), CORE_PLUGIN_TABLES)
                .await?
        );
        assert!(
            !core
                .plugins
                .is_module_enabled(org_id, Some(space.id), "tables")
                .await?
        );
        assert!(matches!(
            core.plugins
                .require_plugin_enabled(org_id, Some(space.id), CORE_PLUGIN_WORKSPACE)
                .await,
            Err(AppError::NotFound(ref msg)) if msg.contains("plugin_disabled")
        ));

        let mods = core
            .plugins
            .enabled_module_ids(org_id, Some(space.id))
            .await?;
        assert!(mods.contains("chat"));
        assert!(mods.contains("bots"));
        assert!(mods.contains("workflows"));
        assert!(mods.contains("harness"));
        assert!(!mods.contains("workspace"));
        assert!(!mods.contains("kb"));
        assert!(!mods.contains("tables"));
        assert!(!mods.contains("meetings"));
        assert!(!mods.contains("calendar"));

        // 5. Resetting space override (enabled: None) restores org inheritance and children's
        //    preserved self_enabled states (tables restored, meetings stays disabled).
        let inherited = core
            .plugins
            .update_plugin_state(
                &owner,
                UpdatePluginStateRequest {
                    plugin_id: CORE_PLUGIN_WORKSPACE.to_string(),
                    space_id: Some(space.id),
                    enabled: None,
                },
            )
            .await?;
        assert_eq!(inherited.space_override, None);
        assert!(inherited.effective_enabled);
        assert!(inherited.enabled);
        assert!(
            core.plugins
                .is_plugin_enabled(org_id, Some(space.id), CORE_PLUGIN_TABLES)
                .await?
        );
        assert!(
            !core
                .plugins
                .is_plugin_enabled(org_id, Some(space.id), CORE_PLUGIN_MEETINGS)
                .await?
        );

        // 6. ADR-0008 alias (`core.agent`) toggles parent `core.chat` and cascades to children.
        let agent_off = core
            .plugins
            .update_plugin_state(
                &owner,
                UpdatePluginStateRequest {
                    plugin_id: CORE_PLUGIN_AGENT.to_string(),
                    space_id: Some(space.id),
                    enabled: Some(false),
                },
            )
            .await?;
        assert_eq!(agent_off.id, CORE_PLUGIN_CHAT);
        assert!(!agent_off.effective_enabled);
        assert!(
            !core
                .plugins
                .is_plugin_enabled(org_id, Some(space.id), CORE_PLUGIN_AGENT_BOTS)
                .await?
        );
        assert!(
            !core
                .plugins
                .is_plugin_enabled(org_id, Some(space.id), CORE_PLUGIN_AGENT_HARNESS)
                .await?
        );
        assert!(
            !core
                .plugins
                .is_module_enabled(org_id, Some(space.id), "agent")
                .await?
        );

        // 7. Org disable overrides even an explicit space_override = true.
        let _ = core
            .plugins
            .update_plugin_state(
                &owner,
                UpdatePluginStateRequest {
                    plugin_id: CORE_PLUGIN_TABLES.to_string(),
                    space_id: Some(space.id),
                    enabled: Some(true),
                },
            )
            .await?;
        let org_off = core
            .plugins
            .update_plugin_state(
                &owner,
                UpdatePluginStateRequest {
                    plugin_id: CORE_PLUGIN_TABLES.to_string(),
                    space_id: None,
                    enabled: Some(false),
                },
            )
            .await?;
        assert!(!org_off.org_enabled);
        assert!(!org_off.enabled);
        assert!(
            !core
                .plugins
                .is_plugin_enabled(org_id, Some(space.id), CORE_PLUGIN_TABLES)
                .await?
        );

        // Cleanup temporary org (cascades spaces & plugin_states).
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
