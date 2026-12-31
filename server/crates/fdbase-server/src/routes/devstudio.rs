//! DevStudio (`core.devstudio`) HTTP routes: diagnostic contract probes and bounded history.

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use fdbase_proto::dto::devstudio::{DevStudioProbeSummary, RunDevStudioProbeRequest};
use fdbase_proto::dto::plugins::CORE_PLUGIN_DEVSTUDIO;
use fdbase_proto::{ErrorBody, SpaceId, SpaceRole};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/devstudio/probes`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListDevStudioProbesQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
    /// Maximum number of probe records to return (1..=100, default 50).
    pub limit: Option<usize>,
}

/// Lists DevStudio diagnostic probes recorded in a space.
#[utoipa::path(
    get,
    path = "/api/v1/devstudio/probes",
    tag = "DevStudio",
    security(("bearer_auth" = [])),
    params(ListDevStudioProbesQuery),
    responses(
        (status = 200, description = "DevStudio probes in space", body = [DevStudioProbeSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_probes(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListDevStudioProbesQuery>,
) -> ApiResult<Json<Vec<DevStudioProbeSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(query.space_id),
            CORE_PLUGIN_DEVSTUDIO,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let probes = services
        .devstudio
        .list_probes(&principal, query.space_id, query.limit)
        .await?;
    Ok(Json(probes))
}

/// Executes a DevStudio diagnostic contract probe without persisting any ephemeral test secret.
#[utoipa::path(
    post,
    path = "/api/v1/devstudio/probes",
    tag = "DevStudio",
    security(("bearer_auth" = [])),
    request_body = RunDevStudioProbeRequest,
    responses(
        (status = 201, description = "Probe executed", body = DevStudioProbeSummary),
        (status = 400, description = "Unsupported probe_kind or invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn run_probe(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<RunDevStudioProbeRequest>,
) -> ApiResult<(StatusCode, Json<DevStudioProbeSummary>)> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_DEVSTUDIO)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let probe = services.devstudio.run_probe(&principal, req).await?;
    let target_id = probe.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "devstudio.probe.run",
            "devstudio_probe",
            Some(&target_id),
            json!({
                "probe_kind": probe.probe_kind,
                "ok": probe.ok,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(probe)))
}
