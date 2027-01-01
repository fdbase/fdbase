//! Public/token Form View routes (`GET /api/v1/shares/{token}/form` and
//! `POST /api/v1/shares/{token}/form`) with strict field sanitization and zero record leakage.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use fdbase_mod_tables::{resolve_public_form_view, validate_public_form_submission};
use fdbase_proto::dto::plugins::CORE_PLUGIN_TABLES;
use fdbase_proto::dto::shares::ShareResourceKind;
use fdbase_proto::dto::tables::{
    CreateRecordRequest, PublicFormSubmitRequest, PublicFormSubmitResponse, PublicFormViewResponse,
};
use fdbase_proto::{AppError, ErrorBody, Principal, Role, SessionId, TableId, UserId};
use serde::Deserialize;
use serde_json::Value;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::bot_trigger_scheduler::fire_bot_event_triggers_async;
use crate::error::ApiResult;
use crate::routes::tables::publish_table_updated;
use crate::state::AppState;
use crate::workflow_scheduler::fire_table_row_workflow_event;

/// Optional query parameters for `GET /api/v1/shares/{token}/form`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct PublicFormQuery {
    /// Optional Form view ID when a table exposes multiple public forms.
    pub view_id: Option<String>,
    /// Optional share passcode (can also be sent via `X-Share-Passcode` header).
    pub passcode: Option<String>,
}

fn extract_share_passcode(
    headers: &HeaderMap,
    query_passcode: Option<&str>,
    body_passcode: Option<&str>,
) -> Option<String> {
    body_passcode
        .or(query_passcode)
        .or_else(|| {
            headers
                .get("x-share-passcode")
                .and_then(|v| v.to_str().ok())
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Fetches a sanitized public Form View schema by share token (zero records or internal IDs leaked).
#[utoipa::path(
    get,
    path = "/api/v1/shares/{token}/form",
    tag = "Shares",
    params(
        ("token" = String, Path, description = "Raw public share token"),
        PublicFormQuery
    ),
    responses(
        (status = 200, description = "Sanitized public form schema", body = PublicFormViewResponse),
        (status = 403, description = "Valid passcode required", body = ErrorBody),
        (status = 404, description = "Share link or public form view not found, expired, or revoked", body = ErrorBody)
    )
)]
pub async fn get_public_form(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
    Query(query): Query<PublicFormQuery>,
) -> ApiResult<Json<PublicFormViewResponse>> {
    let services = state.require_services()?;
    let passcode = extract_share_passcode(&headers, query.passcode.as_deref(), None);
    let verified = services
        .core
        .shares
        .resolve_public_share(&token, passcode.as_deref())
        .await?;

    if verified.resource_kind != ShareResourceKind::Table {
        return Err(AppError::NotFound("shared resource is not a table form".into()).into());
    }
    services
        .core
        .plugins
        .require_plugin_enabled(verified.org_id, Some(verified.space_id), CORE_PLUGIN_TABLES)
        .await?;

    let table_id = TableId::from_uuid(verified.resource_id);
    let detail = services
        .tables
        .get_table_unfiltered(verified.org_id, table_id)
        .await
        .map_err(|_| AppError::NotFound("shared table no longer exists".into()))?;
    if detail.table.space_id != verified.space_id {
        return Err(AppError::NotFound("shared table no longer exists".into()).into());
    }

    let resolved = resolve_public_form_view(&detail, query.view_id.as_deref())?;
    Ok(Json(PublicFormViewResponse {
        table_name: detail.table.name,
        view_id: resolved.view_id,
        form_config: resolved.form_config,
        fields: resolved.fields,
    }))
}

/// Submits a public Form View response by share token, creating a validated table record
/// and firing `TableUpdated`, bot `table.row_created`, and workflow triggers.
#[utoipa::path(
    post,
    path = "/api/v1/shares/{token}/form",
    tag = "Shares",
    params(
        ("token" = String, Path, description = "Raw public share token"),
        PublicFormQuery
    ),
    request_body = PublicFormSubmitRequest,
    responses(
        (status = 201, description = "Form submitted and record created", body = PublicFormSubmitResponse),
        (status = 400, description = "Validation error or uneditable field submitted", body = ErrorBody),
        (status = 403, description = "Valid passcode required", body = ErrorBody),
        (status = 404, description = "Share link or public form view not found, expired, or revoked", body = ErrorBody)
    )
)]
pub async fn submit_public_form(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
    Query(query): Query<PublicFormQuery>,
    Json(req): Json<PublicFormSubmitRequest>,
) -> ApiResult<(StatusCode, Json<PublicFormSubmitResponse>)> {
    let services = state.require_services()?;
    let passcode =
        extract_share_passcode(&headers, query.passcode.as_deref(), req.passcode.as_deref());
    let verified = services
        .core
        .shares
        .resolve_public_share(&token, passcode.as_deref())
        .await?;

    if verified.resource_kind != ShareResourceKind::Table {
        return Err(AppError::NotFound("shared resource is not a table form".into()).into());
    }
    services
        .core
        .plugins
        .require_plugin_enabled(verified.org_id, Some(verified.space_id), CORE_PLUGIN_TABLES)
        .await?;

    let table_id = TableId::from_uuid(verified.resource_id);
    let detail = services
        .tables
        .get_table_unfiltered(verified.org_id, table_id)
        .await
        .map_err(|_| AppError::NotFound("shared table no longer exists".into()))?;
    if detail.table.space_id != verified.space_id {
        return Err(AppError::NotFound("shared table no longer exists".into()).into());
    }

    let requested_view = req.view_id.as_deref().or(query.view_id.as_deref());
    let resolved = resolve_public_form_view(&detail, requested_view)?;
    let validated_map = validate_public_form_submission(&detail.fields, &resolved, &req.data)?;

    let share_principal = Principal {
        user_id: UserId::from_uuid(Uuid::nil()),
        org_id: verified.org_id,
        role: Role::Owner,
        email: String::new(),
        display_name: "public-form".to_string(),
        session_id: SessionId::from_uuid(Uuid::nil()),
    };

    let record = services
        .tables
        .create_record(
            &share_principal,
            table_id,
            CreateRecordRequest {
                data: Value::Object(validated_map),
                body_markdown: None,
                parent_record_id: None,
            },
        )
        .await?;

    publish_table_updated(
        services,
        &share_principal,
        verified.space_id,
        table_id,
        "record_created",
        Some(record.id),
        None,
    );
    fire_bot_event_triggers_async(
        Arc::clone(services),
        share_principal.clone(),
        verified.space_id,
        "table.row_created",
        format!(
            "Table '{}' ({}) row submitted via public form: {}",
            detail.table.name, table_id, record.id
        ),
    );
    fire_table_row_workflow_event(
        Arc::clone(services),
        share_principal,
        &detail.table,
        "tables.row.created",
        &record,
    );

    Ok((
        StatusCode::CREATED,
        Json(PublicFormSubmitResponse {
            record_id: record.id,
            row_seq: record.row_seq,
            success_message: resolved.success_message,
        }),
    ))
}
