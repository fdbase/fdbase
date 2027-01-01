//! ADR-0006 P2 Memory Evolution HTTP routes (M1–M7 & E4/E5/E7):
//! - M1: Space `SKILL.md` memory policy read/write & builtin templates
//! - M2/M3: Built-in MemoryHub dreamer runs, trigger (silent skip when disabled), 1-click undo,
//!   team Space batch HITL partial/all/reject decisions, and user cross-space preference `opt-in`
//! - M4: Controlled external Markdown projection writeback through `MemoryHub` CAS (409 on conflict)
//! - M7: Batch memory import with redaction, injection rejection, fingerprint dedup & tombstone skip
//! - E4: Raw conversation history snippet search (`search-history`)
//! - E5: Enterprise Right-to-be-Forgotten (`forget-subject` / `rtbf/export`) with SHA-256 proof
//! - E7: 5 North-Star memory metrics (`metrics`)

use axum::Json;
use axum::extract::{Path, State};
use chrono::{DateTime, Utc};
use fdbase_ext::builtin_memory_policy_templates;
use fdbase_platform::memory::policy::MemoryWriteMode;
use fdbase_platform::memory::secrets::RedactMode;
use fdbase_proto::dto::memory::UpdateMemoryProviderConfigRequest;
use fdbase_proto::{AppError, ErrorBody, SpaceId, SpaceRole};
use serde::{Deserialize, Serialize};
use serde_json::json;
use utoipa::ToSchema;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

/* ==========================================================================
M1: Space Memory Policy DTOs & Handlers
========================================================================== */

/// Policy parse warning returned by `GET/PUT /api/v1/spaces/{space_id}/memory/policy`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryPolicyWarningView {
    pub field: String,
    pub message: String,
}

/// Builtin G0 `SKILL.md` memory policy template summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryPolicyTemplateView {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub write_mode: String,
    pub hot_token_cap: usize,
    pub auto_dream: bool,
    pub retention_days: u32,
    pub redact_mode: String,
    pub require_source_uri: bool,
    pub allowed_kinds: Vec<String>,
}

/// Resolved executable Space memory policy (aligned with `useMemoryHub.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryPolicyView {
    pub space_id: SpaceId,
    pub policy_slug: String,
    pub strategy_skill_slug: String,
    pub write_mode: String,
    pub hot_token_cap: usize,
    pub auto_dream: bool,
    pub retention_days: u32,
    pub redact_mode: String,
    pub require_source_uri: bool,
    pub allowed_kinds: Vec<String>,
    pub warnings: Vec<MemoryPolicyWarningView>,
    pub builtin_templates: Vec<MemoryPolicyTemplateView>,
    pub updated_at: Option<DateTime<Utc>>,
}

/// Request payload for `PUT /api/v1/spaces/{space_id}/memory/policy`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateMemoryPolicyRequest {
    /// Policy slug (e.g. `memory-default-personal`, `memory-enterprise-strict`, or custom Space skill slug).
    #[serde(alias = "strategy_skill_slug")]
    pub policy_slug: String,
}

pub(super) fn write_mode_str(mode: MemoryWriteMode) -> &'static str {
    match mode {
        MemoryWriteMode::AddOnlyAuto => "add_only_auto",
        MemoryWriteMode::HitlBatch => "hitl_batch",
        MemoryWriteMode::StrictHitl => "strict_hitl",
    }
}

pub(super) fn redact_mode_str(mode: RedactMode) -> &'static str {
    match mode {
        RedactMode::Strict => "strict",
        RedactMode::Balanced => "balanced",
    }
}

pub(super) fn build_builtin_template_views() -> Vec<MemoryPolicyTemplateView> {
    builtin_memory_policy_templates()
        .into_iter()
        .map(|tpl| {
            let parsed =
                fdbase_platform::memory::policy::parse_memory_policy_frontmatter(tpl.content_md);
            MemoryPolicyTemplateView {
                slug: tpl.slug.to_string(),
                name: tpl.name.to_string(),
                description: tpl.description.to_string(),
                write_mode: write_mode_str(parsed.policy.write_mode).to_string(),
                hot_token_cap: parsed.policy.hot_token_cap,
                auto_dream: parsed.policy.auto_dream,
                retention_days: parsed.policy.retention_days,
                redact_mode: redact_mode_str(parsed.policy.redact_mode).to_string(),
                require_source_uri: parsed.policy.require_source_uri,
                allowed_kinds: parsed.policy.allowed_kinds,
            }
        })
        .collect()
}

pub(super) async fn resolve_policy_view(
    services: &RuntimeServices,
    org_id: fdbase_proto::OrgId,
    space_id: SpaceId,
) -> Result<MemoryPolicyView, AppError> {
    let cfg = services
        .memory
        .get_provider_config(org_id, space_id)
        .await?;
    let parsed = services
        .memory
        .resolve_space_policy(org_id, space_id, None)
        .await?;
    let slug = if cfg.strategy_skill_slug.trim().is_empty() {
        fdbase_platform::memory::policy::MEMORY_DEFAULT_PERSONAL_SLUG.to_string()
    } else {
        cfg.strategy_skill_slug.clone()
    };

    Ok(MemoryPolicyView {
        space_id,
        policy_slug: slug.clone(),
        strategy_skill_slug: slug,
        write_mode: write_mode_str(parsed.policy.write_mode).to_string(),
        hot_token_cap: parsed.policy.hot_token_cap,
        auto_dream: parsed.policy.auto_dream,
        retention_days: parsed.policy.retention_days,
        redact_mode: redact_mode_str(parsed.policy.redact_mode).to_string(),
        require_source_uri: parsed.policy.require_source_uri,
        allowed_kinds: parsed.policy.allowed_kinds,
        warnings: parsed
            .warnings
            .into_iter()
            .map(|w| MemoryPolicyWarningView {
                field: w.field,
                message: w.message,
            })
            .collect(),
        builtin_templates: build_builtin_template_views(),
        updated_at: cfg.updated_at,
    })
}

/// Returns the resolved Space `SKILL.md` memory policy, parse warnings, and builtin templates.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/memory/policy",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Resolved Space memory policy", body = MemoryPolicyView),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn get_memory_policy(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<MemoryPolicyView>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;
    let view = resolve_policy_view(services, principal.org_id, space_id).await?;
    Ok(Json(view))
}

/// Updates the Space's bound `strategy_skill_slug` and returns the newly resolved policy.
#[utoipa::path(
    put,
    path = "/api/v1/spaces/{space_id}/memory/policy",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = UpdateMemoryPolicyRequest,
    responses(
        (status = 200, description = "Updated Space memory policy", body = MemoryPolicyView),
        (status = 400, description = "Invalid policy slug", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn update_memory_policy(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<UpdateMemoryPolicyRequest>,
) -> ApiResult<Json<MemoryPolicyView>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Admin)
        .await?;

    let slug = req.policy_slug.trim().to_string();
    if slug.is_empty() {
        return Err(AppError::BadRequest("policy_slug must not be empty".into()).into());
    }

    let current_cfg = services
        .memory
        .get_provider_config(principal.org_id, space_id)
        .await?;
    let _ = services
        .memory
        .update_provider_config(
            principal.org_id,
            space_id,
            Some(principal.user_id),
            UpdateMemoryProviderConfigRequest {
                active_driver: current_cfg.active_driver,
                mcp_server_id: current_cfg.mcp_server_id,
                strategy_skill_slug: Some(slug.clone()),
                hot_token_cap: None,
                index_token_cap: None,
                dreamer_enabled: None,
            },
        )
        .await?;

    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "memory.policy_updated",
            "space",
            Some(&space_id.to_string()),
            json!({ "policy_slug": slug }),
            None,
        )
        .await?;

    let view = resolve_policy_view(services, principal.org_id, space_id).await?;
    Ok(Json(view))
}

/* ==========================================================================
M2 & M3: Memory Dreamer Runs, Trigger, Undo, Batch Decide & Opt-In
========================================================================== */
