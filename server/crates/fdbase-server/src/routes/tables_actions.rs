//! Structured Tables Button Action Execution (`open_url`, `workflow`, `webhook`, `ai_fill`)
//! and AI Auto-Fill (`single` & `batch`, max 50 records) HTTP routes.

use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use chrono::Utc;
use fdbase_core::gateway::{GatewayChatMessage, StreamDelta};
use fdbase_mod_tables::{
    ButtonActionType, StrongFieldType, interpolate_button_url, parse_ai_field_options,
    parse_button_options,
};
use fdbase_platform::netsec::{build_safe_http_client, validate_outbound_url};
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKFLOWS;
use fdbase_proto::dto::tables::{
    AiFillRecordResponse, BatchAiFillFailure, BatchAiFillRequest, BatchAiFillResponse,
    TableFieldView, TableRecordView, TriggerTableButtonRequest, TriggerTableButtonResponse,
    UpdateRecordRequest,
};
use fdbase_proto::{
    AppError, ErrorBody, Principal, RecordId, SpaceId, SpaceRole, TableId, WorkflowId,
    WorkflowTriggerKind,
};
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::tables::{authorize_table_access, publish_table_updated};
use crate::routes::workflows::{handle_workflow_pending_approval, publish_workflow_run_event};
use crate::state::{AppState, RuntimeServices};

const MAX_BATCH_AI_FILL_RECORDS: usize = 50;
const WEBHOOK_TIMEOUT: Duration = Duration::from_secs(15);
const AI_FILL_TIMEOUT: Duration = Duration::from_secs(60);

/// Executes a `button` field action on a single table record (`open_url`, `workflow`,
/// `webhook`, or `ai_fill`), persists run metadata in the button cell, and emits `TableUpdated`.
#[utoipa::path(
    post,
    path = "/api/v1/tables/{id}/records/{record_id}/button/{field_key}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        ("record_id" = RecordId, Path, description = "Record ID"),
        ("field_key" = String, Path, description = "Button field key")
    ),
    request_body = TriggerTableButtonRequest,
    responses(
        (status = 200, description = "Button action executed", body = TriggerTableButtonResponse),
        (status = 400, description = "Invalid button configuration or target", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden or SSRF blocked", body = ErrorBody),
        (status = 404, description = "Table, field, or record not found", body = ErrorBody),
        (status = 503, description = "AI provider unavailable", body = ErrorBody)
    )
)]
pub async fn trigger_table_button(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, record_id, field_key)): Path<(TableId, RecordId, String)>,
    body: Option<Json<TriggerTableButtonRequest>>,
) -> ApiResult<Json<TriggerTableButtonResponse>> {
    let _req = body.map(|Json(v)| v).unwrap_or_default();
    let services = state.require_services()?;
    let existing = authorize_table_access(services, &principal, id, SpaceRole::Editor).await?;
    let detail = services.tables.get_table(&principal, id).await?;
    let field = detail
        .fields
        .iter()
        .find(|f| f.key == field_key)
        .ok_or_else(|| AppError::NotFound(format!("field '{field_key}' not found")))?;
    if StrongFieldType::from_field(field) != StrongFieldType::Button {
        return Err(
            AppError::BadRequest(format!("field '{field_key}' is not a button field")).into(),
        );
    }
    let opts = parse_button_options(&field.options_json)?;
    let record = services
        .tables
        .get_record(&principal, id, record_id)
        .await?;

    let now_rfc3339 = Utc::now().to_rfc3339();
    let response = match opts.action_type {
        ButtonActionType::OpenUrl => {
            let tpl = opts.url_template.as_deref().ok_or_else(|| {
                AppError::BadRequest("button open_url requires options_json.url_template".into())
            })?;
            let resolved_url = interpolate_button_url(tpl, &record.data)?;
            let cell_state = json!({
                "last_run_at": now_rfc3339,
                "status": "ok",
                "message": "opened url",
            });
            let updated_rec =
                persist_button_state(services, &principal, id, record_id, &field_key, cell_state)
                    .await?;
            TriggerTableButtonResponse {
                ok: true,
                action_type: "open_url".to_string(),
                resolved_url: Some(resolved_url),
                run_id: None,
                status_code: None,
                record: Some(updated_rec),
                message: Some("URL resolved".to_string()),
            }
        }
        ButtonActionType::Workflow => {
            let wf_raw = opts.workflow_id.as_deref().ok_or_else(|| {
                AppError::BadRequest("button workflow requires options_json.workflow_id".into())
            })?;
            let wf_uuid = Uuid::parse_str(wf_raw).map_err(|_| {
                AppError::BadRequest(format!("invalid workflow_id UUID '{wf_raw}'"))
            })?;
            let wf_id = WorkflowId::from_uuid(wf_uuid);
            let wf = services.workflows.get_workflow(&principal, wf_id).await?;
            if wf.space_id != existing.space_id {
                return Err(AppError::Forbidden(
                    "button workflow_id must belong to the same space as the table".into(),
                )
                .into());
            }
            services
                .core
                .plugins
                .require_plugin_enabled(principal.org_id, Some(wf.space_id), CORE_PLUGIN_WORKFLOWS)
                .await?;

            let exec = services
                .workflows
                .trigger_workflow_with_idempotency(
                    &principal,
                    wf_id,
                    WorkflowTriggerKind::Manual,
                    json!({
                        "table_id": id,
                        "record_id": record_id,
                        "data": record.data,
                    }),
                    None,
                )
                .await?;
            let run_detail = handle_workflow_pending_approval(services, &principal, exec).await?;
            publish_workflow_run_event(services, &run_detail);

            let run_uuid = run_detail.run.id.as_uuid();
            let status_str = run_detail.run.status.as_str().to_string();
            let cell_state = json!({
                "last_run_at": now_rfc3339,
                "status": status_str,
                "run_id": run_uuid.to_string(),
            });
            let updated_rec =
                persist_button_state(services, &principal, id, record_id, &field_key, cell_state)
                    .await?;
            TriggerTableButtonResponse {
                ok: true,
                action_type: "workflow".to_string(),
                resolved_url: None,
                run_id: Some(run_uuid),
                status_code: None,
                record: Some(updated_rec),
                message: Some(format!("Workflow run {run_uuid} ({status_str})")),
            }
        }
        ButtonActionType::Webhook => {
            let webhook_raw = opts.webhook_url.as_deref().ok_or_else(|| {
                AppError::BadRequest("button webhook requires options_json.webhook_url".into())
            })?;
            let validated_url = validate_outbound_url(webhook_raw, false)?;
            let client = build_safe_http_client(false, WEBHOOK_TIMEOUT)?;
            let payload = json!({
                "table_id": id,
                "space_id": existing.space_id,
                "record_id": record_id,
                "data": record.data,
            });
            let resp = client
                .post(validated_url)
                .json(&payload)
                .send()
                .await
                .map_err(|err| {
                    AppError::BadRequest(format!("button webhook request failed: {err}"))
                })?;
            let status_code = resp.status().as_u16();
            let ok = resp.status().is_success();
            let cell_state = json!({
                "last_run_at": now_rfc3339,
                "status": if ok { "ok" } else { "error" },
                "message": format!("HTTP {status_code}"),
            });
            let updated_rec =
                persist_button_state(services, &principal, id, record_id, &field_key, cell_state)
                    .await?;
            TriggerTableButtonResponse {
                ok,
                action_type: "webhook".to_string(),
                resolved_url: None,
                run_id: None,
                status_code: Some(status_code),
                record: Some(updated_rec),
                message: Some(format!("Webhook returned HTTP {status_code}")),
            }
        }
        ButtonActionType::AiFill => {
            let target_key = opts.target_field_key.as_deref().ok_or_else(|| {
                AppError::BadRequest("button ai_fill requires options_json.target_field_key".into())
            })?;
            let filled = execute_ai_fill_single(
                services,
                &principal,
                existing.space_id,
                id,
                record_id,
                target_key,
                &detail.fields,
            )
            .await?;
            let cell_state = json!({
                "last_run_at": now_rfc3339,
                "status": "ok",
                "message": format!("filled '{target_key}'"),
            });
            let updated_rec =
                persist_button_state(services, &principal, id, record_id, &field_key, cell_state)
                    .await?;
            TriggerTableButtonResponse {
                ok: true,
                action_type: "ai_fill".to_string(),
                resolved_url: None,
                run_id: None,
                status_code: None,
                record: Some(updated_rec),
                message: Some(format!("AI filled '{}'", filled.field_key)),
            }
        }
    };

    publish_table_updated(
        services,
        &principal,
        existing.space_id,
        id,
        "button_triggered",
        Some(record_id),
        Some(field.id),
    );
    Ok(Json(response))
}

/// Runs AI Auto-Fill on a single record's `ai_field` cell and persists the generated value.
#[utoipa::path(
    post,
    path = "/api/v1/tables/{id}/records/{record_id}/ai-fill/{field_key}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        ("record_id" = RecordId, Path, description = "Record ID"),
        ("field_key" = String, Path, description = "AI field key")
    ),
    responses(
        (status = 200, description = "AI cell populated", body = AiFillRecordResponse),
        (status = 400, description = "Field is not an ai_field or invalid config", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table, field, or record not found", body = ErrorBody),
        (status = 503, description = "No enabled LLM provider configured", body = ErrorBody)
    )
)]
pub async fn ai_fill_record(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, record_id, field_key)): Path<(TableId, RecordId, String)>,
) -> ApiResult<Json<AiFillRecordResponse>> {
    let services = state.require_services()?;
    let existing = authorize_table_access(services, &principal, id, SpaceRole::Editor).await?;
    let detail = services.tables.get_table(&principal, id).await?;
    let res = execute_ai_fill_single(
        services,
        &principal,
        existing.space_id,
        id,
        record_id,
        &field_key,
        &detail.fields,
    )
    .await?;
    publish_table_updated(
        services,
        &principal,
        existing.space_id,
        id,
        "ai_filled",
        Some(record_id),
        None,
    );
    Ok(Json(res))
}

/// Runs AI Auto-Fill across a batch of up to 50 records for a single `ai_field` column.
#[utoipa::path(
    post,
    path = "/api/v1/tables/{id}/ai-fill/{field_key}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        ("field_key" = String, Path, description = "AI field key")
    ),
    request_body = BatchAiFillRequest,
    responses(
        (status = 200, description = "Batch AI auto-fill results", body = BatchAiFillResponse),
        (status = 400, description = "Invalid batch size or field configuration", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table or field not found", body = ErrorBody),
        (status = 503, description = "No enabled LLM provider configured", body = ErrorBody)
    )
)]
pub async fn ai_fill_batch(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, field_key)): Path<(TableId, String)>,
    Json(req): Json<BatchAiFillRequest>,
) -> ApiResult<Json<BatchAiFillResponse>> {
    if req.record_ids.len() > MAX_BATCH_AI_FILL_RECORDS {
        return Err(AppError::BadRequest(format!(
            "batch ai-fill supports at most {MAX_BATCH_AI_FILL_RECORDS} records per request"
        ))
        .into());
    }
    let services = state.require_services()?;
    let existing = authorize_table_access(services, &principal, id, SpaceRole::Editor).await?;
    let detail = services.tables.get_table(&principal, id).await?;

    // Validate field & provider availability up-front so empty/missing provider returns 503 immediately.
    let _field = require_ai_field(&detail.fields, &field_key)?;
    let _provider_id = resolve_enabled_provider_id(services, &principal).await?;

    let mut updated = Vec::new();
    let mut failed = Vec::new();
    for record_id in req.record_ids {
        match execute_ai_fill_single(
            services,
            &principal,
            existing.space_id,
            id,
            record_id,
            &field_key,
            &detail.fields,
        )
        .await
        {
            Ok(item) => updated.push(item.record),
            Err(err) => failed.push(BatchAiFillFailure {
                record_id,
                error: err.to_string(),
            }),
        }
    }

    if !updated.is_empty() {
        publish_table_updated(
            services,
            &principal,
            existing.space_id,
            id,
            "ai_filled_batch",
            None,
            None,
        );
    }

    Ok(Json(BatchAiFillResponse {
        field_key,
        updated,
        failed,
    }))
}

async fn persist_button_state(
    services: &RuntimeServices,
    principal: &Principal,
    table_id: TableId,
    record_id: RecordId,
    field_key: &str,
    cell_state: Value,
) -> Result<TableRecordView, AppError> {
    let mut patch = Map::new();
    patch.insert(field_key.to_string(), cell_state);
    services
        .tables
        .update_record(
            principal,
            table_id,
            record_id,
            UpdateRecordRequest {
                data: Value::Object(patch),
                body_markdown: None,
                expected_version: None,
                parent_record_id: None,
                clear_parent: None,
            },
        )
        .await
}

fn require_ai_field<'a>(
    fields: &'a [TableFieldView],
    field_key: &str,
) -> Result<&'a TableFieldView, AppError> {
    let field = fields
        .iter()
        .find(|f| f.key == field_key)
        .ok_or_else(|| AppError::NotFound(format!("field '{field_key}' not found")))?;
    if StrongFieldType::from_field(field) != StrongFieldType::AiField {
        return Err(AppError::BadRequest(format!(
            "field '{field_key}' is not an ai_field"
        )));
    }
    Ok(field)
}

async fn resolve_enabled_provider_id(
    services: &RuntimeServices,
    principal: &Principal,
) -> Result<fdbase_proto::ProviderId, AppError> {
    let providers = services.core.gateway.list_providers(principal).await?;
    providers
        .iter()
        .find(|p| p.enabled && p.is_default)
        .or_else(|| providers.iter().find(|p| p.enabled))
        .map(|p| p.id)
        .ok_or_else(|| {
            AppError::ServiceUnavailable(
                "no enabled LLM provider is configured for AI Auto-Fill; configure a provider in Settings -> Gateway".into(),
            )
        })
}

async fn execute_ai_fill_single(
    services: &RuntimeServices,
    principal: &Principal,
    space_id: SpaceId,
    table_id: TableId,
    record_id: RecordId,
    field_key: &str,
    fields: &[TableFieldView],
) -> Result<AiFillRecordResponse, AppError> {
    let field = require_ai_field(fields, field_key)?;
    let opts = parse_ai_field_options(&field.options_json)?;
    let provider_id = resolve_enabled_provider_id(services, principal).await?;
    let record = services
        .tables
        .get_record(principal, table_id, record_id)
        .await?;

    let context_map =
        build_source_context_map(&record.data, field_key, fields, &opts.source_fields);
    let context_json =
        serde_json::to_string_pretty(&context_map).unwrap_or_else(|_| "{}".to_string());

    let system_prompt = "<role>You are an accurate structured-table AI cell generator.</role>\
<rules>Follow the user instruction strictly and output ONLY the final cell value with no markdown fences or extra commentary.</rules>";
    let user_prompt = format!(
        "<instruction>{}</instruction>\n<output_format>{}</output_format>\n<record_fields>\n{}\n</record_fields>",
        opts.prompt, opts.output_format, context_json
    );

    let messages = vec![
        GatewayChatMessage::text("system", system_prompt),
        GatewayChatMessage::text("user", user_prompt),
    ];

    let cancel = CancellationToken::new();
    let (event_tx, mut event_rx) = mpsc::channel::<StreamDelta>(64);
    let collector = tokio::spawn(async move {
        let mut buf = String::new();
        while let Some(ev) = event_rx.recv().await {
            if let StreamDelta::Text(chunk) = ev {
                buf.push_str(&chunk);
            }
        }
        buf
    });

    let call_fut = services.core.gateway.stream_chat_with_events(
        principal,
        Some(space_id),
        Some(provider_id),
        None,
        None,
        &messages,
        &[],
        cancel.clone(),
        event_tx,
    );

    let turn = tokio::time::timeout(AI_FILL_TIMEOUT, call_fut)
        .await
        .map_err(|_| AppError::ServiceUnavailable("AI Auto-Fill LLM request timed out".into()))?
        .map_err(|err| {
            AppError::ServiceUnavailable(format!("AI Auto-Fill LLM call failed: {err}"))
        })?;

    let streamed = collector.await.unwrap_or_default();
    let raw_output = if !streamed.trim().is_empty() {
        streamed
    } else {
        turn.content
    };
    let generated_value = parse_ai_output(&raw_output, &opts.output_format);

    let mut patch = Map::new();
    patch.insert(field_key.to_string(), generated_value.clone());
    let updated_record = services
        .tables
        .update_record(
            principal,
            table_id,
            record_id,
            UpdateRecordRequest {
                data: Value::Object(patch),
                body_markdown: None,
                expected_version: None,
                parent_record_id: None,
                clear_parent: None,
            },
        )
        .await?;

    Ok(AiFillRecordResponse {
        record: updated_record,
        field_key: field_key.to_string(),
        value: generated_value,
    })
}

fn build_source_context_map(
    record_data: &Value,
    target_field_key: &str,
    fields: &[TableFieldView],
    source_fields: &[String],
) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(obj) = record_data.as_object() else {
        return out;
    };
    if !source_fields.is_empty() {
        for key in source_fields {
            if key != target_field_key
                && let Some(v) = obj.get(key)
                && !v.is_null()
            {
                out.insert(key.clone(), v.clone());
            }
        }
        return out;
    }
    for f in fields {
        if f.key == target_field_key || StrongFieldType::from_field(f) == StrongFieldType::Button {
            continue;
        }
        if let Some(v) = obj.get(&f.key)
            && !v.is_null()
            && v.as_str().map(str::trim).is_none_or(|s| !s.is_empty())
        {
            out.insert(f.key.clone(), v.clone());
        }
    }
    out
}

fn parse_ai_output(raw: &str, output_format: &str) -> Value {
    let trimmed = raw.trim();
    if output_format == "json" {
        let stripped = trimmed
            .strip_prefix("```json")
            .or_else(|| trimmed.strip_prefix("```"))
            .and_then(|s| s.strip_suffix("```"))
            .map(str::trim)
            .unwrap_or(trimmed);
        if let Ok(parsed) = serde_json::from_str::<Value>(stripped) {
            return parsed;
        }
    }
    Value::String(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use fdbase_platform::netsec::validate_outbound_url;
    use serde_json::json;

    use super::*;

    #[test]
    fn button_webhook_ssrf_guard_blocks_private_loopback_and_imds() {
        for blocked in [
            "http://127.0.0.1:8080/hook",
            "http://localhost/hook",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.5/internal",
            "http://192.168.1.10/admin",
            "http://metadata.google.internal/computeMetadata/v1/",
            "file:///etc/passwd",
        ] {
            assert!(
                validate_outbound_url(blocked, false).is_err(),
                "expected SSRF target '{blocked}' to be blocked"
            );
        }
        assert!(validate_outbound_url("https://hooks.example.com/tables", false).is_ok());
    }

    #[test]
    fn ai_output_parser_extracts_json_and_trims_text() {
        assert_eq!(
            parse_ai_output("  hello world  ", "text"),
            json!("hello world")
        );
        assert_eq!(
            parse_ai_output("```json\n{\"priority\":\"P0\"}\n```", "json"),
            json!({ "priority": "P0" })
        );
    }
}
