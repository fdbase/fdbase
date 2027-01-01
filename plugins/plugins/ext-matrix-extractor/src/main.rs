//! FDBase concurrent contract/invoice structured matrix field extractor sidecar.

mod extractor;
mod schema;

use std::collections::{HashMap, HashSet};
use std::env;
use std::sync::Arc;

use chrono::Utc;
use fdbase_plugin_sdk::{
    ManifestV2, SdkError, ToolDescriptor, ToolRiskLevel, WireClient, WireClientConfig,
    WireHttpInvokeParams, WireHttpInvokeResult, WireToolInvokeParams, WireToolResultParams,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

use crate::extractor::{
    BatchExtractRequest, ExtractedRow, ExtractorError, MAX_BATCH_BYTES, extract_batch_cancellable,
};
use crate::schema::{MatrixTableSchema, is_valid_table_name};

const EMBEDDED_MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");
const PLUGIN_ID: &str = "ext-matrix-extractor";
const TOOL_EXTRACT_BATCH: &str = "matrix_extract_batch";
const TOOL_VALIDATE_SCHEMA: &str = "matrix_validate_schema";
const TOOL_COMMIT_ROWS: &str = "matrix_commit_rows";
const HTTP_EXTRACT_PATH: &str = "/api/matrix/extract";
const HTTP_HEALTH_PATH: &str = "/healthz";
const MAX_COMMITTED_BATCHES_PER_SPACE: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ValidateSchemaInput {
    schema: MatrixTableSchema,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CommitRowsRequest {
    table_name: String,
    #[serde(default)]
    commit_id: Option<String>,
    #[serde(default)]
    allow_incomplete: bool,
    rows: Vec<ExtractedRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CommittedBatchRecord {
    commit_id: String,
    space_id: String,
    table_name: String,
    committed_rows: usize,
    incomplete_rows_committed: usize,
    committed_at: String,
    rows: Vec<ExtractedRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CommitRowsReceipt {
    commit_id: String,
    space_id: String,
    table_name: String,
    committed_rows: usize,
    incomplete_rows_committed: usize,
    committed_at: String,
    idempotent_replay: bool,
}

#[derive(Default)]
struct MatrixState {
    committed_by_space: RwLock<HashMap<String, Vec<CommittedBatchRecord>>>,
}

impl MatrixState {
    async fn commit_rows(
        &self,
        space_id: &str,
        req: CommitRowsRequest,
    ) -> Result<CommitRowsReceipt, String> {
        if !is_valid_table_name(&req.table_name) {
            return Err(format!(
                "invalid table_name '{}': must start with ASCII letter and contain only [a-zA-Z0-9_-]",
                req.table_name
            ));
        }
        if req.rows.is_empty() {
            return Err("rows must not be empty".to_string());
        }

        let mut seen_doc_ids: HashSet<&str> = HashSet::with_capacity(req.rows.len());
        for (idx, row) in req.rows.iter().enumerate() {
            let doc_id = row.doc_id.trim();
            if doc_id.is_empty() {
                return Err(format!("rows[{idx}].doc_id must not be empty"));
            }
            if !seen_doc_ids.insert(doc_id) {
                return Err(format!("duplicate doc_id '{doc_id}' in commit batch"));
            }
        }

        let incomplete_docs: Vec<String> = req
            .rows
            .iter()
            .filter(|r| !r.complete || !r.missing_required_fields.is_empty())
            .map(|r| {
                let missing: Vec<&str> = r
                    .missing_required_fields
                    .iter()
                    .map(|m| m.field_key.as_str())
                    .collect();
                format!("{} (missing: [{}])", r.doc_id, missing.join(", "))
            })
            .collect();

        if !req.allow_incomplete && !incomplete_docs.is_empty() {
            return Err(format!(
                "refusing to commit {} incomplete row(s) with allow_incomplete=false: {}",
                incomplete_docs.len(),
                incomplete_docs.join("; ")
            ));
        }

        let commit_id = req
            .commit_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("commit-{}", Uuid::new_v4()));

        let mut spaces = self.committed_by_space.write().await;
        let entries = spaces.entry(space_id.to_string()).or_default();

        if let Some(existing) = entries.iter().find(|rec| rec.commit_id == commit_id) {
            if existing.table_name != req.table_name {
                return Err(format!(
                    "commit_id '{commit_id}' was already committed to table '{}' and cannot be reused for table '{}'",
                    existing.table_name, req.table_name
                ));
            }
            return Ok(CommitRowsReceipt {
                commit_id: existing.commit_id.clone(),
                space_id: existing.space_id.clone(),
                table_name: existing.table_name.clone(),
                committed_rows: existing.committed_rows,
                incomplete_rows_committed: existing.incomplete_rows_committed,
                committed_at: existing.committed_at.clone(),
                idempotent_replay: true,
            });
        }

        let committed_at = Utc::now().to_rfc3339();
        let committed_rows = req.rows.len();
        let incomplete_rows_committed = incomplete_docs.len();

        let record = CommittedBatchRecord {
            commit_id: commit_id.clone(),
            space_id: space_id.to_string(),
            table_name: req.table_name.clone(),
            committed_rows,
            incomplete_rows_committed,
            committed_at: committed_at.clone(),
            rows: req.rows,
        };

        if entries.len() >= MAX_COMMITTED_BATCHES_PER_SPACE {
            entries.remove(0);
        }
        entries.push(record);

        Ok(CommitRowsReceipt {
            commit_id,
            space_id: space_id.to_string(),
            table_name: req.table_name,
            committed_rows,
            incomplete_rows_committed,
            committed_at,
            idempotent_replay: false,
        })
    }
}

fn load_embedded_manifest() -> Result<ManifestV2, SdkError> {
    let manifest: ManifestV2 = serde_json::from_str(EMBEDDED_MANIFEST_JSON)
        .map_err(|err| SdkError::InvalidManifest(format!("parse embedded manifest: {err}")))?;
    manifest.validate()?;
    Ok(manifest)
}

fn tool_descriptor_by_name(
    manifest: &ManifestV2,
    name: &str,
    expected_risk: ToolRiskLevel,
) -> Result<ToolDescriptor, SdkError> {
    let desc = manifest
        .tools
        .iter()
        .find(|t| t.name == name)
        .cloned()
        .ok_or_else(|| {
            SdkError::InvalidManifest(format!("manifest missing required tool '{name}'"))
        })?;
    if desc.risk_level != expected_risk {
        return Err(SdkError::InvalidManifest(format!(
            "tool '{name}' has unexpected risk_level {:?}, expected {:?}",
            desc.risk_level, expected_risk
        )));
    }
    Ok(desc)
}

async fn handle_extract_batch_tool(
    params: WireToolInvokeParams,
    cancel: CancellationToken,
) -> Result<WireToolResultParams, SdkError> {
    let request: BatchExtractRequest = match serde_json::from_value(params.arguments) {
        Ok(req) => req,
        Err(err) => {
            return Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: false,
                summary: format!("invalid matrix_extract_batch arguments: {err}"),
                result_json: json!({ "error": err.to_string() }),
            });
        }
    };

    match extract_batch_cancellable(request, cancel).await {
        Ok(result) => {
            let summary = format!(
                "extracted {} row(s) into '{}' ({} complete, {} incomplete, {} cells, {} missing required)",
                result.stats.total_documents,
                result.table_name,
                result.stats.complete_documents,
                result.stats.incomplete_documents,
                result.stats.total_cells_extracted,
                result.stats.total_missing_required
            );
            let result_json = serde_json::to_value(&result).map_err(|err| {
                SdkError::Protocol(format!("serialize matrix_extract_batch result: {err}"))
            })?;
            Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: true,
                summary,
                result_json,
            })
        }
        Err(ExtractorError::Cancelled) => Err(SdkError::Cancelled),
        Err(err) => Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: err.to_string(),
            result_json: json!({ "error": err.to_string() }),
        }),
    }
}

async fn handle_validate_schema_tool(
    params: WireToolInvokeParams,
) -> Result<WireToolResultParams, SdkError> {
    let schema = match serde_json::from_value::<ValidateSchemaInput>(params.arguments.clone()) {
        Ok(wrapper) => wrapper.schema,
        Err(_) => match serde_json::from_value::<MatrixTableSchema>(params.arguments) {
            Ok(direct) => direct,
            Err(err) => {
                return Ok(WireToolResultParams {
                    tool_name: Some(params.tool_name),
                    ok: false,
                    summary: format!("invalid matrix_validate_schema arguments: {err}"),
                    result_json: json!({ "error": err.to_string() }),
                });
            }
        },
    };

    let report = schema.diagnose();
    let summary = if report.valid {
        format!(
            "schema '{}' is valid ({} field(s), {} required)",
            report.table_name, report.field_count, report.required_field_count
        )
    } else {
        format!(
            "schema '{}' failed validation with {} issue(s)",
            report.table_name,
            report.issues.len()
        )
    };
    let result_json = serde_json::to_value(&report)
        .map_err(|err| SdkError::Protocol(format!("serialize schema validation report: {err}")))?;

    Ok(WireToolResultParams {
        tool_name: Some(params.tool_name),
        ok: report.valid,
        summary,
        result_json,
    })
}

async fn handle_commit_rows_tool(
    state: Arc<MatrixState>,
    params: WireToolInvokeParams,
) -> Result<WireToolResultParams, SdkError> {
    let req: CommitRowsRequest = match serde_json::from_value(params.arguments) {
        Ok(parsed) => parsed,
        Err(err) => {
            return Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: false,
                summary: format!("invalid matrix_commit_rows arguments: {err}"),
                result_json: json!({ "error": err.to_string() }),
            });
        }
    };

    match state.commit_rows(&params.space_id, req).await {
        Ok(receipt) => {
            let summary = if receipt.idempotent_replay {
                format!(
                    "replayed commit '{}' for table '{}' ({} row(s)) in space {}",
                    receipt.commit_id, receipt.table_name, receipt.committed_rows, receipt.space_id
                )
            } else {
                format!(
                    "committed {} row(s) into '{}' (commit_id '{}') in space {}",
                    receipt.committed_rows, receipt.table_name, receipt.commit_id, receipt.space_id
                )
            };
            let result_json = serde_json::to_value(&receipt)
                .map_err(|err| SdkError::Protocol(format!("serialize commit receipt: {err}")))?;
            Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: true,
                summary,
                result_json,
            })
        }
        Err(reason) => Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: reason.clone(),
            result_json: json!({ "error": reason }),
        }),
    }
}

async fn handle_http_request(
    req: WireHttpInvokeParams,
    version: &str,
    cancel: CancellationToken,
) -> Result<WireHttpInvokeResult, SdkError> {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());

    let method = req.method.to_ascii_uppercase();
    let path = req.path.trim_end_matches('/');
    let path = if path.is_empty() { "/" } else { path };

    match (method.as_str(), path) {
        ("GET", HTTP_HEALTH_PATH) => Ok(WireHttpInvokeResult {
            status: 200,
            headers,
            body: json!({
                "ok": true,
                "plugin": PLUGIN_ID,
                "version": version,
            })
            .to_string(),
        }),
        ("POST", HTTP_EXTRACT_PATH) => {
            let Some(raw_body) = req.body.as_deref() else {
                return Ok(WireHttpInvokeResult {
                    status: 400,
                    headers,
                    body: json!({ "error": "request body is required" }).to_string(),
                });
            };
            if raw_body.len() > MAX_BATCH_BYTES {
                return Ok(WireHttpInvokeResult {
                    status: 413,
                    headers,
                    body: json!({
                        "error": format!("request body exceeds max size of {MAX_BATCH_BYTES} bytes")
                    })
                    .to_string(),
                });
            }
            let payload: BatchExtractRequest = match serde_json::from_str(raw_body) {
                Ok(parsed) => parsed,
                Err(err) => {
                    return Ok(WireHttpInvokeResult {
                        status: 400,
                        headers,
                        body: json!({ "error": format!("invalid JSON payload: {err}") })
                            .to_string(),
                    });
                }
            };
            match extract_batch_cancellable(payload, cancel).await {
                Ok(result) => {
                    let body = serde_json::to_string(&result).map_err(|err| {
                        SdkError::Protocol(format!("serialize HTTP extract response: {err}"))
                    })?;
                    Ok(WireHttpInvokeResult {
                        status: 200,
                        headers,
                        body,
                    })
                }
                Err(ExtractorError::Cancelled) => Err(SdkError::Cancelled),
                Err(err) => Ok(WireHttpInvokeResult {
                    status: 400,
                    headers,
                    body: json!({ "error": err.to_string() }).to_string(),
                }),
            }
        }
        (_, HTTP_EXTRACT_PATH) => Ok(WireHttpInvokeResult {
            status: 405,
            headers,
            body: json!({ "error": "method not allowed; use POST /api/matrix/extract" })
                .to_string(),
        }),
        _ => Ok(WireHttpInvokeResult {
            status: 404,
            headers,
            body: json!({ "error": format!("route not found: {} {}", req.method, req.path) })
                .to_string(),
        }),
    }
}

fn build_wire_client(
    endpoint: String,
    token: String,
    plugin_id: String,
    version: String,
    manifest: ManifestV2,
    state: Arc<MatrixState>,
) -> Result<WireClient, SdkError> {
    let extract_desc =
        tool_descriptor_by_name(&manifest, TOOL_EXTRACT_BATCH, ToolRiskLevel::ReadOnly)?;
    let validate_desc =
        tool_descriptor_by_name(&manifest, TOOL_VALIDATE_SCHEMA, ToolRiskLevel::ReadOnly)?;
    let commit_desc = tool_descriptor_by_name(
        &manifest,
        TOOL_COMMIT_ROWS,
        ToolRiskLevel::WriteRequiresApproval,
    )?;

    let capabilities = manifest.capabilities.clone();
    let mut config = WireClientConfig::new(endpoint, token, plugin_id, version.clone());
    config.manifest = Some(manifest);
    config.capabilities = capabilities;

    let commit_state = Arc::clone(&state);
    let http_version = version.clone();
    let health_version = version;

    WireClient::builder(config)
        .tool(
            extract_desc,
            Arc::new(|params, cancel| {
                Box::pin(async move { handle_extract_batch_tool(params, cancel).await })
            }),
        )
        .tool(
            validate_desc,
            Arc::new(|params, cancel| {
                Box::pin(async move {
                    tokio::select! {
                        () = cancel.cancelled() => Err(SdkError::Cancelled),
                        res = handle_validate_schema_tool(params) => res,
                    }
                })
            }),
        )
        .tool(
            commit_desc,
            Arc::new(move |params, cancel| {
                let state_ref = Arc::clone(&commit_state);
                Box::pin(async move {
                    tokio::select! {
                        () = cancel.cancelled() => Err(SdkError::Cancelled),
                        res = handle_commit_rows_tool(state_ref, params) => res,
                    }
                })
            }),
        )
        .on_http(Arc::new(move |req, cancel| {
            let ver = http_version.clone();
            Box::pin(async move { handle_http_request(req, &ver, cancel).await })
        }))
        .on_health(Arc::new(move || {
            let ver = health_version.clone();
            Box::pin(async move {
                Ok(Value::Object(
                    [
                        ("ok".to_string(), Value::Bool(true)),
                        ("plugin".to_string(), Value::String(PLUGIN_ID.to_string())),
                        ("version".to_string(), Value::String(ver)),
                    ]
                    .into_iter()
                    .collect(),
                ))
            })
        }))
        .build()
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let manifest = load_embedded_manifest()?;
    let endpoint = env::var("FDBASE_WIRE_URL").map_err(|_| {
        SdkError::Protocol("FDBASE_WIRE_URL environment variable is required".to_string())
    })?;
    let token = env::var("FDBASE_PLUGIN_TOKEN").map_err(|_| {
        SdkError::Auth("FDBASE_PLUGIN_TOKEN environment variable is required".to_string())
    })?;
    let plugin_id = env::var("FDBASE_PLUGIN_ID").unwrap_or_else(|_| manifest.id.clone());
    let version = env::var("FDBASE_PLUGIN_VERSION").unwrap_or_else(|_| manifest.version.clone());

    let state = Arc::new(MatrixState::default());
    let client = build_wire_client(endpoint, token, plugin_id, version, manifest, state)?;

    let shutdown = Default::default();
    let signal_token = Clone::clone(&shutdown);
    let wire_future = client.run_with_reconnect(shutdown);

    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        tracing::info!("shutdown signal received; closing ext-matrix-extractor sidecar");
        signal_token.cancel();
    });

    wire_future.await?;
    Ok(())
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use fdbase_plugin_sdk::{MANIFEST_SCHEMA_VERSION_V2, RuntimeTier, TransportType};

    use super::*;

    #[test]
    fn embedded_manifest_is_valid_manifest_v2() -> Result<(), Box<dyn std::error::Error>> {
        let manifest = load_embedded_manifest()?;
        assert_eq!(manifest.schema_version, MANIFEST_SCHEMA_VERSION_V2);
        assert_eq!(manifest.id, "ext-matrix-extractor");
        assert_eq!(manifest.slug, "ext-matrix-extractor");
        assert_eq!(manifest.runtime.tier, RuntimeTier::Sidecar);
        assert_eq!(manifest.runtime.transport, TransportType::ReverseWs);
        assert_eq!(manifest.capabilities, vec!["tools", "http"]);
        assert_eq!(manifest.tools.len(), 3);

        // Ensure WireClient builds cleanly with embedded manifest.
        let state = Arc::new(MatrixState::default());
        let _client = build_wire_client(
            "ws://127.0.0.1:18080/api/v1/ext/wire/ws".to_string(),
            "test-token".to_string(),
            manifest.id.clone(),
            manifest.version.clone(),
            manifest,
            state,
        )?;
        Ok(())
    }

    #[tokio::test]
    async fn tool_handlers_validate_extract_and_commit_idempotently()
    -> Result<(), Box<dyn std::error::Error>> {
        let schema_json = json!({
            "table_name": "sales_contracts",
            "fields": [
                {
                    "key": "contract_no",
                    "label": "Contract No.",
                    "field_type": "text",
                    "aliases": ["合同编号"],
                    "required": true
                },
                {
                    "key": "amount",
                    "label": "Total Amount",
                    "field_type": "currency",
                    "aliases": ["合同金额"],
                    "required": true
                },
                {
                    "key": "signed_date",
                    "label": "Signed Date",
                    "field_type": "date",
                    "aliases": ["签订日期"],
                    "required": true
                }
            ]
        });

        // 1. Validate schema tool
        let val_res = handle_validate_schema_tool(WireToolInvokeParams {
            tool_name: TOOL_VALIDATE_SCHEMA.to_string(),
            space_id: "space-1".to_string(),
            arguments: json!({ "schema": schema_json }),
        })
        .await?;
        assert!(val_res.ok);
        assert_eq!(val_res.result_json["valid"], json!(true));

        // 2. Extract batch tool
        let extract_res = handle_extract_batch_tool(
            WireToolInvokeParams {
                tool_name: TOOL_EXTRACT_BATCH.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "schema": schema_json,
                    "documents": [
                        {
                            "doc_id": "c-1",
                            "source_uri": "file:///contracts/c-1.md",
                            "content": "合同编号：HT-2026-01\n合同金额：CNY 52,000.00\n签订日期：2026-03-01\n"
                        },
                        {
                            "doc_id": "c-2",
                            "source_uri": "file:///contracts/c-2.md",
                            "content": "Contract No.: SC-2026-02\nTotal Amount: USD 18,900.00\n"
                        }
                    ]
                }),
            },
            CancellationToken::new(),
        )
        .await?;
        assert!(extract_res.ok);
        assert_eq!(
            extract_res.result_json["stats"]["complete_documents"],
            json!(1)
        );
        assert_eq!(
            extract_res.result_json["stats"]["incomplete_documents"],
            json!(1)
        );

        let rows = extract_res.result_json["rows"].clone();
        let state = Arc::new(MatrixState::default());

        // 3. Commit rejects incomplete rows by default
        let commit_rejected = handle_commit_rows_tool(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: TOOL_COMMIT_ROWS.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "table_name": "sales_contracts",
                    "commit_id": "batch-001",
                    "rows": rows
                }),
            },
        )
        .await?;
        assert!(!commit_rejected.ok);
        assert!(commit_rejected.summary.contains("c-2"));

        // 4. Commit succeeds with allow_incomplete=true and replays idempotently
        let commit_ok = handle_commit_rows_tool(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: TOOL_COMMIT_ROWS.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "table_name": "sales_contracts",
                    "commit_id": "batch-001",
                    "allow_incomplete": true,
                    "rows": rows
                }),
            },
        )
        .await?;
        assert!(commit_ok.ok);
        assert_eq!(commit_ok.result_json["committed_rows"], json!(2));
        assert_eq!(commit_ok.result_json["incomplete_rows_committed"], json!(1));
        assert_eq!(commit_ok.result_json["idempotent_replay"], json!(false));

        let commit_replay = handle_commit_rows_tool(
            state,
            WireToolInvokeParams {
                tool_name: TOOL_COMMIT_ROWS.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "table_name": "sales_contracts",
                    "commit_id": "batch-001",
                    "allow_incomplete": true,
                    "rows": rows
                }),
            },
        )
        .await?;
        assert!(commit_replay.ok);
        assert_eq!(commit_replay.result_json["idempotent_replay"], json!(true));

        Ok(())
    }

    #[tokio::test]
    async fn http_extract_and_health_routes_work() -> Result<(), Box<dyn std::error::Error>> {
        let health = handle_http_request(
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/healthz".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
            "0.1.0",
            CancellationToken::new(),
        )
        .await?;
        assert_eq!(health.status, 200);

        let body = json!({
            "schema": {
                "table_name": "quotations",
                "fields": [
                    {
                        "key": "quote_no",
                        "label": "Quotation No.",
                        "field_type": "text",
                        "aliases": ["报价单号"],
                        "required": true
                    },
                    {
                        "key": "price",
                        "label": "Unit Price",
                        "field_type": "currency",
                        "aliases": ["单价"],
                        "required": true
                    }
                ]
            },
            "documents": [
                {
                    "doc_id": "q-1",
                    "source_uri": "https://example.com/quotes/q-1.pdf",
                    "content": "报价单号：QT-8801\n单价：US$ 42.50\n"
                }
            ]
        })
        .to_string();

        let extract_resp = handle_http_request(
            WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/api/matrix/extract".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: Some(body),
            },
            "0.1.0",
            CancellationToken::new(),
        )
        .await?;
        assert_eq!(extract_resp.status, 200);
        let parsed: Value = serde_json::from_str(&extract_resp.body)?;
        assert_eq!(parsed["stats"]["complete_documents"], json!(1));
        assert_eq!(
            parsed["rows"][0]["cells"]["price"]["value"]["currency"],
            json!("USD")
        );
        assert_eq!(
            parsed["rows"][0]["cells"]["price"]["value"]["amount"],
            json!(42.5)
        );

        let method_not_allowed = handle_http_request(
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/api/matrix/extract".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
            "0.1.0",
            CancellationToken::new(),
        )
        .await?;
        assert_eq!(method_not_allowed.status, 405);

        Ok(())
    }

    #[tokio::test]
    async fn extract_batch_tool_honors_rpc_cancellation_token()
    -> Result<(), Box<dyn std::error::Error>> {
        let cancel = CancellationToken::new();
        cancel.cancel();

        let err = handle_extract_batch_tool(
            WireToolInvokeParams {
                tool_name: TOOL_EXTRACT_BATCH.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "schema": {
                        "table_name": "invoices",
                        "fields": [{ "key": "id", "label": "Invoice ID", "field_type": "text", "required": true }]
                    },
                    "documents": [{
                        "doc_id": "d-1",
                        "source_uri": "file:///d-1.txt",
                        "content": "Invoice ID: INV-01"
                    }]
                }),
            },
            cancel,
        )
        .await
        .err()
        .ok_or("expected cancelled error")?;
        assert!(matches!(err, SdkError::Cancelled));
        Ok(())
    }

    #[tokio::test]
    async fn commit_rows_enforces_idempotency_table_consistency_and_duplicate_doc_gating()
    -> Result<(), Box<dyn std::error::Error>> {
        let complete_row = json!({
            "doc_id": "inv-100",
            "source_uri": "fdb://space-1/file/inv-100.pdf",
            "cells": {},
            "missing_required_fields": [],
            "complete": true
        });
        let state = Arc::new(MatrixState::default());

        // Duplicate doc_id in one commit batch must be rejected.
        let dup_res = handle_commit_rows_tool(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: TOOL_COMMIT_ROWS.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "table_name": "invoices",
                    "commit_id": "idem-1",
                    "allow_incomplete": false,
                    "rows": [complete_row.clone(), complete_row.clone()]
                }),
            },
        )
        .await?;
        assert!(!dup_res.ok);
        assert!(dup_res.summary.contains("duplicate doc_id"));

        // Initial commit succeeds.
        let first = handle_commit_rows_tool(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: TOOL_COMMIT_ROWS.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "table_name": "invoices",
                    "commit_id": "  idem-1  ",
                    "allow_incomplete": false,
                    "rows": [complete_row.clone()]
                }),
            },
        )
        .await?;
        assert!(first.ok);
        assert_eq!(first.result_json["commit_id"], json!("idem-1"));
        assert_eq!(first.result_json["idempotent_replay"], json!(false));

        // Replaying same trimmed commit_id on same table is idempotent.
        let replay = handle_commit_rows_tool(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: TOOL_COMMIT_ROWS.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "table_name": "invoices",
                    "commit_id": "idem-1",
                    "allow_incomplete": false,
                    "rows": [complete_row.clone()]
                }),
            },
        )
        .await?;
        assert!(replay.ok);
        assert_eq!(replay.result_json["idempotent_replay"], json!(true));

        // Reusing same commit_id for a different table must fail.
        let conflict = handle_commit_rows_tool(
            state,
            WireToolInvokeParams {
                tool_name: TOOL_COMMIT_ROWS.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "table_name": "other_table",
                    "commit_id": "idem-1",
                    "allow_incomplete": false,
                    "rows": [complete_row]
                }),
            },
        )
        .await?;
        assert!(!conflict.ok);
        assert!(conflict.summary.contains("cannot be reused for table"));

        Ok(())
    }
}
