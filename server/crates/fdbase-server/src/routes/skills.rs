//! Space `SKILL.md` management and static security scanning routes.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_ext::scan_skill_markdown;
use fdbase_proto::dto::skills::{
    CreateSkillRequest, ScanSkillRequest, SkillScanReport, SkillSummary, UpdateSkillRequest,
};
use fdbase_proto::{AppError, ErrorBody, Role, SpaceId, SpaceRole};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/skills`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListSkillsQuery {
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
}

/// Lists Space `SKILL.md` entries visible to the caller (enforcing Space membership isolation).
#[utoipa::path(
    get,
    path = "/api/v1/skills",
    tag = "Skills",
    security(("bearer_auth" = [])),
    params(ListSkillsQuery),
    responses(
        (status = 200, description = "Space SKILL.md entries", body = [SkillSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_skills(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListSkillsQuery>,
) -> ApiResult<Json<Vec<SkillSummary>>> {
    let services = state.require_services()?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
        let items = services
            .skills
            .list_skills(principal.org_id, Some(space_id), None)
            .await?;
        return Ok(Json(items));
    }

    let items = if matches!(principal.role, Role::Owner | Role::Admin) {
        services
            .skills
            .list_skills(principal.org_id, None, None)
            .await?
    } else {
        let allowed: Vec<SpaceId> = services
            .core
            .spaces
            .list_accessible_space_ids(&principal)
            .await?
            .into_iter()
            .collect();
        services
            .skills
            .list_skills(principal.org_id, None, Some(&allowed))
            .await?
    };

    Ok(Json(items))
}

/// Creates a new Space `SKILL.md` entry after passing the static security scanner.
#[utoipa::path(
    post,
    path = "/api/v1/skills",
    tag = "Skills",
    security(("bearer_auth" = [])),
    request_body = CreateSkillRequest,
    responses(
        (status = 201, description = "Skill created", body = SkillSummary),
        (status = 400, description = "Invalid input or blocked by security scanner", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 409, description = "Skill slug already exists in space", body = ErrorBody)
    )
)]
pub async fn create_skill(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateSkillRequest>,
) -> ApiResult<(StatusCode, Json<SkillSummary>)> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;

    let created = services
        .skills
        .create_skill(principal.org_id, principal.user_id, req)
        .await?;

    let target_id = created.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(created.space_id),
            Some(principal.user_id),
            "skill.created",
            "space_skill",
            Some(&target_id),
            json!({ "slug": created.slug, "name": created.name }),
            None,
        )
        .await?;

    Ok((StatusCode::CREATED, Json(created)))
}

/// Updates an existing Space `SKILL.md` entry, re-running the security scanner if content changes.
#[utoipa::path(
    patch,
    path = "/api/v1/skills/{id}",
    tag = "Skills",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Skill ID")),
    request_body = UpdateSkillRequest,
    responses(
        (status = 200, description = "Skill updated", body = SkillSummary),
        (status = 400, description = "Invalid input or blocked by security scanner", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Skill not found", body = ErrorBody)
    )
)]
pub async fn update_skill(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateSkillRequest>,
) -> ApiResult<Json<SkillSummary>> {
    let services = state.require_services()?;
    let space_id = services
        .skills
        .get_skill_space_id(principal.org_id, id)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("skill '{id}' not found")))?;

    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let updated = services
        .skills
        .update_skill(principal.org_id, id, req)
        .await?;

    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(updated.space_id),
            Some(principal.user_id),
            "skill.updated",
            "space_skill",
            Some(&target_id),
            json!({ "slug": updated.slug, "enabled": updated.enabled }),
            None,
        )
        .await?;

    Ok(Json(updated))
}

/// Deletes a Space `SKILL.md` entry.
#[utoipa::path(
    delete,
    path = "/api/v1/skills/{id}",
    tag = "Skills",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Skill ID")),
    responses(
        (status = 204, description = "Skill deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Skill not found", body = ErrorBody)
    )
)]
pub async fn delete_skill(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let space_id = services
        .skills
        .get_skill_space_id(principal.org_id, id)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("skill '{id}' not found")))?;

    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let deleted_space = services.skills.delete_skill(principal.org_id, id).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(deleted_space),
            Some(principal.user_id),
            "skill.deleted",
            "space_skill",
            Some(&target_id),
            json!({}),
            None,
        )
        .await?;

    Ok(StatusCode::NO_CONTENT)
}

/// Runs the static `SKILL.md` security scanner on arbitrary Markdown content without persisting it.
#[utoipa::path(
    post,
    path = "/api/v1/skills/scan",
    tag = "Skills",
    security(("bearer_auth" = [])),
    request_body = ScanSkillRequest,
    responses(
        (status = 200, description = "Static security scan report", body = SkillScanReport),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn scan_skill(
    AuthPrincipal(_principal): AuthPrincipal,
    Json(req): Json<ScanSkillRequest>,
) -> ApiResult<Json<SkillScanReport>> {
    Ok(Json(scan_skill_markdown(&req.content_md)))
}
