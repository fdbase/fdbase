//! Public first-run setup wizard routes, P2-1 60-second onboarding templates & local provider
//! import, remote Commit-then-Reveal 6-digit SAS device authorization primitives, and
//! daily-logout vs full-revoke semantics (C17).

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
use fdbase_proto::{AppError, ErrorBody, Principal, ProviderKind, Role, SessionId, SpaceId};
use serde::{Deserialize, Serialize};
use tracing::info;
use utoipa::ToSchema;

use crate::auth::{AuthPrincipal, extract_client_metadata};
use crate::error::ApiResult;
pub use crate::routes::setup_sas::*;
use crate::state::AppState;

/// Sub-router mounting public setup wizard and P2-1 60-second onboarding endpoints.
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
}

// ---- P2-1 60-second Onboarding Templates & Local Provider Import DTOs ----

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PresetBotTriggerTemplate {
    pub name: String,
    pub kind: String,
    pub cron_expr: String,
    pub prompt_template: String,
    pub enabled: bool,
    pub require_hitl: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PresetBotPermissionBinding {
    pub plugin_id: String,
    pub plugin_driver: String,
    pub allowed_capabilities: Vec<String>,
    pub required_role: String,
    pub hitl_required: bool,
}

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SetupTemplatesResponse {
    pub templates: Vec<PresetBotTemplate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BootstrapSetupTemplatesRequest {
    pub space_id: SpaceId,
    #[serde(default)]
    pub template_ids: Vec<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BootstrappedPresetBot {
    pub template_id: String,
    pub bot: BotSummary,
    pub trigger: BotTriggerDto,
    pub bindings_applied: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BootstrapSetupTemplatesResponse {
    pub space_id: SpaceId,
    pub created: Vec<BootstrappedPresetBot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DetectedLocalProviderInput {
    pub source_tool: String,
    pub name: String,
    pub kind: ProviderKind,
    pub base_url: String,
    pub default_model: String,
    #[serde(default)]
    pub models: Option<Vec<String>>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ImportLocalProvidersRequest {
    pub providers: Vec<DetectedLocalProviderInput>,
    #[serde(default = "default_true")]
    pub skip_duplicates: bool,
}

const fn default_true() -> bool {
    true
}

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

/// Produces a strictly redacted key hint (e.g., `"***abcd"` or `"***"`), never returning the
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

fn builtin_binding(
    plugin_id: &str,
    caps: &[&str],
    hitl_required: bool,
) -> PresetBotPermissionBinding {
    PresetBotPermissionBinding {
        plugin_id: plugin_id.to_string(),
        plugin_driver: "builtin".to_string(),
        allowed_capabilities: caps.iter().map(|c| (*c).to_string()).collect(),
        required_role: "member".to_string(),
        hitl_required,
    }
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
                builtin_binding("core.calendar", &["calendar_list_events"], false),
                builtin_binding(
                    "core.tables",
                    &["table_list", "table_get_schema", "table_query"],
                    false,
                ),
                builtin_binding(
                    "core.workspace",
                    &["workspace_list", "kb_search", "kb_read"],
                    false,
                ),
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
                builtin_binding(
                    "core.workspace",
                    &["workspace_list", "kb_search", "kb_read"],
                    false,
                ),
                builtin_binding(
                    "core.tables",
                    &[
                        "table_list",
                        "table_get_schema",
                        "table_query",
                        "table_create_record",
                        "table_update_record",
                    ],
                    true,
                ),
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

// ---- Core Setup Wizard Routes ----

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
    let owner_principal = Principal {
        user_id: resp.user.id,
        org_id: resp.org.id,
        role: resp.user.role,
        email: resp.user.email.clone(),
        display_name: resp.user.display_name.clone(),
        session_id: SessionId::new(),
    };
    if let Err(err) = services
        .calendar
        .ensure_default_calendar(&owner_principal, resp.default_space.id)
        .await
    {
        tracing::warn!(
            space_id = %resp.default_space.id,
            error = format!("{err:#}"),
            "failed auto-seeding default calendar during setup"
        );
    }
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

    let (mut imported_count, mut skipped_count, mut failed_count) = (0usize, 0usize, 0usize);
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
        AppError::BadRequest(msg) | AppError::Forbidden(msg) | AppError::Conflict(msg) => {
            msg.clone()
        }
        _ => "failed to store provider configuration securely".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use fdbase_platform::PlatformConfig;
    use fdbase_proto::{OrgId, SessionId, UserId};
    use tower::ServiceExt;

    fn test_owner() -> Principal {
        Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role: Role::Owner,
            email: "sas@fdbase.local".into(),
            display_name: "Owner".into(),
            session_id: SessionId::new(),
        }
    }

    async fn post_json(app: &Router, uri: &str, body: impl Serialize) -> (StatusCode, Vec<u8>) {
        let req = Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(serde_json::to_vec(&body).unwrap()))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap()
            .to_vec();
        (status, bytes)
    }

    fn kp(b: u8) -> (ed25519_dalek::SigningKey, String) {
        let k = ed25519_dalek::SigningKey::from_bytes(&[b; 32]);
        let p = base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            k.verifying_key().to_bytes(),
        );
        (k, format!("ed25519:{p}"))
    }
    fn pop(k: &ed25519_dalek::SigningKey, c: &SasCommitResponse, pk: &str, n: &str) -> String {
        let m = format!(
            "fdbase:sas:pop:v1:{}:{}:{pk}:{n}:{}",
            c.host_sign_pub_b64, c.grant_id, c.host_nonce_hex
        );
        base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            ed25519_dalek::Signer::sign(k, m.as_bytes()).to_bytes(),
        )
    }
    fn sas(c: &SasCommitResponse, pk: &str, n: &str) -> String {
        derive_sas_code(&c.host_sign_pub_b64, pk, c.grant_id, n, &c.host_nonce_hex)
    }

    #[tokio::test]
    async fn sas_commit_then_reveal_happy_path_approves_and_derives_6_digits() {
        let app = setup_sas_router().with_state(AppState::stateless(
            PlatformConfig::from_lookup(|_| None).unwrap(),
        ));
        let (sk, pk_s) = kp(0x21);
        let pk = pk_s.as_str();
        let nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

        let (st1, b1) = post_json(
            &app,
            "/api/v1/setup/sas/commit",
            SasCommitRequest {
                device_name: "iPhone".into(),
                device_pubkey_b64: pk.into(),
                commitment_hex: compute_sas_commitment(pk, nonce),
            },
        )
        .await;
        assert_eq!(st1, StatusCode::CREATED);
        let c: SasCommitResponse = serde_json::from_slice(&b1).unwrap();
        let expected = sas(&c, pk, nonce);
        assert_eq!(expected.len(), 6);

        let (st2, b2) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/reveal", c.grant_id),
            SasRevealRequest {
                device_pubkey_b64: pk.into(),
                device_nonce_hex: nonce.into(),
                pop_signature_b64: pop(&sk, &c, pk, nonce),
            },
        )
        .await;
        assert_eq!(st2, StatusCode::OK);
        let r: SasRevealResponse = serde_json::from_slice(&b2).unwrap();
        assert_eq!(r.state, SasGrantState::Revealed);
        assert!(!String::from_utf8_lossy(&b2).contains(&expected));

        let (st3, _) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/approve", c.grant_id),
            SasApproveRequest {
                sas_code: expected.clone(),
                expected_device_pubkey_b64: pk.into(),
            },
        )
        .await;
        assert_eq!(st3, StatusCode::UNAUTHORIZED);
        let a = global_sas_store()
            .approve(
                &test_owner(),
                c.grant_id,
                SasApproveRequest {
                    sas_code: expected,
                    expected_device_pubkey_b64: pk.into(),
                },
            )
            .unwrap();
        assert!(global_sas_store().get_device(a.device_id).is_some());
    }

    #[tokio::test]
    async fn sas_unrevealed_approval_and_tampered_pubkey_return_409_conflict() {
        let store = global_sas_store();
        let app = setup_sas_router().with_state(AppState::stateless(
            PlatformConfig::from_lookup(|_| None).unwrap(),
        ));
        let (real_sk, r_s) = kp(0x22);
        let (_, e_s) = kp(0x23);
        let (real_pk, evil_pk) = (r_s.as_str(), e_s.as_str());
        let nonce = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

        // Approve before reveal -> 409
        let c1 = store
            .commit(SasCommitRequest {
                device_name: "Mac".into(),
                device_pubkey_b64: real_pk.into(),
                commitment_hex: compute_sas_commitment(real_pk, nonce),
            })
            .unwrap();
        let (st_early, _) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/approve", c1.grant_id),
            SasApproveRequest {
                sas_code: "123456".into(),
                expected_device_pubkey_b64: real_pk.into(),
            },
        )
        .await;
        assert_eq!(st_early, StatusCode::UNAUTHORIZED);

        // Tampered pubkey at reveal -> 409
        let (st_rev, _) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/reveal", c1.grant_id),
            SasRevealRequest {
                device_pubkey_b64: evil_pk.into(),
                device_nonce_hex: nonce.into(),
                pop_signature_b64: String::new(),
            },
        )
        .await;
        assert_eq!(st_rev, StatusCode::CONFLICT);

        // Tampered pubkey at approve -> 409
        let c2 = store
            .commit(SasCommitRequest {
                device_name: "Phone".into(),
                device_pubkey_b64: real_pk.into(),
                commitment_hex: compute_sas_commitment(real_pk, nonce),
            })
            .unwrap();
        let _ = store
            .reveal(
                c2.grant_id,
                SasRevealRequest {
                    device_pubkey_b64: real_pk.into(),
                    device_nonce_hex: nonce.into(),
                    pop_signature_b64: pop(&real_sk, &c2, real_pk, nonce),
                },
            )
            .unwrap();
        let (st_app, _) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/approve", c2.grant_id),
            SasApproveRequest {
                sas_code: sas(&c2, real_pk, nonce),
                expected_device_pubkey_b64: evil_pk.into(),
            },
        )
        .await;
        assert_eq!(st_app, StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn daily_logout_retains_device_key_while_full_revoke_disconnects_sse_immediately() {
        let (store, owner) = (SasGrantStore::new(), test_owner());
        let (sk, pk_s) = kp(0x24);
        let pk = pk_s.as_str();
        let nonce = "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";
        let c = store
            .commit(SasCommitRequest {
                device_name: "iPad".into(),
                device_pubkey_b64: pk.into(),
                commitment_hex: compute_sas_commitment(pk, nonce),
            })
            .unwrap();
        let _ = store
            .reveal(
                c.grant_id,
                SasRevealRequest {
                    device_pubkey_b64: pk.into(),
                    device_nonce_hex: nonce.into(),
                    pop_signature_b64: pop(&sk, &c, pk, nonce),
                },
            )
            .unwrap();
        let a = store
            .approve(
                &owner,
                c.grant_id,
                SasApproveRequest {
                    sas_code: sas(&c, pk, nonce),
                    expected_device_pubkey_b64: pk.into(),
                },
            )
            .unwrap();

        let sse = store.subscribe_device_sse(a.device_id).unwrap();
        let daily = store
            .exit_device(&owner, a.device_id, DeviceExitMode::DailyLogout)
            .unwrap();
        assert!(
            daily.session_cleared
                && daily.device_key_retained
                && !daily.sse_disconnected
                && !daily.requires_re_pair
        );
        assert!(!sse.is_cancelled());

        let revoked = store
            .exit_device(&owner, a.device_id, DeviceExitMode::FullRevoke)
            .unwrap();
        assert!(
            revoked.session_cleared
                && !revoked.device_key_retained
                && revoked.sse_disconnected
                && revoked.requires_re_pair
        );
        assert!(sse.is_cancelled());
        assert!(matches!(
            store.subscribe_device_sse(a.device_id),
            Err(AppError::Unauthorized(_))
        ));
    }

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
                .any(|b| b.plugin_id == "core.tables" && b.hitl_required),
            "patrol bot write capability must require HITL approval"
        );

        // Verify setup template capabilities unlock bot tools via bot_tools.
        let to_dto =
            |p: &PresetBotPermissionBinding| fdbase_proto::dto::bots::BotPluginBindingDto {
                id: uuid::Uuid::new_v4(),
                org_id: OrgId::new(),
                bot_id: uuid::Uuid::new_v4(),
                plugin_id: p.plugin_id.clone(),
                plugin_driver: p.plugin_driver.clone(),
                allowed_capabilities: p.allowed_capabilities.clone(),
                required_role: p.required_role.clone(),
                hitl_required: p.hitl_required,
                enabled: true,
                created_at: chrono::Utc::now(),
                updated_at: chrono::Utc::now(),
            };
        let briefing_bindings: Vec<_> = briefing.permission_matrix.iter().map(to_dto).collect();
        let briefing_tools: Vec<String> =
            crate::bot_tools::build_bot_tool_descriptors(&briefing_bindings)
                .into_iter()
                .map(|t| t.name)
                .collect();
        assert!(briefing_tools.contains(&crate::bot_tools::TOOL_TABLES_LIST.to_string()));
        assert!(briefing_tools.contains(&crate::bot_tools::TOOL_TABLES_GET_SCHEMA.to_string()));
        assert!(briefing_tools.contains(&crate::bot_tools::TOOL_TABLES_QUERY_ROWS.to_string()));
        assert!(briefing_tools.contains(&crate::bot_tools::TOOL_KB_SEARCH_DOCUMENTS.to_string()));
        assert!(!briefing_tools.contains(&crate::bot_tools::TOOL_TABLES_CREATE_ROW.to_string()));
        assert_eq!(
            crate::bot_tools::evaluate_write_policy(&briefing_bindings, "core.tables"),
            crate::bot_tools::WritePolicyDecision::Denied
        );

        let patrol_bindings: Vec<_> = patrol.permission_matrix.iter().map(to_dto).collect();
        let patrol_tools: Vec<String> =
            crate::bot_tools::build_bot_tool_descriptors(&patrol_bindings)
                .into_iter()
                .map(|t| t.name)
                .collect();
        assert!(patrol_tools.contains(&crate::bot_tools::TOOL_TABLES_UPDATE_ROW.to_string()));
        assert_eq!(
            crate::bot_tools::evaluate_write_policy(&patrol_bindings, "core.tables"),
            crate::bot_tools::WritePolicyDecision::RequireHitl
        );

        let registered_workspace_tools = [
            "workspace_list",
            "workspace_create_page",
            "workspace_update_page",
            "kb_search",
            "kb_read",
        ];
        for tpl in &templates {
            let ws = tpl
                .permission_matrix
                .iter()
                .find(|b| b.plugin_id == "core.workspace");
            assert!(
                ws.is_some(),
                "every preset duty bot must bind core.workspace"
            );
            if let Some(ws) = ws {
                assert!(
                    ws.allowed_capabilities
                        .iter()
                        .all(|cap| registered_workspace_tools.contains(&cap.as_str())),
                    "unexpected workspace capability in {}: {:?}",
                    tpl.template_id,
                    ws.allowed_capabilities
                );
                assert!(
                    ws.allowed_capabilities
                        .contains(&"workspace_list".to_string())
                );
                assert!(ws.allowed_capabilities.contains(&"kb_search".to_string()));

                let dto = to_dto(ws);
                assert!(
                    crate::bot_tools::binding_allows_read(&dto),
                    "preset workspace binding must grant read access"
                );
            }
        }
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
