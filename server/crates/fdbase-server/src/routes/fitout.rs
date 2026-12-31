//! Fitout & RFC 7396 Overlay HTTP routes: declarative pack import, installation listing,
//! revision history, and L4 vendor / L5 tenant overlay patching.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_proto::{
    ApplyOverlayPatchRequest, ErrorBody, FitoutInstallId, FitoutInstallSummary,
    ImportFitoutRequest, OverlayRevisionSummary, OverlayUpgradeResult, SpaceId, SpaceRole,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/fitout/installs`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListFitoutInstallsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
}

/// Lists fitout installations in a space.
#[utoipa::path(
    get,
    path = "/api/v1/fitout/installs",
    tag = "Fitout",
    security(("bearer_auth" = [])),
    params(ListFitoutInstallsQuery),
    responses(
        (status = 200, description = "Fitout installations in space", body = [FitoutInstallSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found", body = ErrorBody)
    )
)]
pub async fn list_installs(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListFitoutInstallsQuery>,
) -> ApiResult<Json<Vec<FitoutInstallSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let installs = services
        .fitout
        .list_installs(&principal, query.space_id)
        .await?;
    Ok(Json(installs))
}

/// Fetches a single fitout installation by ID.
#[utoipa::path(
    get,
    path = "/api/v1/fitout/installs/{id}",
    tag = "Fitout",
    security(("bearer_auth" = [])),
    params(("id" = FitoutInstallId, Path, description = "Fitout installation ID")),
    responses(
        (status = 200, description = "Fitout installation summary", body = FitoutInstallSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Fitout installation not found", body = ErrorBody)
    )
)]
pub async fn get_install(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<FitoutInstallId>,
) -> ApiResult<Json<FitoutInstallSummary>> {
    let services = state.require_services()?;
    let install = services.fitout.get_install(&principal, id).await?;
    services
        .core
        .spaces
        .require_space_access(&principal, install.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(install))
}

/// Lists overlay patch revisions for a fitout installation.
#[utoipa::path(
    get,
    path = "/api/v1/fitout/installs/{id}/revisions",
    tag = "Fitout",
    security(("bearer_auth" = [])),
    params(("id" = FitoutInstallId, Path, description = "Fitout installation ID")),
    responses(
        (status = 200, description = "Overlay revisions", body = [OverlayRevisionSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Fitout installation not found", body = ErrorBody)
    )
)]
pub async fn list_revisions(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<FitoutInstallId>,
) -> ApiResult<Json<Vec<OverlayRevisionSummary>>> {
    let services = state.require_services()?;
    let install = services.fitout.get_install(&principal, id).await?;
    services
        .core
        .spaces
        .require_space_access(&principal, install.space_id, SpaceRole::Viewer)
        .await?;

    let revisions = services.fitout.list_revisions(&principal, id).await?;
    Ok(Json(revisions))
}

/// Imports and installs (or updates) a validated declarative fitout manifest in a space.
#[utoipa::path(
    post,
    path = "/api/v1/fitout/import",
    tag = "Fitout",
    security(("bearer_auth" = [])),
    request_body = ImportFitoutRequest,
    responses(
        (status = 201, description = "Fitout imported", body = FitoutInstallSummary),
        (status = 400, description = "Invalid manifest, CSS injection, or plaintext secret", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found", body = ErrorBody)
    )
)]
pub async fn import_fitout(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<ImportFitoutRequest>,
) -> ApiResult<(StatusCode, Json<FitoutInstallSummary>)> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let installed = services.fitout.import_fitout(&principal, req).await?;
    let target_id = installed.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "fitout.import",
            "fitout_install",
            Some(&target_id),
            json!({
                "pack_id": installed.pack_id,
                "version": installed.version,
                "asset_kind": installed.asset_kind,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(installed)))
}

/// Applies an RFC 7396 overlay patch at either the `L4Vendor` or `L5Tenant` layer.
#[utoipa::path(
    post,
    path = "/api/v1/fitout/installs/{id}/overlay",
    tag = "Fitout",
    security(("bearer_auth" = [])),
    params(("id" = FitoutInstallId, Path, description = "Fitout installation ID")),
    request_body = ApplyOverlayPatchRequest,
    responses(
        (status = 200, description = "Overlay applied", body = OverlayUpgradeResult),
        (status = 400, description = "Invalid patch, CSS injection, or plaintext secret", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Fitout installation not found", body = ErrorBody)
    )
)]
pub async fn apply_overlay(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<FitoutInstallId>,
    Json(req): Json<ApplyOverlayPatchRequest>,
) -> ApiResult<Json<OverlayUpgradeResult>> {
    let services = state.require_services()?;
    let existing = services.fitout.get_install(&principal, id).await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let layer = req.layer;
    let result = services
        .fitout
        .apply_overlay_patch(&principal, id, req)
        .await?;
    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "fitout.overlay.apply",
            "fitout_install",
            Some(&target_id),
            json!({
                "layer": layer,
                "version_before": result.version_before,
                "version_after": result.version_after,
                "vendor_keys_applied": result.vendor_keys_applied.len(),
                "tenant_l5_keys_preserved": result.tenant_l5_keys_preserved.len(),
            }),
            None,
        )
        .await;

    Ok(Json(result))
}
