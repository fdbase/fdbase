//! Obsidian-style Core Plugin switch registry backed by PostgreSQL 17 (`plugin_states`).
//!
//! Disabling a plugin suppresses its routes, global search hits, and agent tools immediately
//! without deleting or mutating any underlying business data.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_BOTS, CORE_PLUGIN_CALENDAR, CORE_PLUGIN_CHANNELS, CORE_PLUGIN_CHAT,
    CORE_PLUGIN_COLLAB, CORE_PLUGIN_CONNECTORS, CORE_PLUGIN_DEVSTUDIO, CORE_PLUGIN_GITKB,
    CORE_PLUGIN_KB, CORE_PLUGIN_MEETINGS, CORE_PLUGIN_MEMORY_DREAMER, CORE_PLUGIN_ONTOLOGY,
    CORE_PLUGIN_PROJECTS, CORE_PLUGIN_REFINERY, CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKFLOWS,
    CORE_PLUGIN_WORKSPACE, PluginListResponse, PluginSummary, UpdatePluginStateRequest,
};
use fdbase_proto::{AppError, OrgId, Principal, Role, SpaceId, SpaceRole};
use serde_json::json;
use sqlx::Row;

use crate::audit::AuditService;
use crate::spaces::SpaceService;

struct CorePluginSpec {
    id: &'static str,
    module_id: &'static str,
    name: &'static str,
    description: &'static str,
    category: &'static str,
    default_enabled: bool,
}

const CORE_PLUGINS: &[CorePluginSpec] = &[
    CorePluginSpec {
        id: CORE_PLUGIN_CHAT,
        module_id: "chat",
        name: "对话工作台",
        description: "多模型流式对话、上下文引用与 Agent 工具协作",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_WORKSPACE,
        module_id: "workspace",
        name: "知识工作区",
        description: "统一知识工作区树编排、多类型节点混排嵌套与跨资源互嵌容器",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_KB,
        module_id: "kb",
        name: "知识库",
        description: "Markdown 文档、附件存储与全文检索",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_TABLES,
        module_id: "tables",
        name: "多维数据表",
        description: "结构化字段定义、记录视图与 CSV 导入导出",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_CALENDAR,
        module_id: "calendar",
        name: "日程日历",
        description: "团队日历、周期日程、忙闲冲突检测与 ICS 导入导出",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_MEETINGS,
        module_id: "meetings",
        name: "会议纪要",
        description: "会议记录、音视频附件存储、结构化摘要与行动项跟进",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_PROJECTS,
        module_id: "projects",
        name: "项目管理",
        description: "里程碑规划、强类型任务状态流转与列表/看板双模工作台",
        category: "core",
        default_enabled: false,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_COLLAB,
        module_id: "collab",
        name: "协同批注",
        description: "围绕 fdb:// 资源的锚点评论线程、@ 提及通知与空间在线态",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_REFINERY,
        module_id: "refinery",
        name: "文档提炼管道",
        description: "非结构化文档异步清洗切片、标题层级提取与页码/BBox 溯源",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_GITKB,
        module_id: "gitkb",
        name: "Git 知识库同步",
        description: "空间 Markdown 知识树与远端 Git 仓库的安全双向版本化同步",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_WORKFLOWS,
        module_id: "workflows",
        name: "工作流引擎",
        description: "有向无环图编排、持久化检查点状态机与 HITL 审批恢复",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_ONTOLOGY,
        module_id: "ontology",
        name: "业务本体与权限图谱",
        description: "业务对象与关系建模、OSP/PSP 细粒度安全策略与受控写动作",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_CONNECTORS,
        module_id: "connectors",
        name: "外部连接器",
        description: "外部系统增量同步、反循环防护、限流与受控写回",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_CHANNELS,
        module_id: "channels",
        name: "IM 渠道与交互卡片",
        description: "飞书/企微/Webhook 渠道绑定与带签名验签的 IM 审批卡片",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_DEVSTUDIO,
        module_id: "devstudio",
        name: "开发者工作台",
        description: "Webhook 验签、契约清单与扩展诊断探针",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_BOTS,
        module_id: "bots",
        name: "多 Bot 协作",
        description: "命名 Bot、群聊 @mention/@all 并发路由与汇总、team MCP 与插件权限矩阵",
        category: "core",
        default_enabled: true,
    },
    CorePluginSpec {
        id: CORE_PLUGIN_MEMORY_DREAMER,
        module_id: "memory_dreamer",
        name: "记忆后台整理",
        description: "可选后台记忆整理与冷热分层演进插件（默认关闭，开启后经防污染清洗与四道审计门）",
        category: "core",
        default_enabled: false,
    },
];

#[derive(Debug, Clone, Copy)]
struct StoredPluginState {
    enabled: bool,
    updated_at: DateTime<Utc>,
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
        let plugins = CORE_PLUGINS
            .iter()
            .map(|spec| build_summary(spec, &org_states, &space_states))
            .collect();

        Ok(PluginListResponse { space_id, plugins })
    }

    /// Updates an organization-level plugin state or per-space override.
    ///
    /// - `space_id == None`: requires Org `Owner`/`Admin`; `enabled` must be `Some(bool)`.
    /// - `space_id == Some(sid)`: requires Space `Admin`; `enabled == None` deletes the space
    ///   override so the space inherits the organization default.
    pub async fn update_plugin_state(
        &self,
        principal: &Principal,
        req: UpdatePluginStateRequest,
    ) -> Result<PluginSummary, AppError> {
        let plugin_id = req.plugin_id.trim();
        let spec = find_core_plugin(plugin_id)
            .ok_or_else(|| AppError::NotFound(format!("unknown plugin '{plugin_id}'")))?;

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
                .bind(spec.id)
                .bind(enabled)
                .bind(principal.user_id.as_uuid())
                .execute(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed upserting org plugin state: {err}"))
                })?;
            }
            (Some(sid), None) => {
                self.spaces
                    .require_space_access(principal, sid, SpaceRole::Admin)
                    .await?;
                sqlx::query(
                    r#"
                    DELETE FROM plugin_states
                    WHERE org_id = $1 AND space_id = $2 AND plugin_id = $3
                    "#,
                )
                .bind(principal.org_id.as_uuid())
                .bind(sid.as_uuid())
                .bind(spec.id)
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
                .bind(spec.id)
                .bind(enabled)
                .bind(principal.user_id.as_uuid())
                .execute(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed upserting space plugin state: {err}"))
                })?;
            }
        }

        let (org_states, space_states) =
            self.load_state_maps(principal.org_id, req.space_id).await?;
        let summary = build_summary(spec, &org_states, &space_states);

        self.audit
            .record(
                principal.org_id,
                req.space_id,
                Some(principal.user_id),
                "plugin.state.updated",
                "plugin",
                Some(spec.id),
                json!({
                    "plugin_id": spec.id,
                    "space_id": req.space_id,
                    "requested_enabled": req.enabled,
                    "org_enabled": summary.org_enabled,
                    "space_override": summary.space_override,
                    "enabled": summary.enabled,
                }),
                None,
            )
            .await?;

        Ok(summary)
    }

    /// Returns whether `plugin_id` is effectively enabled for `(org_id, space_id)`.
    ///
    /// Unknown plugin IDs default to `true` so external/non-core modules are unaffected.
    pub async fn is_plugin_enabled(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
        plugin_id: &str,
    ) -> Result<bool, AppError> {
        let Some(spec) = find_core_plugin(plugin_id) else {
            return Ok(true);
        };
        let (org_states, space_states) = self.load_state_maps(org_id, space_id).await?;
        Ok(build_summary(spec, &org_states, &space_states).enabled)
    }

    /// Ensures `plugin_id` is enabled for `(org_id, space_id)`, returning `404 NotFound` with a
    /// `plugin_disabled` marker when disabled.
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

    /// Returns the set of enabled core module IDs (`"chat"`, `"kb"`, `"tables"`) for
    /// `(org_id, space_id)`.
    pub async fn enabled_module_ids(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
    ) -> Result<HashSet<String>, AppError> {
        let (org_states, space_states) = self.load_state_maps(org_id, space_id).await?;
        let mut enabled = HashSet::with_capacity(CORE_PLUGINS.len());
        for spec in CORE_PLUGINS {
            if build_summary(spec, &org_states, &space_states).enabled {
                enabled.insert(spec.module_id.to_string());
            }
        }
        Ok(enabled)
    }

    /// Returns all spaces in `org_id` that explicitly disabled `plugin_id` via a per-space override.
    pub async fn disabled_space_ids(
        &self,
        org_id: OrgId,
        plugin_id: &str,
    ) -> Result<HashSet<SpaceId>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT space_id
            FROM plugin_states
            WHERE org_id = $1 AND plugin_id = $2 AND space_id IS NOT NULL AND enabled = FALSE
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(plugin_id)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed querying disabled spaces for plugin '{plugin_id}': {err}"
            ))
        })?;

        let mut spaces = HashSet::with_capacity(rows.len());
        for row in rows {
            let sid: uuid::Uuid = row.try_get("space_id").map_err(|err| {
                AppError::Internal(format!("failed reading plugin_states.space_id: {err}"))
            })?;
            spaces.insert(SpaceId::from_uuid(sid));
        }
        Ok(spaces)
    }

    /// Returns a map from core `module_id` (`"chat"`, `"kb"`, `"tables"`) to the set of spaces in
    /// `org_id` that have explicitly disabled that module's plugin.
    pub async fn disabled_module_spaces(
        &self,
        org_id: OrgId,
    ) -> Result<HashMap<String, HashSet<SpaceId>>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT space_id, plugin_id
            FROM plugin_states
            WHERE org_id = $1 AND space_id IS NOT NULL AND enabled = FALSE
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

        let mut map: HashMap<String, HashSet<SpaceId>> = HashMap::new();
        for row in rows {
            let sid: uuid::Uuid = row.try_get("space_id").map_err(|err| {
                AppError::Internal(format!("failed reading plugin_states.space_id: {err}"))
            })?;
            let plugin_id: String = row.try_get("plugin_id").map_err(|err| {
                AppError::Internal(format!("failed reading plugin_states.plugin_id: {err}"))
            })?;
            if let Some(spec) = find_core_plugin(&plugin_id) {
                map.entry(spec.module_id.to_string())
                    .or_default()
                    .insert(SpaceId::from_uuid(sid));
            }
        }
        Ok(map)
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
            let row_space: Option<uuid::Uuid> = row.try_get("space_id").map_err(|err| {
                AppError::Internal(format!("failed reading plugin_states.space_id: {err}"))
            })?;
            let plugin_id: String = row.try_get("plugin_id").map_err(|err| {
                AppError::Internal(format!("failed reading plugin_states.plugin_id: {err}"))
            })?;
            let enabled: bool = row.try_get("enabled").map_err(|err| {
                AppError::Internal(format!("failed reading plugin_states.enabled: {err}"))
            })?;
            let updated_at: DateTime<Utc> = row.try_get("updated_at").map_err(|err| {
                AppError::Internal(format!("failed reading plugin_states.updated_at: {err}"))
            })?;

            let state = StoredPluginState {
                enabled,
                updated_at,
            };
            if row_space.is_some() {
                space_map.insert(plugin_id, state);
            } else {
                org_map.insert(plugin_id, state);
            }
        }

        Ok((org_map, space_map))
    }
}

fn find_core_plugin(plugin_id: &str) -> Option<&'static CorePluginSpec> {
    CORE_PLUGINS.iter().find(|spec| spec.id == plugin_id)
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
    let enabled = org_enabled && space_override.unwrap_or(true);
    let updated_at = space_row
        .map(|r| r.updated_at)
        .or_else(|| org_row.map(|r| r.updated_at));

    PluginSummary {
        id: spec.id.to_string(),
        module_id: spec.module_id.to_string(),
        name: spec.name.to_string(),
        description: spec.description.to_string(),
        category: spec.category.to_string(),
        default_enabled: spec.default_enabled,
        org_enabled,
        space_override,
        enabled,
        updated_at,
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault};
    use fdbase_proto::dto::spaces::{CreateSpaceRequest, UpsertSpaceMemberRequest};
    use fdbase_proto::{SessionId, UserId};
    use uuid::Uuid;

    use super::*;
    use crate::CoreServices;
    use crate::auth::AuthService;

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

        // 1. All 17 core plugins are registered: core.workspace defaults enabled,
        //    core.projects (ADR-0005) and core.memory_dreamer (ADR-0006) default disabled,
        //    all other core plugins default enabled.
        let initial = core.plugins.list_plugins(&owner, Some(space.id)).await?;
        assert_eq!(initial.plugins.len(), 17);
        let ws_plugin = initial
            .plugins
            .iter()
            .find(|p| p.id == CORE_PLUGIN_WORKSPACE)
            .ok_or("missing core.workspace plugin")?;
        assert!(ws_plugin.default_enabled && ws_plugin.org_enabled && ws_plugin.enabled);

        let proj_plugin = initial
            .plugins
            .iter()
            .find(|p| p.id == CORE_PLUGIN_PROJECTS)
            .ok_or("missing core.projects plugin")?;
        assert!(!proj_plugin.default_enabled && !proj_plugin.org_enabled && !proj_plugin.enabled);

        let dreamer_plugin = initial
            .plugins
            .iter()
            .find(|p| p.id == CORE_PLUGIN_MEMORY_DREAMER)
            .ok_or("missing core.memory_dreamer plugin")?;
        assert!(
            !dreamer_plugin.default_enabled
                && !dreamer_plugin.org_enabled
                && !dreamer_plugin.enabled
        );

        assert!(
            initial
                .plugins
                .iter()
                .filter(|p| p.id != CORE_PLUGIN_PROJECTS && p.id != CORE_PLUGIN_MEMORY_DREAMER)
                .all(|p| p.default_enabled && p.enabled && p.org_enabled)
        );

        // Enabling core.projects explicitly at org level turns it on without affecting other plugins.
        let proj_enabled = core
            .plugins
            .update_plugin_state(
                &owner,
                UpdatePluginStateRequest {
                    plugin_id: CORE_PLUGIN_PROJECTS.to_string(),
                    space_id: None,
                    enabled: Some(true),
                },
            )
            .await?;
        assert!(!proj_enabled.default_enabled);
        assert!(proj_enabled.org_enabled);
        assert!(proj_enabled.enabled);

        // 2. Non-admin member cannot toggle org or space plugin states.
        assert!(matches!(
            core.plugins
                .update_plugin_state(
                    &member,
                    UpdatePluginStateRequest {
                        plugin_id: CORE_PLUGIN_KB.to_string(),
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
                        plugin_id: CORE_PLUGIN_KB.to_string(),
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
                        plugin_id: CORE_PLUGIN_KB.to_string(),
                        space_id: None,
                        enabled: None,
                    },
                )
                .await,
            Err(AppError::BadRequest(_))
        ));

        // 4. Space override disables core.kb only for this space.
        let space_disabled = core
            .plugins
            .update_plugin_state(
                &owner,
                UpdatePluginStateRequest {
                    plugin_id: CORE_PLUGIN_KB.to_string(),
                    space_id: Some(space.id),
                    enabled: Some(false),
                },
            )
            .await?;
        assert!(space_disabled.org_enabled);
        assert_eq!(space_disabled.space_override, Some(false));
        assert!(!space_disabled.enabled);

        assert!(
            core.plugins
                .is_plugin_enabled(org_id, None, CORE_PLUGIN_KB)
                .await?
        );
        assert!(matches!(
            core.plugins
                .require_plugin_enabled(org_id, Some(space.id), CORE_PLUGIN_KB)
                .await,
            Err(AppError::NotFound(ref msg)) if msg.contains("plugin_disabled")
        ));

        let mods = core
            .plugins
            .enabled_module_ids(org_id, Some(space.id))
            .await?;
        assert!(mods.contains("chat"));
        assert!(!mods.contains("kb"));
        assert!(mods.contains("tables"));

        // 5. Resetting space override (enabled: None) restores org inheritance.
        let inherited = core
            .plugins
            .update_plugin_state(
                &owner,
                UpdatePluginStateRequest {
                    plugin_id: CORE_PLUGIN_KB.to_string(),
                    space_id: Some(space.id),
                    enabled: None,
                },
            )
            .await?;
        assert_eq!(inherited.space_override, None);
        assert!(inherited.enabled);

        // 6. Org disable overrides even an explicit space_override = true.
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
