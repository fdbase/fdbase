//! FDBase high-throughput signed webhook ingest and workflow trigger sidecar.

mod ingest;
mod verify;

use std::collections::HashMap;
use std::env;
use std::sync::Arc;

use chrono::Utc;
use fdbase_plugin_sdk::{
    ManifestV2, SdkError, ToolDescriptor, ToolRiskLevel, WireClient, WireClientConfig, WireHandle,
    WireHttpInvokeParams, WireHttpInvokeResult, WireToolInvokeParams, WireToolResultParams,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

use crate::ingest::{
    FieldMapping, IngestError, TransformSpec, TransformTarget, transform_payload,
    validate_source_name,
};
use crate::verify::WebhookVerifier;

const MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");
const PLUGIN_ID: &str = "ext-webhook-ingest";
const PLUGIN_VERSION: &str = env!("CARGO_PKG_VERSION");
const WEBHOOK_INGEST_PREFIX: &str = "/webhook/ingest/";

/// Runtime configuration loaded from environment variables for HTTP webhook mapping specs.
#[derive(Debug, Default)]
struct SourceRoutingTable {
    specs: HashMap<String, TransformSpec>,
}

impl SourceRoutingTable {
    fn from_json_str(raw: &str) -> Result<Self, SdkError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(Self::default());
        }
        let specs: HashMap<String, TransformSpec> = serde_json::from_str(trimmed)
            .map_err(|err| SdkError::Protocol(format!("invalid WEBHOOK_MAPPINGS_JSON: {err}")))?;
        Ok(Self { specs })
    }

    fn resolve_for_source(&self, source: &str) -> TransformSpec {
        self.specs
            .get(source)
            .cloned()
            .unwrap_or_else(|| TransformSpec {
                target: TransformTarget::WorkflowTrigger,
                target_id: Some(format!("webhook.{source}")),
                mappings: Vec::new(),
                include_raw_metadata: true,
            })
    }
}

#[derive(Debug, Deserialize)]
struct TestTransformArgs {
    source: String,
    #[serde(default)]
    delivery_id: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    payload: Value,
    spec: TransformSpec,
}

#[derive(Debug, Deserialize)]
struct DispatchWorkflowArgs {
    source: String,
    workflow_id: String,
    #[serde(default)]
    delivery_id: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    payload: Value,
    #[serde(default)]
    mappings: Vec<FieldMapping>,
}

fn load_and_validate_manifest() -> Result<ManifestV2, SdkError> {
    let manifest: ManifestV2 = serde_json::from_str(MANIFEST_JSON)
        .map_err(|err| SdkError::InvalidManifest(format!("parse embedded manifest: {err}")))?;
    manifest.validate()?;
    Ok(manifest)
}

fn find_tool_descriptor(manifest: &ManifestV2, name: &str) -> Result<ToolDescriptor, SdkError> {
    manifest
        .tools
        .iter()
        .find(|t| t.name == name)
        .cloned()
        .ok_or_else(|| {
            SdkError::InvalidManifest(format!(
                "manifest missing required tool descriptor '{name}'"
            ))
        })
}

fn handle_test_transform(params: WireToolInvokeParams) -> Result<WireToolResultParams, SdkError> {
    let args: TestTransformArgs = serde_json::from_value(params.arguments).map_err(|err| {
        SdkError::Protocol(format!("invalid webhook_test_transform arguments: {err}"))
    })?;
    let delivery_id = args
        .delivery_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("dryrun-{}", Uuid::new_v4()));

    match transform_payload(
        &args.source,
        &delivery_id,
        &args.headers,
        &args.payload,
        &args.spec,
    ) {
        Ok(transformed) => {
            let result_json = serde_json::to_value(&transformed).map_err(|err| {
                SdkError::Protocol(format!("serialize transformed payload: {err}"))
            })?;
            Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: true,
                summary: format!(
                    "Dry-run transform succeeded for source '{}' ({} fields)",
                    args.source,
                    transformed.fields.len()
                ),
                result_json,
            })
        }
        Err(err) => Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: format!("Dry-run transform rejected: {err}"),
            result_json: json!({
                "error": err.to_string(),
                "origin_echo_blocked": matches!(err, IngestError::OriginEchoLoop { .. } | IngestError::MaxDepthExceeded { .. }),
            }),
        }),
    }
}

async fn handle_dispatch_workflow(
    params: WireToolInvokeParams,
    wire_handle: WireHandle,
) -> Result<WireToolResultParams, SdkError> {
    let args: DispatchWorkflowArgs = serde_json::from_value(params.arguments).map_err(|err| {
        SdkError::Protocol(format!(
            "invalid webhook_dispatch_workflow arguments: {err}"
        ))
    })?;

    let workflow_id = args.workflow_id.trim();
    if workflow_id.is_empty() || workflow_id.len() > 128 {
        return Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: "workflow_id must be 1..=128 non-whitespace characters".to_string(),
            result_json: json!({ "error": "invalid_workflow_id" }),
        });
    }

    let delivery_id = args
        .delivery_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("dispatch-{}", Uuid::new_v4()));

    let spec = TransformSpec {
        target: TransformTarget::WorkflowTrigger,
        target_id: Some(workflow_id.to_string()),
        mappings: args.mappings,
        include_raw_metadata: true,
    };

    let transformed = match transform_payload(
        &args.source,
        &delivery_id,
        &args.headers,
        &args.payload,
        &spec,
    ) {
        Ok(out) => out,
        Err(err) => {
            return Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: false,
                summary: format!("Workflow dispatch blocked: {err}"),
                result_json: json!({
                    "error": err.to_string(),
                    "origin_echo_blocked": matches!(err, IngestError::OriginEchoLoop { .. } | IngestError::MaxDepthExceeded { .. }),
                }),
            });
        }
    };

    let host_params = json!({
        "space_id": params.space_id,
        "workflow_id": workflow_id,
        "source": transformed.source,
        "delivery_id": transformed.delivery_id,
        "inputs": transformed.fields,
        "origin": transformed.origin,
        "origin_echo": transformed.origin_echo,
        "event_depth": transformed.event_depth,
    });

    match wire_handle
        .call_host("workflow.trigger", host_params.clone(), None)
        .await
    {
        Ok(host_response) => Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: true,
            summary: format!(
                "Dispatched workflow '{workflow_id}' for webhook source '{}'",
                args.source
            ),
            result_json: json!({
                "dispatched": true,
                "workflow_id": workflow_id,
                "delivery_id": delivery_id,
                "host_response": host_response,
            }),
        }),
        Err(err) => Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: format!("Host workflow.trigger RPC failed: {err}"),
            result_json: json!({
                "dispatched": false,
                "workflow_id": workflow_id,
                "delivery_id": delivery_id,
                "error": err.to_string(),
            }),
        }),
    }
}

fn json_http_response(status: u16, body: Value) -> WireHttpInvokeResult {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    WireHttpInvokeResult {
        status,
        headers,
        body: body.to_string(),
    }
}

fn extract_webhook_source(path: &str) -> Option<&str> {
    let rest = path.strip_prefix(WEBHOOK_INGEST_PREFIX)?;
    if rest.is_empty() || rest.contains('/') {
        return None;
    }
    Some(rest)
}

trait HostIngestForwarder: Send + Sync {
    fn forward_webhook_ingested(
        &self,
        event_value: Value,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, SdkError>> + Send + '_>>;
}

impl HostIngestForwarder for WireHandle {
    fn forward_webhook_ingested(
        &self,
        event_value: Value,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, SdkError>> + Send + '_>>
    {
        Box::pin(async move { self.call_host("webhook.ingested", event_value, None).await })
    }
}

async fn handle_http_request(
    req: WireHttpInvokeParams,
    verifier: Arc<WebhookVerifier>,
    routing: Arc<SourceRoutingTable>,
    wire_handle: Option<WireHandle>,
    now_secs: i64,
) -> WireHttpInvokeResult {
    handle_http_request_with_forwarder(
        req,
        verifier,
        routing,
        wire_handle.as_ref().map(|h| h as &dyn HostIngestForwarder),
        now_secs,
    )
    .await
}

async fn handle_http_request_with_forwarder(
    req: WireHttpInvokeParams,
    verifier: Arc<WebhookVerifier>,
    routing: Arc<SourceRoutingTable>,
    forwarder: Option<&dyn HostIngestForwarder>,
    now_secs: i64,
) -> WireHttpInvokeResult {
    if req.path == "/healthz" {
        if !req.method.eq_ignore_ascii_case("GET") {
            return json_http_response(405, json!({ "error": "method_not_allowed" }));
        }
        return json_http_response(
            200,
            json!({
                "ok": true,
                "plugin": PLUGIN_ID,
                "version": PLUGIN_VERSION,
                "replay_cache_entries": verifier.replay_cache_len().await,
            }),
        );
    }

    let Some(source) = extract_webhook_source(&req.path) else {
        return json_http_response(404, json!({ "error": "not_found" }));
    };

    if !req.method.eq_ignore_ascii_case("POST") {
        return json_http_response(405, json!({ "error": "method_not_allowed" }));
    }

    if let Err(err) = validate_source_name(source) {
        return json_http_response(
            400,
            json!({
                "accepted": false,
                "error": err.to_string(),
            }),
        );
    }

    let body_str = req.body.as_deref().unwrap_or("");
    let verified = match verifier
        .verify_request(&req.headers, body_str.as_bytes(), now_secs)
        .await
    {
        Ok(meta) => meta,
        Err(err) => {
            return json_http_response(
                err.http_status(),
                json!({
                    "accepted": false,
                    "error": err.to_string(),
                }),
            );
        }
    };

    let parsed_body: Value = match serde_json::from_str(body_str) {
        Ok(v) => v,
        Err(err) => {
            return json_http_response(
                400,
                json!({
                    "accepted": false,
                    "error": format!("invalid JSON payload: {err}"),
                }),
            );
        }
    };

    let spec = routing.resolve_for_source(source);
    let transformed = match transform_payload(
        source,
        &verified.delivery_id,
        &req.headers,
        &parsed_body,
        &spec,
    ) {
        Ok(out) => out,
        Err(IngestError::OriginEchoLoop { origin }) => {
            return json_http_response(
                202,
                json!({
                    "accepted": false,
                    "ignored": true,
                    "reason": "origin_echo",
                    "origin": origin,
                    "delivery_id": verified.delivery_id,
                }),
            );
        }
        Err(IngestError::MaxDepthExceeded { depth, max }) => {
            return json_http_response(
                202,
                json!({
                    "accepted": false,
                    "ignored": true,
                    "reason": "max_event_depth_exceeded",
                    "depth": depth,
                    "max": max,
                    "delivery_id": verified.delivery_id,
                }),
            );
        }
        Err(err) => {
            return json_http_response(
                422,
                json!({
                    "accepted": false,
                    "error": err.to_string(),
                    "delivery_id": verified.delivery_id,
                }),
            );
        }
    };

    let mut forwarded = false;
    if let Some(forwarder) = forwarder {
        let event_value = match serde_json::to_value(&transformed) {
            Ok(v) => v,
            Err(err) => {
                verifier.release_delivery_id(&verified.delivery_id).await;
                return json_http_response(
                    500,
                    json!({
                        "accepted": false,
                        "forwarded": false,
                        "source": transformed.source,
                        "delivery_id": transformed.delivery_id,
                        "error": format!("serialize transformed webhook event: {err}"),
                    }),
                );
            }
        };
        match forwarder.forward_webhook_ingested(event_value).await {
            Ok(_) => {
                forwarded = true;
            }
            Err(err) => {
                verifier.release_delivery_id(&verified.delivery_id).await;
                tracing::warn!(
                    source,
                    delivery_id = %verified.delivery_id,
                    error = %err,
                    "host webhook.ingested RPC failed; rolled back replay guard for upstream retry"
                );
                let status = match &err {
                    SdkError::Transport(_) | SdkError::Timeout(_) | SdkError::Cancelled => 503,
                    _ => 502,
                };
                return json_http_response(
                    status,
                    json!({
                        "accepted": false,
                        "forwarded": false,
                        "source": transformed.source,
                        "delivery_id": transformed.delivery_id,
                        "error": format!("host webhook.ingested RPC failed: {err}"),
                    }),
                );
            }
        }
    }

    json_http_response(
        202,
        json!({
            "accepted": true,
            "forwarded": forwarded,
            "source": transformed.source,
            "delivery_id": transformed.delivery_id,
            "target": transformed.target,
            "target_id": transformed.target_id,
            "fields": transformed.fields,
            "origin_echo": transformed.origin_echo,
            "event_depth": transformed.event_depth,
        }),
    )
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let mut manifest = load_and_validate_manifest()?;
    let test_transform_desc = find_tool_descriptor(&manifest, "webhook_test_transform")?;
    let dispatch_workflow_desc = find_tool_descriptor(&manifest, "webhook_dispatch_workflow")?;

    if test_transform_desc.risk_level != ToolRiskLevel::ReadOnly {
        return Err(
            SdkError::InvalidManifest("webhook_test_transform must be ReadOnly".into()).into(),
        );
    }
    if dispatch_workflow_desc.risk_level != ToolRiskLevel::WriteRequiresApproval {
        return Err(SdkError::InvalidManifest(
            "webhook_dispatch_workflow must be WriteRequiresApproval".into(),
        )
        .into());
    }

    let endpoint = env::var("FDBASE_WIRE_URL").map_err(|_| {
        SdkError::Protocol("FDBASE_WIRE_URL environment variable is required".into())
    })?;
    let token = env::var("FDBASE_PLUGIN_TOKEN").map_err(|_| {
        SdkError::Auth("FDBASE_PLUGIN_TOKEN environment variable is required".into())
    })?;
    let signing_secret = env::var("WEBHOOK_SIGNING_SECRET").unwrap_or_default();
    let routing_raw = env::var("WEBHOOK_MAPPINGS_JSON").unwrap_or_default();

    let verifier = Arc::new(WebhookVerifier::new(signing_secret.into_bytes()));
    let routing = Arc::new(SourceRoutingTable::from_json_str(&routing_raw)?);

    let plugin_id = env::var("FDBASE_PLUGIN_ID")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| PLUGIN_ID.to_string());
    let plugin_version = env::var("FDBASE_PLUGIN_VERSION")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| PLUGIN_VERSION.to_string());

    manifest.id = plugin_id.clone();
    manifest.version = plugin_version.clone();

    let mut config = WireClientConfig::new(endpoint, token, plugin_id, plugin_version);
    config.capabilities = manifest.capabilities.clone();
    config.manifest = Some(manifest);

    // Construct a late-bound slot so tool/HTTP handlers can invoke Host RPCs on the active session.
    let handle_slot: Arc<tokio::sync::RwLock<Option<WireHandle>>> =
        Arc::new(tokio::sync::RwLock::new(None));

    let dispatch_slot = Arc::clone(&handle_slot);
    let http_slot = Arc::clone(&handle_slot);
    let http_verifier = Arc::clone(&verifier);
    let http_routing = Arc::clone(&routing);
    let health_verifier = Arc::clone(&verifier);

    let client = WireClient::builder(config)
        .tool(
            test_transform_desc,
            Arc::new(|params, _cancel| Box::pin(async move { handle_test_transform(params) })),
        )
        .tool(
            dispatch_workflow_desc,
            Arc::new(move |params, _cancel| {
                let slot = Arc::clone(&dispatch_slot);
                Box::pin(async move {
                    let handle = slot
                        .read()
                        .await
                        .clone()
                        .ok_or_else(|| SdkError::Transport("wire handle unavailable".into()))?;
                    handle_dispatch_workflow(params, handle).await
                })
            }),
        )
        .on_http(Arc::new(move |req, _cancel| {
            let v = Arc::clone(&http_verifier);
            let r = Arc::clone(&http_routing);
            let slot = Arc::clone(&http_slot);
            Box::pin(async move {
                let handle = slot.read().await.clone();
                Ok(handle_http_request(req, v, r, handle, Utc::now().timestamp()).await)
            })
        }))
        .on_health(Arc::new(move || {
            let v = Arc::clone(&health_verifier);
            Box::pin(async move {
                Ok(json!({
                    "ok": true,
                    "plugin": PLUGIN_ID,
                    "version": PLUGIN_VERSION,
                    "replay_cache_entries": v.replay_cache_len().await,
                }))
            })
        }))
        .build()?;

    {
        let mut guard = handle_slot.write().await;
        *guard = Some(client.handle());
    }

    let shutdown = CancellationToken::new();
    let signal_token = shutdown.clone();
    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        tracing::info!("shutdown signal received; closing ext-webhook-ingest sidecar");
        signal_token.cancel();
    });

    client.run_with_reconnect(shutdown).await?;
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
    use crate::verify::compute_signature;

    #[test]
    fn embedded_manifest_is_valid_manifest_v2() -> Result<(), Box<dyn std::error::Error>> {
        let manifest = load_and_validate_manifest()?;
        assert_eq!(manifest.schema_version, MANIFEST_SCHEMA_VERSION_V2);
        assert_eq!(manifest.id, "ext-webhook-ingest");
        assert_eq!(manifest.slug, "ext-webhook-ingest");
        assert_eq!(manifest.runtime.tier, RuntimeTier::Sidecar);
        assert_eq!(manifest.runtime.transport, TransportType::ReverseWs);
        assert_eq!(manifest.capabilities, vec!["tools", "http"]);
        assert_eq!(manifest.public_routes, vec!["/webhook/ingest/{source}"]);
        assert_eq!(manifest.vault_secrets.len(), 1);
        assert_eq!(manifest.vault_secrets[0].key, "WEBHOOK_SIGNING_SECRET");

        let t1 = find_tool_descriptor(&manifest, "webhook_test_transform")?;
        assert_eq!(t1.risk_level, ToolRiskLevel::ReadOnly);
        let t2 = find_tool_descriptor(&manifest, "webhook_dispatch_workflow")?;
        assert_eq!(t2.risk_level, ToolRiskLevel::WriteRequiresApproval);
        Ok(())
    }

    #[test]
    fn webhook_test_transform_tool_runs_dry_run() -> Result<(), Box<dyn std::error::Error>> {
        let res = handle_test_transform(WireToolInvokeParams {
            tool_name: "webhook_test_transform".to_string(),
            space_id: "space-1".to_string(),
            arguments: json!({
                "source": "stripe",
                "delivery_id": "evt_123",
                "payload": {
                    "data": {
                        "object": {
                            "customer_email": "billing@example.com",
                            "amount_paid": "19900"
                        }
                    }
                },
                "spec": {
                    "target": "table_row",
                    "target_id": "invoices",
                    "mappings": [
                        {
                            "target_field": "email",
                            "source_path": "data.object.customer_email",
                            "required": true
                        },
                        {
                            "target_field": "amount_cents",
                            "source_path": "data.object.amount_paid",
                            "required": true,
                            "coerce": "number"
                        }
                    ]
                }
            }),
        })?;
        assert!(res.ok);
        assert_eq!(
            res.result_json["fields"]["email"],
            json!("billing@example.com")
        );
        assert_eq!(res.result_json["fields"]["amount_cents"], json!(19900));
        assert_eq!(res.result_json["origin_echo"], json!(true));
        Ok(())
    }

    #[tokio::test]
    async fn http_ingest_verifies_transforms_and_blocks_replay_and_echo()
    -> Result<(), Box<dyn std::error::Error>> {
        let secret = b"webhook-test-secret";
        let verifier = Arc::new(WebhookVerifier::new(secret.to_vec()));
        let routing = Arc::new(SourceRoutingTable::from_json_str(
            r#"{
                "crm": {
                    "target": "table_row",
                    "target_id": "tbl_leads",
                    "mappings": [
                        { "target_field": "lead_email", "source_path": "lead.email", "required": true }
                    ]
                }
            }"#,
        )?);
        let now = 1_750_000_000;
        let body = r#"{"lead":{"email":"alice@example.com"}}"#;
        let sig = compute_signature(secret, now, body.as_bytes())?;

        let mut headers = HashMap::new();
        headers.insert("X-FDBase-Signature".to_string(), sig);
        headers.insert("X-FDBase-Timestamp".to_string(), now.to_string());
        headers.insert(
            "X-FDBase-Delivery-Id".to_string(),
            "deliv-http-1".to_string(),
        );

        let req = WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/ingest/crm".to_string(),
            query: HashMap::new(),
            headers: headers.clone(),
            body: Some(body.to_string()),
        };

        let resp = handle_http_request(
            req.clone(),
            Arc::clone(&verifier),
            Arc::clone(&routing),
            None,
            now,
        )
        .await;
        assert_eq!(resp.status, 202);
        let resp_json: Value = serde_json::from_str(&resp.body)?;
        assert_eq!(resp_json["accepted"], json!(true));
        assert_eq!(
            resp_json["fields"]["lead_email"],
            json!("alice@example.com")
        );

        // Replay must be rejected with 409 Conflict.
        let replay_resp = handle_http_request(
            req,
            Arc::clone(&verifier),
            Arc::clone(&routing),
            None,
            now + 1,
        )
        .await;
        assert_eq!(replay_resp.status, 409);

        // Origin-echo payload must be ignored gracefully with 202.
        let echo_body = r#"{"origin_echo":true,"origin":"fdbase:workflow","lead":{"email":"loop@example.com"}}"#;
        let echo_sig = compute_signature(secret, now, echo_body.as_bytes())?;
        let mut echo_headers = HashMap::new();
        echo_headers.insert("X-FDBase-Signature".to_string(), echo_sig);
        echo_headers.insert("X-FDBase-Timestamp".to_string(), now.to_string());
        echo_headers.insert(
            "X-FDBase-Delivery-Id".to_string(),
            "deliv-http-2".to_string(),
        );

        let echo_resp = handle_http_request(
            WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/webhook/ingest/crm".to_string(),
                query: HashMap::new(),
                headers: echo_headers,
                body: Some(echo_body.to_string()),
            },
            Arc::clone(&verifier),
            Arc::clone(&routing),
            None,
            now,
        )
        .await;
        assert_eq!(echo_resp.status, 202);
        let echo_json: Value = serde_json::from_str(&echo_resp.body)?;
        assert_eq!(echo_json["accepted"], json!(false));
        assert_eq!(echo_json["ignored"], json!(true));
        assert_eq!(echo_json["reason"], json!("origin_echo"));

        // Health endpoint and HTTP method/route validation.
        let health = handle_http_request(
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/healthz".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
            Arc::clone(&verifier),
            Arc::clone(&routing),
            None,
            now,
        )
        .await;
        assert_eq!(health.status, 200);
        let health_json: Value = serde_json::from_str(&health.body)?;
        assert_eq!(health_json["ok"], json!(true));
        assert_eq!(health_json["replay_cache_entries"], json!(2));

        let wrong_method = handle_http_request(
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/webhook/ingest/crm".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
            Arc::clone(&verifier),
            Arc::clone(&routing),
            None,
            now,
        )
        .await;
        assert_eq!(wrong_method.status, 405);

        let not_found = handle_http_request(
            WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/unknown/route".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
            Arc::clone(&verifier),
            Arc::clone(&routing),
            None,
            now,
        )
        .await;
        assert_eq!(not_found.status, 404);
        Ok(())
    }

    #[tokio::test]
    async fn webhook_dispatch_workflow_blocks_origin_echo_and_reports_disconnected_host()
    -> Result<(), Box<dyn std::error::Error>> {
        let client = WireClient::builder(WireClientConfig::new(
            "ws://127.0.0.1:9999/api/v1/ext/wire/ws",
            "tok",
            PLUGIN_ID,
            PLUGIN_VERSION,
        ))
        .build()?;
        let handle = client.handle();

        // Origin-echo payload must be blocked before touching the host RPC.
        let blocked = handle_dispatch_workflow(
            WireToolInvokeParams {
                tool_name: "webhook_dispatch_workflow".to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "source": "erp",
                    "workflow_id": "wf_sync",
                    "payload": { "origin_echo": true, "origin": "fdbase" }
                }),
            },
            handle.clone(),
        )
        .await?;
        assert!(!blocked.ok);
        assert_eq!(blocked.result_json["origin_echo_blocked"], json!(true));

        // Valid payload when host is disconnected returns clean ok=false without panicking.
        let disconnected = handle_dispatch_workflow(
            WireToolInvokeParams {
                tool_name: "webhook_dispatch_workflow".to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "source": "erp",
                    "workflow_id": "wf_sync",
                    "delivery_id": "deliv-wf-1",
                    "payload": { "order": { "id": "ORD-42" } },
                    "mappings": [
                        { "target_field": "order_id", "source_path": "order.id", "required": true }
                    ]
                }),
            },
            handle,
        )
        .await?;
        assert!(!disconnected.ok);
        assert_eq!(disconnected.result_json["dispatched"], json!(false));
        assert_eq!(disconnected.result_json["workflow_id"], json!("wf_sync"));
        Ok(())
    }

    struct FlakyHostForwarder {
        attempts: std::sync::atomic::AtomicUsize,
    }

    impl HostIngestForwarder for FlakyHostForwarder {
        fn forward_webhook_ingested(
            &self,
            _event_value: Value,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, SdkError>> + Send + '_>>
        {
            let attempt = self
                .attempts
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move {
                match attempt {
                    0 => Err(SdkError::Transport("transient wire disconnect".into())),
                    1 => Err(SdkError::Rpc {
                        code: -32000,
                        message: "host ingest temporarily unavailable".into(),
                    }),
                    _ => Ok(json!({ "ok": true })),
                }
            })
        }
    }

    #[tokio::test]
    async fn http_ingest_rolls_back_replay_guard_on_host_failure_and_accepts_retry()
    -> Result<(), Box<dyn std::error::Error>> {
        let secret = b"retry-test-secret";
        let verifier = Arc::new(WebhookVerifier::new(secret.to_vec()));
        let routing = Arc::new(SourceRoutingTable::default());
        let now = 1_750_000_000;
        let body = r#"{"event":"order.paid","id":"ord_99"}"#;
        let sig = compute_signature(secret, now, body.as_bytes())?;

        let mut headers = HashMap::new();
        headers.insert("X-FDBase-Signature".to_string(), sig);
        headers.insert("X-FDBase-Timestamp".to_string(), now.to_string());
        headers.insert(
            "X-FDBase-Delivery-Id".to_string(),
            "deliv-retry-1".to_string(),
        );

        let req = WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/ingest/billing".to_string(),
            query: HashMap::new(),
            headers,
            body: Some(body.to_string()),
        };

        let forwarder = FlakyHostForwarder {
            attempts: std::sync::atomic::AtomicUsize::new(0),
        };

        // Attempt 1: transport error -> 503 with accepted=false and ReplayGuard rolled back.
        let r1 = handle_http_request_with_forwarder(
            req.clone(),
            Arc::clone(&verifier),
            Arc::clone(&routing),
            Some(&forwarder),
            now,
        )
        .await;
        assert_eq!(r1.status, 503);
        let j1: Value = serde_json::from_str(&r1.body)?;
        assert_eq!(j1["accepted"], json!(false));
        assert_eq!(j1["forwarded"], json!(false));
        assert_eq!(verifier.replay_cache_len().await, 0);

        // Attempt 2: RPC error on same delivery_id -> 502 (NOT 409) and rolled back again.
        let r2 = handle_http_request_with_forwarder(
            req.clone(),
            Arc::clone(&verifier),
            Arc::clone(&routing),
            Some(&forwarder),
            now,
        )
        .await;
        assert_eq!(r2.status, 502);
        let j2: Value = serde_json::from_str(&r2.body)?;
        assert_eq!(j2["accepted"], json!(false));
        assert_eq!(j2["forwarded"], json!(false));
        assert_eq!(verifier.replay_cache_len().await, 0);

        // Attempt 3: host recovers -> retry with identical delivery_id succeeds with 202.
        let r3 = handle_http_request_with_forwarder(
            req.clone(),
            Arc::clone(&verifier),
            Arc::clone(&routing),
            Some(&forwarder),
            now + 1,
        )
        .await;
        assert_eq!(r3.status, 202);
        let j3: Value = serde_json::from_str(&r3.body)?;
        assert_eq!(j3["accepted"], json!(true));
        assert_eq!(j3["forwarded"], json!(true));
        assert_eq!(verifier.replay_cache_len().await, 1);

        // Attempt 4: replay after confirmed host delivery MUST be blocked with 409 Conflict.
        let r4 = handle_http_request_with_forwarder(
            req.clone(),
            Arc::clone(&verifier),
            Arc::clone(&routing),
            Some(&forwarder),
            now + 2,
        )
        .await;
        assert_eq!(r4.status, 409);

        // Also verify real disconnected WireHandle fails with 503 and leaves replay cache clean.
        let verifier2 = Arc::new(WebhookVerifier::new(secret.to_vec()));
        let client = WireClient::builder(WireClientConfig::new(
            "ws://127.0.0.1:9999/api/v1/ext/wire/ws",
            "tok",
            PLUGIN_ID,
            PLUGIN_VERSION,
        ))
        .build()?;
        let r_wire = handle_http_request(
            req,
            Arc::clone(&verifier2),
            Arc::clone(&routing),
            Some(client.handle()),
            now,
        )
        .await;
        assert_eq!(r_wire.status, 503);
        let j_wire: Value = serde_json::from_str(&r_wire.body)?;
        assert_eq!(j_wire["accepted"], json!(false));
        assert_eq!(verifier2.replay_cache_len().await, 0);
        Ok(())
    }
}
