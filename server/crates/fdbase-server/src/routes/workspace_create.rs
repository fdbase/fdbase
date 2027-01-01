//! Unified `core.workspace` node-type discovery (`GET /api/v1/spaces/{space_id}/workspace/create-options`),
//! starter Markdown page templates, and space-scoped `provider_plugin` creation guards.

use std::collections::{HashMap, HashSet};

use axum::extract::{Path, State};
use axum::routing::get;
use axum::{Json, Router};
use fdbase_core::plugins::PluginService;
use fdbase_ext::{
    ManifestV2, MediaPluginDescriptor, UiSlot, WirePluginInfo, flagship_media_plugin_descriptors,
    media_plugin_descriptor,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKSPACE};
use fdbase_proto::dto::workspace::{
    WorkspaceCreateMode, WorkspaceCreateNodeOption, WorkspaceCreateOptionGroup,
    WorkspaceCreateOptionsResponse, WorkspacePageTemplate,
};
use fdbase_proto::{AppError, ErrorBody, Principal, SpaceId, SpaceRole};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

const DEFAULT_EXTENSION_ICON: &str = "blocks";

/// Mounts read-only workspace creation discovery routes.
pub fn router() -> Router<AppState> {
    Router::new().route(
        "/api/v1/spaces/{space_id}/workspace/create-options",
        get(list_workspace_create_options),
    )
}

/// Lists dynamically enabled workspace node creation options and starter Markdown page templates
/// for `space_id`.
///
/// Reflects the space's active Core Plugins (`core.workspace`, `core.tables`) plus any enabled
/// extension plugins declaring the `workspace_node` UI slot. Intentionally omits `folder` in
/// favor of Notion-style universal nesting.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/workspace/create-options",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Enabled workspace node types and starter page templates", body = WorkspaceCreateOptionsResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found", body = ErrorBody)
    )
)]
pub async fn list_workspace_create_options(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<WorkspaceCreateOptionsResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let core_plugins = services
        .core
        .plugins
        .list_plugins(&principal, Some(space_id))
        .await?;
    let workspace_enabled = core_plugins
        .plugins
        .iter()
        .any(|p| p.id == CORE_PLUGIN_WORKSPACE && p.enabled);
    let tables_enabled = core_plugins
        .plugins
        .iter()
        .any(|p| p.id == CORE_PLUGIN_TABLES && p.enabled);

    let wire_plugins = services.wire.list_plugins_with_manifests().await;
    let explicit_extensions = services
        .core
        .plugins
        .explicit_extension_states(principal.org_id, Some(space_id))
        .await?;

    let response = build_workspace_create_options(
        workspace_enabled,
        tables_enabled,
        &wire_plugins,
        &explicit_extensions,
    );
    Ok(Json(response))
}

/// Verifies that `core.workspace`, caller space write RBAC (`Editor+`), and the target
/// `provider_plugin` are all enabled for `space_id` before creating a workspace node.
pub(crate) async fn require_provider_plugin_enabled(
    services: &RuntimeServices,
    principal: &Principal,
    space_id: SpaceId,
    raw_provider_plugin: &str,
) -> Result<(), AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
        .await?;
    services
        .core
        .spaces
        .require_space_access(principal, space_id, SpaceRole::Editor)
        .await?;

    let provider = raw_provider_plugin.trim();
    if provider.is_empty() || provider == CORE_PLUGIN_WORKSPACE {
        return Ok(());
    }

    if PluginService::is_core_plugin(provider) {
        if !services
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), provider)
            .await?
        {
            return Err(AppError::Forbidden(format!(
                "plugin_disabled: provider plugin '{provider}' is disabled in space '{space_id}'"
            )));
        }
        return Ok(());
    }

    let explicit_extensions = services
        .core
        .plugins
        .explicit_extension_states(principal.org_id, Some(space_id))
        .await?;
    if let Some(&enabled) = explicit_extensions.get(provider) {
        if enabled {
            return Ok(());
        }
        return Err(AppError::Forbidden(format!(
            "plugin_disabled: provider plugin '{provider}' is disabled in space '{space_id}'"
        )));
    }

    let wire_plugins = services.wire.list_plugins_with_manifests().await;
    let is_healthy_wire = wire_plugins
        .iter()
        .any(|(info, _)| info.plugin_id == provider && info.healthy);
    if is_healthy_wire {
        return Ok(());
    }

    Err(AppError::Forbidden(format!(
        "plugin_disabled: provider plugin '{provider}' is not enabled in space '{space_id}'"
    )))
}

/// Pure catalog builder assembling `node_types` and `page_templates` from resolved space plugin
/// states and connected Wire v2 manifests.
#[must_use]
pub fn build_workspace_create_options(
    workspace_enabled: bool,
    tables_enabled: bool,
    wire_plugins: &[(WirePluginInfo, Option<ManifestV2>)],
    explicit_extension_states: &HashMap<String, bool>,
) -> WorkspaceCreateOptionsResponse {
    let mut node_types = Vec::new();

    if workspace_enabled {
        node_types.push(WorkspaceCreateNodeOption {
            provider_plugin: CORE_PLUGIN_WORKSPACE.to_string(),
            node_kind: "page".to_string(),
            group: WorkspaceCreateOptionGroup::Core,
            create_mode: WorkspaceCreateMode::InstantPage,
            title_zh: "空白文档".to_string(),
            title_en: "Blank Page".to_string(),
            description_zh: "撰写块级文档、笔记与嵌入式内容".to_string(),
            description_en: "Block notes, specs, and live embeds".to_string(),
            icon: "file-text".to_string(),
            supports_children: true,
        });
    }

    if tables_enabled {
        node_types.push(WorkspaceCreateNodeOption {
            provider_plugin: CORE_PLUGIN_TABLES.to_string(),
            node_kind: "table".to_string(),
            group: WorkspaceCreateOptionGroup::Core,
            create_mode: WorkspaceCreateMode::InstantTable,
            title_zh: "多维表格".to_string(),
            title_en: "Table".to_string(),
            description_zh: "网格、看板、画廊与日历多视图数据表".to_string(),
            description_en: "Grid, kanban, gallery, and calendar views".to_string(),
            icon: "table-2".to_string(),
            supports_children: true,
        });
    }

    if workspace_enabled {
        node_types.push(WorkspaceCreateNodeOption {
            provider_plugin: CORE_PLUGIN_WORKSPACE.to_string(),
            node_kind: "file".to_string(),
            group: WorkspaceCreateOptionGroup::Core,
            create_mode: WorkspaceCreateMode::UploadFile,
            title_zh: "上传文件".to_string(),
            title_en: "Upload File".to_string(),
            description_zh: "导入 PDF、图片或资料并挂入知识树".to_string(),
            description_en: "Import PDFs, images, or docs into the tree".to_string(),
            icon: "upload".to_string(),
            supports_children: false,
        });

        let mut seen_extensions = HashSet::new();

        for (info, manifest) in wire_plugins {
            if !info.healthy || PluginService::is_core_plugin(&info.plugin_id) {
                continue;
            }
            if explicit_extension_states.get(&info.plugin_id) == Some(&false) {
                continue;
            }
            if !seen_extensions.insert(info.plugin_id.clone()) {
                continue;
            }

            if let Some(desc) = media_plugin_descriptor(&info.plugin_id) {
                node_types.push(option_from_media_descriptor(&desc));
            } else if let Some(m) = manifest
                && m.ui_slots.contains(&UiSlot::WorkspaceNode)
            {
                node_types.push(option_from_wire_manifest(info, m));
            }
        }

        for desc in flagship_media_plugin_descriptors() {
            if explicit_extension_states.get(&desc.manifest.id) == Some(&true)
                && seen_extensions.insert(desc.manifest.id.clone())
            {
                node_types.push(option_from_media_descriptor(&desc));
            }
        }
    }

    WorkspaceCreateOptionsResponse {
        node_types,
        page_templates: default_page_templates(),
    }
}

/// Returns the four canonical Markdown starter templates offered inside empty workspace pages.
#[must_use]
pub fn default_page_templates() -> Vec<WorkspacePageTemplate> {
    vec![
        WorkspacePageTemplate {
            id: "meeting-notes".to_string(),
            icon: "calendar".to_string(),
            title_zh: "会议纪要".to_string(),
            title_en: "Meeting Notes".to_string(),
            description_zh: "议程、核心结论与跟进待办清单".to_string(),
            description_en: "Agenda, key decisions, and follow-up action items".to_string(),
            suggested_title_zh: "会议纪要".to_string(),
            suggested_title_en: "Meeting Notes".to_string(),
            content_markdown: [
                "## 会议概览",
                "",
                "- 时间：",
                "- 参会人：",
                "- 会议目标：",
                "",
                "## 讨论议程",
                "",
                "1. ",
                "",
                "## 核心结论",
                "",
                "- ",
                "",
                "## 跟进待办",
                "",
                "- [ ] 明确负责人与截止时间",
            ]
            .join("\n"),
        },
        WorkspacePageTemplate {
            id: "project-spec".to_string(),
            icon: "file-text".to_string(),
            title_zh: "方案规格".to_string(),
            title_en: "Project Spec".to_string(),
            description_zh: "背景目标、范围方案、里程碑与风险应对".to_string(),
            description_en: "Goals, scope, milestones, and risk mitigation".to_string(),
            suggested_title_zh: "方案规格".to_string(),
            suggested_title_en: "Project Spec".to_string(),
            content_markdown: [
                "## 背景与目标",
                "",
                "简述核心问题、目标用户与衡量指标。",
                "",
                "## 范围与方案",
                "",
                "- 核心能力：",
                "- 非目标边界：",
                "",
                "## 里程碑",
                "",
                "| 阶段 | 目标 | 负责人 | 截止日期 |",
                "| --- | --- | --- | --- |",
                "| M1 | 方案评审 | | |",
                "| M2 | 开发验收 | | |",
                "",
                "## 风险与应对",
                "",
                "- ",
            ]
            .join("\n"),
        },
        WorkspacePageTemplate {
            id: "weekly-review".to_string(),
            icon: "target".to_string(),
            title_zh: "周报复盘".to_string(),
            title_en: "Weekly Review".to_string(),
            description_zh: "本周进展、关键复盘、阻塞项与下周计划".to_string(),
            description_en: "Highlights, reflection, blockers, and next week's plan".to_string(),
            suggested_title_zh: "周报复盘".to_string(),
            suggested_title_en: "Weekly Review".to_string(),
            content_markdown: [
                "## 本周进展",
                "",
                "- ",
                "",
                "## 关键指标与复盘",
                "",
                "- 做得好的地方：",
                "- 需要改进的地方：",
                "",
                "## 阻塞与待协调",
                "",
                "- ",
                "",
                "## 下周计划",
                "",
                "- [ ] ",
            ]
            .join("\n"),
        },
        WorkspacePageTemplate {
            id: "decision-log".to_string(),
            icon: "check-square".to_string(),
            title_zh: "决策记录".to_string(),
            title_en: "Decision Log".to_string(),
            description_zh: "背景约束、备选方案对比、最终拍板与后续影响".to_string(),
            description_en: "Context, options considered, decision outcome, and consequences"
                .to_string(),
            suggested_title_zh: "决策记录".to_string(),
            suggested_title_en: "Decision Log".to_string(),
            content_markdown: [
                "## 决策背景",
                "",
                "- 状态：待评审 / 已采纳",
                "- 决策人：",
                "- 决策日期：",
                "",
                "## 备选方案对比",
                "",
                "| 方案 | 优势 | 劣势 / 风险 |",
                "| --- | --- | --- |",
                "| 方案 A | | |",
                "| 方案 B | | |",
                "",
                "## 最终结论",
                "",
                "- 采纳方案及核心理由：",
                "",
                "## 后续影响与跟进",
                "",
                "- [ ] ",
            ]
            .join("\n"),
        },
    ]
}

fn option_from_media_descriptor(desc: &MediaPluginDescriptor) -> WorkspaceCreateNodeOption {
    let description_zh = desc
        .manifest
        .description
        .as_ref()
        .and_then(pick_zh)
        .unwrap_or_else(|| desc.workspace_node.title_zh_cn.clone());
    let description_en = desc
        .manifest
        .description
        .as_ref()
        .and_then(pick_en)
        .unwrap_or_else(|| desc.workspace_node.title_en.clone());

    WorkspaceCreateNodeOption {
        provider_plugin: desc.manifest.id.clone(),
        node_kind: desc.workspace_node.kind.clone(),
        group: WorkspaceCreateOptionGroup::Extension,
        create_mode: WorkspaceCreateMode::PluginResource,
        title_zh: desc.workspace_node.title_zh_cn.clone(),
        title_en: desc.workspace_node.title_en.clone(),
        description_zh,
        description_en,
        icon: desc.workspace_node.icon.clone(),
        supports_children: true,
    }
}

fn option_from_wire_manifest(
    info: &WirePluginInfo,
    manifest: &ManifestV2,
) -> WorkspaceCreateNodeOption {
    let title_zh = pick_zh(&manifest.name).unwrap_or_else(|| info.plugin_id.clone());
    let title_en = pick_en(&manifest.name).unwrap_or_else(|| info.plugin_id.clone());
    let description_zh = manifest
        .description
        .as_ref()
        .and_then(pick_zh)
        .unwrap_or_else(|| format!("{title_zh} 扩展节点"));
    let description_en = manifest
        .description
        .as_ref()
        .and_then(pick_en)
        .unwrap_or_else(|| format!("{title_en} extension node"));
    let node_kind = derive_extension_node_kind(manifest);

    WorkspaceCreateNodeOption {
        provider_plugin: manifest.id.clone(),
        node_kind,
        group: WorkspaceCreateOptionGroup::Extension,
        create_mode: WorkspaceCreateMode::PluginResource,
        title_zh,
        title_en,
        description_zh,
        description_en,
        icon: DEFAULT_EXTENSION_ICON.to_string(),
        supports_children: true,
    }
}

fn derive_extension_node_kind(manifest: &ManifestV2) -> String {
    let slug = manifest.slug.trim();
    if !slug.is_empty() {
        return slug.to_string();
    }
    manifest
        .id
        .rsplit('.')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("resource")
        .to_string()
}

fn pick_zh(map: &HashMap<String, String>) -> Option<String> {
    map.get("zh-CN")
        .or_else(|| map.get("zh"))
        .or_else(|| map.get("en"))
        .or_else(|| map.values().next())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn pick_en(map: &HashMap<String, String>) -> Option<String> {
    map.get("en")
        .or_else(|| map.get("zh-CN"))
        .or_else(|| map.values().next())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_ext::{
        MANIFEST_SCHEMA_VERSION_V2, MEDIA_PLUGIN_PHOTOS, MEDIA_PLUGIN_WHITEBOARD, NetworkPolicy,
        PermissionsSpec, PluginCapabilitySlot, PluginDriver, PluginGrade, RuntimeSpec, RuntimeTier,
        TransportType,
    };

    use super::*;

    fn sample_wire_info(plugin_id: &str, healthy: bool) -> WirePluginInfo {
        WirePluginInfo {
            plugin_id: plugin_id.to_string(),
            version: "1.0.0".to_string(),
            capabilities: vec!["ui".to_string(), "data".to_string()],
            tools: Vec::new(),
            connected_at: Utc::now(),
            last_heartbeat_at: Some(Utc::now()),
            healthy,
        }
    }

    fn sample_wire_manifest(id: &str, slug: &str, ui_slots: Vec<UiSlot>) -> ManifestV2 {
        let mut name = HashMap::new();
        name.insert("zh-CN".to_string(), "架构图画布".to_string());
        name.insert("en".to_string(), "Diagram Canvas".to_string());
        let mut description = HashMap::new();
        description.insert("zh-CN".to_string(), "交互式系统架构图".to_string());
        description.insert(
            "en".to_string(),
            "Interactive architecture diagram".to_string(),
        );
        ManifestV2 {
            schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
            id: id.to_string(),
            slug: slug.to_string(),
            version: "1.0.0".to_string(),
            name,
            description: Some(description),
            license: "Apache-2.0".to_string(),
            runtime: RuntimeSpec {
                tier: RuntimeTier::Sidecar,
                transport: TransportType::UnixSocket,
                endpoint: None,
                healthcheck: None,
                rpc_timeout_sec: None,
            },
            permissions: PermissionsSpec {
                required_role: None,
                scopes: Vec::new(),
                egress_domains: Vec::new(),
                read: Vec::new(),
                write_via_hitl: Vec::new(),
                network: Some(NetworkPolicy::None),
            },
            vault_secrets: Vec::new(),
            events: None,
            public_routes: Vec::new(),
            resources: None,
            capabilities: vec!["ui".to_string()],
            tools: Vec::new(),
            grade: Some(PluginGrade::G1),
            driver: Some(PluginDriver::Sidecar),
            capability_slots: vec![PluginCapabilitySlot::Ui],
            ui_slots,
            widgets: Vec::new(),
            depends_on: vec![CORE_PLUGIN_WORKSPACE.to_string()],
            parent_plugin: Some(CORE_PLUGIN_WORKSPACE.to_string()),
        }
    }

    #[test]
    fn core_options_reflect_workspace_and_tables_and_never_emit_folder() {
        let all_on = build_workspace_create_options(true, true, &[], &HashMap::new());
        let kinds: Vec<&str> = all_on
            .node_types
            .iter()
            .map(|n| n.node_kind.as_str())
            .collect();
        assert_eq!(kinds, vec!["page", "table", "file"]);
        assert!(!kinds.contains(&"folder"));

        assert_eq!(all_on.node_types[0].provider_plugin, CORE_PLUGIN_WORKSPACE);
        assert_eq!(all_on.node_types[0].group, WorkspaceCreateOptionGroup::Core);
        assert_eq!(
            all_on.node_types[0].create_mode,
            WorkspaceCreateMode::InstantPage
        );
        assert_eq!(all_on.node_types[0].icon, "file-text");
        assert!(all_on.node_types[0].supports_children);

        assert_eq!(all_on.node_types[1].provider_plugin, CORE_PLUGIN_TABLES);
        assert_eq!(
            all_on.node_types[1].create_mode,
            WorkspaceCreateMode::InstantTable
        );
        assert_eq!(all_on.node_types[1].icon, "table-2");
        assert!(all_on.node_types[1].supports_children);

        assert_eq!(all_on.node_types[2].provider_plugin, CORE_PLUGIN_WORKSPACE);
        assert_eq!(
            all_on.node_types[2].create_mode,
            WorkspaceCreateMode::UploadFile
        );
        assert_eq!(all_on.node_types[2].icon, "upload");
        assert!(!all_on.node_types[2].supports_children);

        let tables_off = build_workspace_create_options(true, false, &[], &HashMap::new());
        let kinds_off: Vec<&str> = tables_off
            .node_types
            .iter()
            .map(|n| n.node_kind.as_str())
            .collect();
        assert_eq!(kinds_off, vec!["page", "file"]);

        let ws_off = build_workspace_create_options(false, true, &[], &HashMap::new());
        let kinds_ws_off: Vec<&str> = ws_off
            .node_types
            .iter()
            .map(|n| n.node_kind.as_str())
            .collect();
        assert_eq!(kinds_ws_off, vec!["table"]);
    }

    #[test]
    fn extension_options_include_healthy_workspace_node_plugins_and_explicit_media_plugins() {
        let custom_manifest =
            sample_wire_manifest("ext.diagram", "diagram", vec![UiSlot::WorkspaceNode]);
        let non_node_manifest =
            sample_wire_manifest("ext.inspector", "inspector", vec![UiSlot::Inspector]);
        let wb_manifest = media_plugin_descriptor(MEDIA_PLUGIN_WHITEBOARD).map(|d| d.manifest);

        let wire = vec![
            (sample_wire_info("ext.diagram", true), Some(custom_manifest)),
            (
                sample_wire_info("ext.inspector", true),
                Some(non_node_manifest),
            ),
            (
                sample_wire_info("ext.offline", false),
                Some(sample_wire_manifest(
                    "ext.offline",
                    "offline",
                    vec![UiSlot::WorkspaceNode],
                )),
            ),
            (sample_wire_info(MEDIA_PLUGIN_WHITEBOARD, true), wb_manifest),
        ];

        let mut explicit = HashMap::new();
        explicit.insert(MEDIA_PLUGIN_PHOTOS.to_string(), true);
        explicit.insert(MEDIA_PLUGIN_WHITEBOARD.to_string(), true);

        let resp = build_workspace_create_options(true, true, &wire, &explicit);
        let extensions: Vec<&WorkspaceCreateNodeOption> = resp
            .node_types
            .iter()
            .filter(|n| n.group == WorkspaceCreateOptionGroup::Extension)
            .collect();

        let ext_ids: Vec<&str> = extensions
            .iter()
            .map(|n| n.provider_plugin.as_str())
            .collect();
        assert_eq!(
            ext_ids,
            vec!["ext.diagram", MEDIA_PLUGIN_WHITEBOARD, MEDIA_PLUGIN_PHOTOS]
        );
        assert!(
            extensions
                .iter()
                .all(|e| e.create_mode == WorkspaceCreateMode::PluginResource)
        );
        assert_eq!(extensions[0].node_kind, "diagram");
        assert_eq!(extensions[0].title_zh, "架构图画布");
        assert_eq!(extensions[0].title_en, "Diagram Canvas");
        assert_eq!(extensions[1].node_kind, "whiteboard");
        assert_eq!(extensions[1].icon, "layout-grid");
        assert_eq!(extensions[2].node_kind, "photo");
        assert_eq!(extensions[2].icon, "image");

        // Explicit disable suppresses even a connected healthy Wire v2 plugin.
        let mut disabled = HashMap::new();
        disabled.insert("ext.diagram".to_string(), false);
        let resp_disabled = build_workspace_create_options(true, true, &wire, &disabled);
        assert!(
            !resp_disabled
                .node_types
                .iter()
                .any(|n| n.provider_plugin == "ext.diagram")
        );
    }

    #[test]
    fn starter_templates_and_wire_json_contract_match_spec()
    -> Result<(), Box<dyn std::error::Error>> {
        let resp = build_workspace_create_options(true, true, &[], &HashMap::new());
        let ids: Vec<&str> = resp.page_templates.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "meeting-notes",
                "project-spec",
                "weekly-review",
                "decision-log",
            ]
        );
        for tpl in &resp.page_templates {
            assert!(!tpl.icon.trim().is_empty());
            assert!(!tpl.title_zh.trim().is_empty());
            assert!(!tpl.title_en.trim().is_empty());
            assert!(!tpl.description_zh.trim().is_empty());
            assert!(!tpl.description_en.trim().is_empty());
            assert!(!tpl.suggested_title_zh.trim().is_empty());
            assert!(!tpl.suggested_title_en.trim().is_empty());
            assert!(tpl.content_markdown.contains("## "));
        }

        let json = serde_json::to_value(&resp)?;
        assert_eq!(json["node_types"][0]["group"], "core");
        assert_eq!(json["node_types"][0]["create_mode"], "instant_page");
        assert_eq!(json["node_types"][1]["create_mode"], "instant_table");
        assert_eq!(json["node_types"][2]["create_mode"], "upload_file");
        assert_eq!(json["page_templates"][3]["id"], "decision-log");
        assert_eq!(json["page_templates"][3]["suggested_title_zh"], "决策记录");
        assert_eq!(
            json["page_templates"][3]["suggested_title_en"],
            "Decision Log"
        );
        Ok(())
    }
}
