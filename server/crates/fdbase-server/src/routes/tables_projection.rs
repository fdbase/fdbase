//! Lossless Obsidian Markdown + YAML Frontmatter projection HTTP routes for `core.tables`.

use axum::Json;
use axum::extract::{Path, State};
use fdbase_proto::dto::plugins::CORE_PLUGIN_TABLES;
use fdbase_proto::dto::tables::{RecordMarkdownProjection, TableObsidianExportResponse};
use fdbase_proto::{ErrorBody, RecordId, SpaceRole, TableId};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Exports all records in a structured table as Obsidian-compatible Markdown + YAML Frontmatter files.
#[utoipa::path(
    get,
    path = "/api/v1/tables/{id}/export/obsidian",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    responses(
        (status = 200, description = "Obsidian Markdown export bundle", body = TableObsidianExportResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
    )
)]
pub async fn export_obsidian_markdown(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
) -> ApiResult<Json<TableObsidianExportResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Viewer)
        .await?;

    let bundle = services
        .tables
        .export_obsidian_markdown(&principal, id)
        .await?;
    Ok(Json(bundle))
}

/// Projects a single table record as an Obsidian-compatible Markdown + YAML Frontmatter document.
#[utoipa::path(
    get,
    path = "/api/v1/tables/{id}/records/{record_id}/markdown",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        ("record_id" = RecordId, Path, description = "Record ID")
    ),
    responses(
        (status = 200, description = "Single record Markdown projection", body = RecordMarkdownProjection),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table or record not found", body = ErrorBody)
    )
)]
pub async fn export_record_markdown(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, record_id)): Path<(TableId, RecordId)>,
) -> ApiResult<Json<RecordMarkdownProjection>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Viewer)
        .await?;

    let projection = services
        .tables
        .export_record_markdown(&principal, id, record_id)
        .await?;
    Ok(Json(projection))
}
