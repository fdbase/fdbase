//! Public first-run setup wizard routes, P2-1 60-second onboarding handlers, and C17 SAS device
//! authorization re-exports.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use fdbase_proto::dto::bots::{
    BotPluginBindingInput, BotSummary, BotTriggerDto, CreateBotRequest, CreateBotTriggerRequest,
    SetBotPluginBindingsRequest,
};
use fdbase_proto::dto::gateway::{CreateProviderRequest, ProviderSummary};
use fdbase_proto::dto::setup::{SetupInitRequest, SetupInitResponse, SetupStatusResponse};
use fdbase_proto::{AppError, ErrorBody, Principal, ProviderKind, Role, SpaceId};
use serde::{Deserialize, Serialize};
use tracing::info;
use utoipa::ToSchema;

use crate::auth::{AuthPrincipal, extract_client_metadata};
use crate::error::ApiResult;
use crate::state::AppState;

#[path = "setup_sas.rs"]
mod setup_sas;
pub use setup_sas::{
    AuthorizedDeviceRecord, DeviceExitMode, DeviceExitRequest, DeviceExitResponse,
    OnboardingDutyBotPreset, OnboardingPresetsResponse, SAS_CHALLENGE_TTL_SECS, SasApproveRequest,
    SasApproveResponse, SasCommitRequest, SasCommitResponse, SasGrantState, SasGrantStore,
    SasRevealRequest, SasRevealResponse, builtin_onboarding_presets, compute_sas_commitment,
    derive_sas_code, device_exit, global_sas_store, sas_approve, sas_commit, sas_reveal,
    setup_onboarding_presets, setup_sas_router,
};

/// Sub-router mounting public setup wizard, P2-1 60-second onboarding, and C17 SAS endpoints.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/setup/status", get(setup_status))
        .route("/api/v1/setup/init", post(setup_init))
        .route("/api/v1/setup/templates", get(list_setup_templates))
        .route(
            "/api/v1/setup/templates/bootstrap",
            post(bootstrap_setup_templates),
        )
        .route(
            "/api/v1/setup/import-local-providers",
            post(import_local_providers),
        )
        .merge(setup_sas::setup_sas_router_with_state(global_sas_store()))
}

/// Default Cron trigger definition bundled inside a preset duty bot template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PresetBotTriggerTemplate {
    pub name: String,
    pub kind: String,
    pub cron_expr: String,
    pub prompt_template: String,
    pub enabled: bool,
    pub require_hitl: bool,
}

/// Safe plugin capability binding bundled inside a preset duty bot template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PresetBotPermissionBinding {
    pub plugin_id: String,
    pub plugin_driver: String,
    pub allowed_capabilities: Vec<String>,
    pub required_role: String,
    pub hitl_required: bool,
}

/// Ready-to-run practical duty bot template offered during 60-second first-run onboarding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PresetBotTemplate {
    pub template_id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub avatar_emoji: String,
    pub system_prompt: String,
    pub harness_engine: String,
    pub permission_matrix: Vec<PresetBotPermissionBinding>,
    pub default_trigger: PresetBotTriggerTemplate,
}

/// Response returned by `GET /api/v1/setup/templates`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SetupTemplatesResponse {
    pub templates: Vec<PresetBotTemplate>,
}

/// Request payload for `POST /api/v1/setup/templates/bootstrap`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BootstrapSetupTemplatesRequest {
    pub space_id: SpaceId,
    /// Optional subset of `template_id`s to instantiate; when omitted or empty, installs all 2 defaults.
    #[serde(default)]
    pub template_ids: Vec<String>,
    /// Optional model override applied to instantiated preset bots.
    #[serde(default)]
    pub model: Option<String>,
}

/// Single instantiated preset bot + trigger receipt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BootstrappedPresetBot {
    pub template_id: String,
    pub bot: BotSummary,
    pub trigger: BotTriggerDto,
    pub bindings_applied: usize,
}

/// Response returned by `POST /api/v1/setup/templates/bootstrap`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BootstrapSetupTemplatesResponse {
    pub space_id: SpaceId,
    pub created: Vec<BootstrappedPresetBot>,
}

/// Single locally detected AI provider candidate submitted for Vault-encrypted import.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DetectedLocalProviderInput {
    /// Local tool source label (e.g. `"ollama"`, `"zcode"`, `"claude_code"`, `"codex"`).
    pub source_tool: String,
    pub name: String,
    pub kind: ProviderKind,
    pub base_url: String,
    pub default_model: String,
    #[serde(default)]
    pub models: Option<Vec<String>>,
    /// Raw API key encrypted immediately into Vault (AES-256-GCM) and NEVER logged or echoed.
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub is_default: Option<bool>,
}

/// Batch request payload for `POST /api/v1/setup/import-local-providers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ImportLocalProvidersRequest {
    pub providers: Vec<DetectedLocalProviderInput>,
    /// When true, skips entries whose `(name, base_url)` already exists in the org.
    #[serde(default = "default_true")]
    pub skip_duplicates: bool,
}

const fn default_true() -> bool {
    true
}

/// Redacted per-provider import outcome (never exposes raw API keys).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ImportedProviderResult {
    pub source_tool: String,
    pub name: String,
    pub kind: ProviderKind,
    pub status: String,
    pub api_key_hint: Option<String>,
    pub provider: Option<ProviderSummary>,
    pub reason: Option<String>,
}

/// Redacted batch import summary returned by `POST /api/v1/setup/import-local-providers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ImportLocalProvidersResponse {
    pub imported_count: usize,
    pub skipped_count: usize,
    pub failed_count: usize,
    pub results: Vec<ImportedProviderResult>,
}

fn require_org_admin(principal: &Principal) -> Result<(), AppError> {
    if matches!(principal.role, Role::Owner | Role::Admin) {
        Ok(())
    } else {
        Err(AppError::Forbidden(
            "organization owner or admin role is required".into(),
        ))
    }
}

/// Produces a strictly redacted key hint (e.g., `"sk-***abcd"` or `"***"`), never returning the
/// full secret or enough prefix/suffix material to reconstruct short keys.
#[must_use]
pub fn redact_api_key_hint(raw_key: Option<&str>) -> Option<String> {
    let trimmed = raw_key.map(str::trim).filter(|s| !s.is_empty())?;
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return Some("***".to_string());
    }
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    Some(format!("***{suffix}"))
}

/// Returns the built-in catalog of 2 ready-to-run practical duty bot templates for 60-second setup.
#[must_use]
pub fn preset_bot_templates() -> Vec<PresetBotTemplate> {
    vec![
        PresetBotTemplate {
            template_id: "daily-workspace-briefing".to_string(),
            slug: "daily-briefing-bot".to_string(),
            name: "每日工作区简报 Bot".to_string(),
            description: "工作日早晨自动汇总今日日程、进行中任务与最新知识库变更，生成精炼晨报。".to_string(),
            avatar_emoji: "☀️".to_string(),
            system_prompt: "你是「每日工作区简报 Bot」，负责在只读权限下巡检工作区日程、项目任务与知识库近期更新。输出结构化晨报：1) 今日关键日程与会议准备；2) 高优阻塞项与到期任务；3) 昨日新增或更新的核心文档摘要。严禁编造不存在的数据，所有结论须引用真实记录标题。".to_string(),
            harness_engine: "zeroclaw".to_string(),
            permission_matrix: vec![
                PresetBotPermissionBinding {
                    plugin_id: "core.calendar".to_string(),
                    plugin_driver: "builtin".to_string(),
                    allowed_capabilities: vec!["calendar.events.list".to_string()],
                    required_role: "member".to_string(),
                    hitl_required: false,
                },
                PresetBotPermissionBinding {
                    plugin_id: "core.projects".to_string(),
                    plugin_driver: "builtin".to_string(),
                    allowed_capabilities: vec!["projects.tasks.list".to_string()],
                    required_role: "member".to_string(),
                    hitl_required: false,
                },
                PresetBotPermissionBinding {
                    plugin_id: "core.kb".to_string(),
                    plugin_driver: "builtin".to_string(),
                    allowed_capabilities: vec!["kb.documents.list".to_string(), "kb.documents.search".to_string()],
                    required_role: "member".to_string(),
                    hitl_required: false,
                },
            ],
            default_trigger: PresetBotTriggerTemplate {
                name: "工作日 09:00 晨报巡检".to_string(),
                kind: "cron".to_string(),
                cron_expr: "0 9 * * 1-5".to_string(),
                prompt_template: "请基于当前空间今日日程、未完成高优任务及近 24 小时知识库更新，生成一份 3 分钟可读完的每日工作区简报。".to_string(),
                enabled: true,
                require_hitl: false,
            },
        },
        PresetBotTemplate {
            template_id: "kb-organizer-todo-patrol".to_string(),
            slug: "kb-todo-patrol-bot".to_string(),
            name: "知识库整理与待办巡检 Bot".to_string(),
            description: "定期扫描未归类文档、过期草稿与逾期行动项，提出整理建议并在人工确认后执行归档。".to_string(),
            avatar_emoji: "🗂️".to_string(),
            system_prompt: "你是「知识库整理与待办巡检 Bot」，负责盘点知识库结构健康度与项目待办逾期情况。默认仅以只读方式生成整理清单、重复文档提醒与待办跟进建议；任何写操作（归档文档或更新任务状态）必须走人工确认（HITL），严禁静默删除数据。".to_string(),
            harness_engine: "zeroclaw".to_string(),
            permission_matrix: vec![
                PresetBotPermissionBinding {
                    plugin_id: "core.kb".to_string(),
                    plugin_driver: "builtin".to_string(),
                    allowed_capabilities: vec![
                        "kb.documents.list".to_string(),
                        "kb.documents.search".to_string(),
                    ],
                    required_role: "member".to_string(),
                    hitl_required: false,
                },
                PresetBotPermissionBinding {
                    plugin_id: "core.projects".to_string(),
                    plugin_driver: "builtin".to_string(),
                    allowed_capabilities: vec![
                        "projects.tasks.list".to_string(),
                        "projects.tasks.update".to_string(),
                    ],
                    required_role: "member".to_string(),
                    hitl_required: true,
                },
            ],
            default_trigger: PresetBotTriggerTemplate {
                name: "工作日 18:00 知识库与待办巡检".to_string(),
                kind: "cron".to_string(),
                cron_expr: "0 18 * * 1-5".to_string(),
                prompt_template: "请巡检当前空间的知识库文档与项目待办，列出：1) 超过 7 天未整理的草稿或孤立文档；2) 今日逾期或即将到期的待办事项；3) 建议的下一步整理动作。".to_string(),
                enabled: true,
                require_hitl: true,
            },
        },
    ]
}

/// Checks whether the FDBase instance has completed initial owner/org setup.
#[utoipa::path(
    get,
    path = "/api/v1/setup/status",
    tag = "Setup",
    responses(
        (status = 200, description = "Instance initialization status", body = SetupStatusResponse),
        (status = 500, description = "Internal error", body = ErrorBody)
    )
)]
pub async fn setup_status(State(state): State<AppState>) -> ApiResult<Json<SetupStatusResponse>> {
    let services = state.require_services()?;
    Ok(Json(services.core.setup.status().await?))
}

/// Atomically initializes the instance with the first organization, owner account, and default space.
#[utoipa::path(
    post,
    path = "/api/v1/setup/init",
    tag = "Setup",
    request_body = SetupInitRequest,
    responses(
        (status = 201, description = "Instance initialized", body = SetupInitResponse),
        (status = 400, description = "Invalid setup request", body = ErrorBody),
        (status = 409, description = "Instance is already initialized", body = ErrorBody)
    )
)]
pub async fn setup_init(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SetupInitRequest>,
) -> ApiResult<(StatusCode, Json<SetupInitResponse>)> {
    let services = state.require_services()?;
    let (user_agent, ip_addr) = extract_client_metadata(&headers);
    let resp = services
        .core
        .setup
        .initialize(req, user_agent.as_deref(), ip_addr.as_deref())
        .await?;
    Ok((StatusCode::CREATED, Json(resp)))
}

/// Returns the catalog of built-in ready-to-run duty bot templates for 60-second onboarding.
#[utoipa::path(
    get,
    path = "/api/v1/setup/templates",
    tag = "Setup",
    responses(
        (status = 200, description = "Preset duty bot template catalog", body = SetupTemplatesResponse)
    )
)]
pub async fn list_setup_templates() -> ApiResult<Json<SetupTemplatesResponse>> {
    Ok(Json(SetupTemplatesResponse {
        templates: preset_bot_templates(),
    }))
}

/// Instantiates selected (or all) preset duty bot templates with their safe RBAC matrices and
/// default Cron triggers inside the specified space.
#[utoipa::path(
    post,
    path = "/api/v1/setup/templates/bootstrap",
    tag = "Setup",
    security(("bearer_auth" = [])),
    request_body = BootstrapSetupTemplatesRequest,
    responses(
        (status = 201, description = "Preset duty bots initialized", body = BootstrapSetupTemplatesResponse),
        (status = 400, description = "Invalid template selection", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn bootstrap_setup_templates(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<BootstrapSetupTemplatesRequest>,
) -> ApiResult<(StatusCode, Json<BootstrapSetupTemplatesResponse>)> {
    require_org_admin(&principal)?;
    let services = state.require_services()?;

    let catalog = preset_bot_templates();
    let selected: Vec<PresetBotTemplate> = if req.template_ids.is_empty() {
        catalog
    } else {
        let mut chosen = Vec::new();
        for tid in &req.template_ids {
            let trimmed = tid.trim();
            let Some(found) = catalog.iter().find(|t| t.template_id == trimmed) else {
                return Err(AppError::BadRequest(format!(
                    "unknown setup bot template_id '{trimmed}'"
                ))
                .into());
            };
            chosen.push(found.clone());
        }
        chosen
    };

    let mut created = Vec::with_capacity(selected.len());
    for tpl in selected {
        let bot = services
            .bots
            .create_bot(
                &principal,
                req.space_id,
                CreateBotRequest {
                    slug: tpl.slug.clone(),
                    name: tpl.name.clone(),
                    description: Some(tpl.description.clone()),
                    avatar_emoji: Some(tpl.avatar_emoji.clone()),
                    system_prompt: Some(tpl.system_prompt.clone()),
                    harness_engine: Some(tpl.harness_engine.clone()),
                    local_harness_binding: None,
                    model: req.model.clone(),
                    enabled: Some(true),
                },
            )
            .await?;

        let bindings_input: Vec<BotPluginBindingInput> = tpl
            .permission_matrix
            .iter()
            .map(|p| BotPluginBindingInput {
                plugin_id: p.plugin_id.clone(),
                plugin_driver: p.plugin_driver.clone(),
                allowed_capabilities: p.allowed_capabilities.clone(),
                required_role: Some(p.required_role.clone()),
                hitl_required: Some(p.hitl_required),
                enabled: Some(true),
            })
            .collect();
        let bindings = services
            .bots
            .set_plugin_bindings(
                &principal,
                req.space_id,
                bot.id,
                SetBotPluginBindingsRequest {
                    bindings: bindings_input,
                },
            )
            .await?;

        let trigger = services
            .bots
            .create_trigger(
                &principal,
                req.space_id,
                bot.id,
                CreateBotTriggerRequest {
                    name: tpl.default_trigger.name.clone(),
                    kind: tpl.default_trigger.kind.clone(),
                    cron_expr: Some(tpl.default_trigger.cron_expr.clone()),
                    event_type: None,
                    thread_id: None,
                    prompt_template: tpl.default_trigger.prompt_template.clone(),
                    sop_graph_json: None,
                    enabled: Some(tpl.default_trigger.enabled),
                    require_hitl: Some(tpl.default_trigger.require_hitl),
                    time_zone: None,
                    quiet_pass_enabled: None,
                    progress_note: None,
                },
            )
            .await?;

        created.push(BootstrappedPresetBot {
            template_id: tpl.template_id,
            bot,
            trigger,
            bindings_applied: bindings.len(),
        });
    }

    Ok((
        StatusCode::CREATED,
        Json(BootstrapSetupTemplatesResponse {
            space_id: req.space_id,
            created,
        }),
    ))
}

/// Batch-imports locally detected AI provider configurations into the organization gateway,
/// encrypting all API keys via Vault AES-256-GCM and returning strictly redacted summaries.
#[utoipa::path(
    post,
    path = "/api/v1/setup/import-local-providers",
    tag = "Setup",
    security(("bearer_auth" = [])),
    request_body = ImportLocalProvidersRequest,
    responses(
        (status = 200, description = "Redacted batch import summary", body = ImportLocalProvidersResponse),
        (status = 400, description = "Invalid import payload", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn import_local_providers(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<ImportLocalProvidersRequest>,
) -> ApiResult<Json<ImportLocalProvidersResponse>> {
    require_org_admin(&principal)?;
    if req.providers.is_empty() {
        return Err(AppError::BadRequest("providers list must not be empty".into()).into());
    }
    if req.providers.len() > 32 {
        return Err(AppError::BadRequest(
            "at most 32 providers may be imported per request".into(),
        )
        .into());
    }

    let services = state.require_services()?;
    let existing = services.core.gateway.list_providers(&principal).await?;

    let mut imported_count = 0usize;
    let mut skipped_count = 0usize;
    let mut failed_count = 0usize;
    let mut results = Vec::with_capacity(req.providers.len());

    for candidate in req.providers {
        let name_trimmed = candidate.name.trim().to_string();
        let url_trimmed = candidate.base_url.trim().to_string();
        let source_tool = candidate.source_tool.trim().to_string();
        let api_key_hint = redact_api_key_hint(candidate.api_key.as_deref());

        if req.skip_duplicates
            && existing.iter().any(|p| {
                p.name.eq_ignore_ascii_case(&name_trimmed)
                    || p.base_url.eq_ignore_ascii_case(&url_trimmed)
            })
        {
            skipped_count += 1;
            results.push(ImportedProviderResult {
                source_tool,
                name: name_trimmed,
                kind: candidate.kind,
                status: "skipped_duplicate".to_string(),
                api_key_hint,
                provider: None,
                reason: Some("provider with matching name or base_url already exists".to_string()),
            });
            continue;
        }

        let create_req = CreateProviderRequest {
            name: name_trimmed.clone(),
            kind: candidate.kind,
            base_url: url_trimmed,
            default_model: candidate.default_model.trim().to_string(),
            models: candidate.models,
            api_key: candidate.api_key,
            clone_secret_from_provider_id: None,
            is_default: candidate.is_default,
            enabled: Some(true),
            extra_headers: None,
            extra_body: None,
            model_overrides: None,
            sort_order: None,
        };

        match services
            .core
            .gateway
            .create_provider(&principal, create_req)
            .await
        {
            Ok(summary) => {
                imported_count += 1;
                // Strictly log metadata only — NEVER log raw API keys.
                info!(
                    org_id = %principal.org_id,
                    provider_id = %summary.id,
                    source_tool = %source_tool,
                    kind = %summary.kind.as_str(),
                    has_api_key = summary.has_api_key,
                    "imported local AI provider into encrypted Vault"
                );
                results.push(ImportedProviderResult {
                    source_tool,
                    name: summary.name.clone(),
                    kind: summary.kind,
                    status: "imported".to_string(),
                    api_key_hint,
                    provider: Some(summary),
                    reason: None,
                });
            }
            Err(err) => {
                failed_count += 1;
                results.push(ImportedProviderResult {
                    source_tool,
                    name: name_trimmed,
                    kind: candidate.kind,
                    status: "failed".to_string(),
                    api_key_hint,
                    provider: None,
                    reason: Some(sanitize_import_error(&err)),
                });
            }
        }
    }

    Ok(Json(ImportLocalProvidersResponse {
        imported_count,
        skipped_count,
        failed_count,
        results,
    }))
}

/// Ensures error messages surfaced in batch import summaries never leak secrets.
fn sanitize_import_error(err: &AppError) -> String {
    match err {
        AppError::BadRequest(msg) => msg.clone(),
        AppError::Forbidden(msg) => msg.clone(),
        AppError::Conflict(msg) => msg.clone(),
        _ => "failed to store provider configuration securely".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_bot_templates_define_two_safe_duty_bots_with_cron_and_rbac() {
        let templates = preset_bot_templates();
        assert_eq!(templates.len(), 2);

        let briefing = &templates[0];
        assert_eq!(briefing.template_id, "daily-workspace-briefing");
        assert_eq!(briefing.default_trigger.kind, "cron");
        assert!(!briefing.default_trigger.cron_expr.is_empty());
        assert!(!briefing.system_prompt.trim().is_empty());
        assert!(
            briefing
                .permission_matrix
                .iter()
                .all(|b| !b.hitl_required && !b.allowed_capabilities.is_empty()),
            "daily briefing bot should be strictly read-only without needing HITL"
        );

        let patrol = &templates[1];
        assert_eq!(patrol.template_id, "kb-organizer-todo-patrol");
        assert_eq!(patrol.default_trigger.kind, "cron");
        assert!(patrol.default_trigger.require_hitl);
        assert!(
            patrol
                .permission_matrix
                .iter()
                .any(|b| b.plugin_id == "core.projects" && b.hitl_required),
            "patrol bot write capability must require HITL approval"
        );
    }

    #[test]
    fn redact_api_key_hint_never_leaks_plaintext_secret() {
        assert_eq!(redact_api_key_hint(None), None);
        assert_eq!(redact_api_key_hint(Some("   ")), None);
        assert_eq!(redact_api_key_hint(Some("short")), Some("***".to_string()));
        assert_eq!(
            redact_api_key_hint(Some("12345678")),
            Some("***".to_string())
        );

        let secret = "sk-live-super-secret-value-9876";
        let hint = redact_api_key_hint(Some(secret));
        assert_eq!(hint, Some("***9876".to_string()));
        if let Some(h) = hint {
            assert!(!h.contains("super-secret"));
            assert!(!h.contains("sk-live"));
        }
    }
}
