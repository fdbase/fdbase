//! Extension hub HTTP routes: agent tool catalog (`GET /api/v1/tools`) and
//! cross-module global search (`GET /api/v1/search`).

use axum::Json;
use axum::extract::{Query, State};
use fdbase_proto::dto::plugins::plugin_id_for_module;
use fdbase_proto::{ErrorBody, GlobalSearchResponse, SpaceId, SpaceRole, ToolDescriptor};
use serde::Deserialize;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const DEFAULT_GLOBAL_SEARCH_LIMIT: i64 = 20;

/// Query parameters for `GET /api/v1/tools`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListToolsQuery {
    /// Optional space ID used to evaluate per-space Core Plugin toggles.
    pub space_id: Option<SpaceId>,
}

/// Query parameters for `GET /api/v1/search`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct GlobalSearchQuery {
    /// Search query string matched across conversations, KB documents, and data tables.
    pub q: String,
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Maximum number of aggregated hits to return (1..=100, default 20).
    pub limit: Option<i64>,
}

/// Lists all registered agent tool descriptors available to the caller, excluding tools
/// belonging to disabled Core Plugins for the current organization/space.
#[utoipa::path(
    get,
    path = "/api/v1/tools",
    tag = "Extensions",
    security(("bearer_auth" = [])),
    params(ListToolsQuery),
    responses(
        (status = 200, description = "Registered agent tools", body = [ToolDescriptor]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_tools(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListToolsQuery>,
) -> ApiResult<Json<Vec<ToolDescriptor>>> {
    let services = state.require_services()?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }
    let enabled_modules = services
        .core
        .plugins
        .enabled_module_ids(principal.org_id, query.space_id)
        .await?;
    let mut disabled_wire_modules = std::collections::HashSet::new();
    for (info, _) in services.wire.list_plugins_with_manifests().await {
        if !services
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, query.space_id, &info.plugin_id)
            .await?
        {
            disabled_wire_modules.insert(format!("wire:{}", info.plugin_id));
        }
    }
    let descriptors = services.tools.list_descriptors_filtered(|module_id| {
        if disabled_wire_modules.contains(module_id) {
            return false;
        }
        plugin_id_for_module(module_id).is_none() || enabled_modules.contains(module_id)
    });
    Ok(Json(descriptors))
}

/// Searches across enabled Conversations, Knowledge Base documents, and Data Tables,
/// returning canonical `fdb://` URI hits.
#[utoipa::path(
    get,
    path = "/api/v1/search",
    tag = "Extensions",
    security(("bearer_auth" = [])),
    params(GlobalSearchQuery),
    responses(
        (status = 200, description = "Aggregated global search hits", body = GlobalSearchResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn global_search(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<GlobalSearchQuery>,
) -> ApiResult<Json<GlobalSearchResponse>> {
    let services = state.require_services()?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }
    let enabled_modules = services
        .core
        .plugins
        .enabled_module_ids(principal.org_id, query.space_id)
        .await?;
    let limit = query.limit.unwrap_or(DEFAULT_GLOBAL_SEARCH_LIMIT);
    let disabled_spaces = if query.space_id.is_none() {
        services
            .core
            .plugins
            .disabled_module_spaces(principal.org_id)
            .await?
    } else {
        std::collections::HashMap::new()
    };
    let fetch_limit = if disabled_spaces.is_empty() {
        limit
    } else {
        100
    };
    let mut response = services
        .search
        .search_filtered(
            &principal,
            query.space_id,
            &query.q,
            fetch_limit,
            |module_id| {
                plugin_id_for_module(module_id).is_none() || enabled_modules.contains(module_id)
            },
        )
        .await?;
    if !disabled_spaces.is_empty() {
        response.hits.retain(|hit| {
            !disabled_spaces
                .get(&hit.module_id)
                .is_some_and(|spaces| spaces.contains(&hit.space_id))
        });
        let max_len = if limit <= 0 {
            usize::try_from(DEFAULT_GLOBAL_SEARCH_LIMIT).unwrap_or(20)
        } else {
            usize::try_from(limit.min(100)).unwrap_or(20)
        };
        if response.hits.len() > max_len {
            response.hits.truncate(max_len);
        }
    }
    Ok(Json(response))
}
