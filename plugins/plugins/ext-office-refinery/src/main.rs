//! FDBase pure-Rust DOCX/XLSX/PPTX/PDF structured DocIr refinery sidecar.

mod docir;
mod docx;
mod pdf;
mod pptx;
mod xlsx;

use std::collections::HashMap;
use std::env;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use fdbase_plugin_sdk::{
    ManifestV2, SdkError, ToolDescriptor, ToolRiskLevel, WireClient, WireClientConfig,
    WireHttpInvokeParams, WireHttpInvokeResult, WireToolInvokeParams, WireToolResultParams,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

use crate::docir::{DocIrTable, MAX_ARCHIVE_BYTES, OfficeError, parse_document, sha256_hex};

const EMBEDDED_MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");
const DEFAULT_PLUGIN_ID: &str = "ext-office-refinery";
const PARSE_ROUTE: &str = "/api/office/parse";

// Upper bound on base64 string length corresponding to MAX_ARCHIVE_BYTES (+ padding/whitespace margin).
const MAX_BASE64_INPUT_BYTES: usize = (MAX_ARCHIVE_BYTES / 3 + 2) * 4 + 1024;

#[derive(Debug, Deserialize)]
struct ParseDocRequest {
    content_base64: String,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    filename: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GenerateDocxTableInput {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    headers: Vec<String>,
    #[serde(default)]
    rows: Vec<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct GenerateDocxRequest {
    title: String,
    #[serde(default)]
    paragraphs: Vec<String>,
    #[serde(default)]
    tables: Vec<GenerateDocxTableInput>,
}

#[derive(Debug, Deserialize)]
struct GenerateXlsxRequest {
    #[serde(default)]
    sheet_name: Option<String>,
    #[serde(default)]
    headers: Vec<String>,
    #[serde(default)]
    rows: Vec<Vec<String>>,
    #[serde(default)]
    sheets: Vec<xlsx::XlsxSheetInput>,
}

fn load_manifest() -> Result<ManifestV2, SdkError> {
    let manifest: ManifestV2 = serde_json::from_str(EMBEDDED_MANIFEST_JSON)
        .map_err(|err| SdkError::InvalidManifest(format!("parse fdbase-extension.json: {err}")))?;
    manifest.validate()?;
    Ok(manifest)
}

fn build_tool_descriptors(module_id: &str) -> Vec<ToolDescriptor> {
    vec![
        ToolDescriptor {
            name: "office_parse_docir".to_string(),
            module_id: module_id.to_string(),
            description: "Parse a base64-encoded DOCX, XLSX, PPTX, or PDF document into a normalized DocIr JSON structure.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "content_base64": { "type": "string" },
                    "format": { "type": "string", "enum": ["auto", "docx", "xlsx", "pptx", "pdf"] },
                    "filename": { "type": "string" }
                },
                "required": ["content_base64"]
            }),
        },
        ToolDescriptor {
            name: "office_extract_tables".to_string(),
            module_id: module_id.to_string(),
            description: "Extract structured tables from a base64-encoded DOCX, XLSX, PPTX, or PDF document.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "content_base64": { "type": "string" },
                    "format": { "type": "string", "enum": ["auto", "docx", "xlsx", "pptx", "pdf"] },
                    "filename": { "type": "string" }
                },
                "required": ["content_base64"]
            }),
        },
        ToolDescriptor {
            name: "office_generate_docx".to_string(),
            module_id: module_id.to_string(),
            description: "Generate a valid OOXML .docx document from title, paragraphs, and optional tables.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "paragraphs": { "type": "array", "items": { "type": "string" } },
                    "tables": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "headers": { "type": "array", "items": { "type": "string" } },
                                "rows": { "type": "array", "items": { "type": "array", "items": { "type": "string" } } }
                            },
                            "required": ["headers", "rows"]
                        }
                    }
                },
                "required": ["title", "paragraphs"]
            }),
        },
        ToolDescriptor {
            name: "office_generate_xlsx".to_string(),
            module_id: module_id.to_string(),
            description: "Generate a valid single- or multi-sheet OOXML .xlsx workbook from sheet_name/headers/rows or sheets[].".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "sheet_name": { "type": "string" },
                    "headers": { "type": "array", "items": { "type": "string" } },
                    "rows": { "type": "array", "items": { "type": "array", "items": { "type": "string" } } },
                    "sheets": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "headers": { "type": "array", "items": { "type": "string" } },
                                "rows": { "type": "array", "items": { "type": "array", "items": { "type": "string" } } }
                            },
                            "required": ["name"]
                        }
                    }
                }
            }),
        },
    ]
}

fn decode_base64_bounded(encoded: &str) -> Result<Vec<u8>, OfficeError> {
    let trimmed = encoded.trim();
    if trimmed.is_empty() {
        return Err(OfficeError::InvalidFormat(
            "content_base64 must not be empty".to_string(),
        ));
    }
    if trimmed.len() > MAX_BASE64_INPUT_BYTES {
        return Err(OfficeError::ArchiveTooLarge {
            actual: trimmed.len(),
            max: MAX_ARCHIVE_BYTES,
        });
    }
    let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    let decoded = BASE64_STANDARD
        .decode(compact.as_bytes())
        .map_err(|err| OfficeError::InvalidFormat(format!("invalid base64 payload: {err}")))?;
    if decoded.len() > MAX_ARCHIVE_BYTES {
        return Err(OfficeError::ArchiveTooLarge {
            actual: decoded.len(),
            max: MAX_ARCHIVE_BYTES,
        });
    }
    Ok(decoded)
}

fn handle_parse_docir(arguments: Value) -> Result<WireToolResultParams, SdkError> {
    let req: ParseDocRequest = serde_json::from_value(arguments)
        .map_err(|err| SdkError::Protocol(format!("invalid office_parse_docir params: {err}")))?;
    let bytes = decode_base64_bounded(&req.content_base64)
        .map_err(|err| SdkError::Protocol(err.to_string()))?;
    let docir = parse_document(&bytes, req.format.as_deref(), req.filename.as_deref())
        .map_err(|err| SdkError::Protocol(err.to_string()))?;

    let summary = format!(
        "parsed {} ({} pages, {} chunks, {} tables)",
        docir.format,
        docir.page_count,
        docir.chunks.len(),
        docir.tables.len()
    );
    let result_json = serde_json::to_value(&docir)
        .map_err(|err| SdkError::Protocol(format!("serialize DocIr: {err}")))?;

    Ok(WireToolResultParams {
        tool_name: Some("office_parse_docir".to_string()),
        ok: true,
        summary,
        result_json,
    })
}

fn handle_extract_tables(arguments: Value) -> Result<WireToolResultParams, SdkError> {
    let req: ParseDocRequest = serde_json::from_value(arguments).map_err(|err| {
        SdkError::Protocol(format!("invalid office_extract_tables params: {err}"))
    })?;
    let bytes = decode_base64_bounded(&req.content_base64)
        .map_err(|err| SdkError::Protocol(err.to_string()))?;
    let docir = parse_document(&bytes, req.format.as_deref(), req.filename.as_deref())
        .map_err(|err| SdkError::Protocol(err.to_string()))?;

    let summary = format!(
        "extracted {} table(s) from {}",
        docir.tables.len(),
        docir.format
    );
    Ok(WireToolResultParams {
        tool_name: Some("office_extract_tables".to_string()),
        ok: true,
        summary,
        result_json: json!({
            "format": docir.format,
            "title": docir.title,
            "page_count": docir.page_count,
            "table_count": docir.tables.len(),
            "tables": docir.tables,
            "sha256": docir.sha256,
        }),
    })
}

fn handle_generate_docx(arguments: Value) -> Result<WireToolResultParams, SdkError> {
    let req: GenerateDocxRequest = serde_json::from_value(arguments)
        .map_err(|err| SdkError::Protocol(format!("invalid office_generate_docx params: {err}")))?;

    let tables: Vec<DocIrTable> = req
        .tables
        .into_iter()
        .enumerate()
        .map(|(idx, t)| DocIrTable {
            table_index: idx,
            page_no: 1,
            locator: String::new(),
            name: t.name,
            headers: t.headers,
            rows: t.rows,
        })
        .collect();

    let bytes = docx::generate_docx_bytes(&req.title, &req.paragraphs, &tables)
        .map_err(|err| SdkError::Protocol(err.to_string()))?;
    let digest = sha256_hex(&bytes);
    let encoded = BASE64_STANDARD.encode(&bytes);

    Ok(WireToolResultParams {
        tool_name: Some("office_generate_docx".to_string()),
        ok: true,
        summary: format!(
            "generated DOCX '{}' ({} bytes, {} tables)",
            req.title,
            bytes.len(),
            tables.len()
        ),
        result_json: json!({
            "format": "docx",
            "mime_type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "size_bytes": bytes.len(),
            "sha256": digest,
            "content_base64": encoded,
        }),
    })
}

fn handle_generate_xlsx(arguments: Value) -> Result<WireToolResultParams, SdkError> {
    let req: GenerateXlsxRequest = serde_json::from_value(arguments)
        .map_err(|err| SdkError::Protocol(format!("invalid office_generate_xlsx params: {err}")))?;

    let (bytes, label, sheet_count, total_rows) = if !req.sheets.is_empty() {
        let total_rows: usize = req.sheets.iter().map(|s| s.rows.len()).sum();
        let label = req
            .sheets
            .first()
            .map_or_else(|| "Workbook".to_string(), |s| s.name.clone());
        let bytes = xlsx::generate_xlsx_workbook_bytes(&req.sheets)
            .map_err(|err| SdkError::Protocol(err.to_string()))?;
        (bytes, label, req.sheets.len(), total_rows)
    } else {
        let sheet_name = req.sheet_name.unwrap_or_else(|| "Sheet1".to_string());
        let bytes = xlsx::generate_xlsx_bytes(&sheet_name, &req.headers, &req.rows)
            .map_err(|err| SdkError::Protocol(err.to_string()))?;
        (bytes, sheet_name, 1, req.rows.len())
    };
    let digest = sha256_hex(&bytes);
    let encoded = BASE64_STANDARD.encode(&bytes);

    Ok(WireToolResultParams {
        tool_name: Some("office_generate_xlsx".to_string()),
        ok: true,
        summary: format!(
            "generated XLSX '{}' ({} bytes, {} sheet(s), {} rows)",
            label,
            bytes.len(),
            sheet_count,
            total_rows
        ),
        result_json: json!({
            "format": "xlsx",
            "mime_type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "size_bytes": bytes.len(),
            "sheet_count": sheet_count,
            "sha256": digest,
            "content_base64": encoded,
        }),
    })
}

fn dispatch_tool(params: WireToolInvokeParams) -> Result<WireToolResultParams, SdkError> {
    match params.tool_name.as_str() {
        "office_parse_docir" => handle_parse_docir(params.arguments),
        "office_extract_tables" => handle_extract_tables(params.arguments),
        "office_generate_docx" => handle_generate_docx(params.arguments),
        "office_generate_xlsx" => handle_generate_xlsx(params.arguments),
        other => Err(SdkError::Protocol(format!("unknown tool '{other}'"))),
    }
}

fn handle_http_request(req: WireHttpInvokeParams) -> WireHttpInvokeResult {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());

    let normalized_path = req.path.trim_end_matches('/');
    if normalized_path != PARSE_ROUTE {
        return WireHttpInvokeResult {
            status: 404,
            headers,
            body: json!({ "error": "not found" }).to_string(),
        };
    }

    if !req.method.eq_ignore_ascii_case("POST") {
        return WireHttpInvokeResult {
            status: 405,
            headers,
            body: json!({ "error": "method not allowed; use POST" }).to_string(),
        };
    }

    let Some(raw_body) = req.body.as_deref() else {
        return WireHttpInvokeResult {
            status: 400,
            headers,
            body: json!({ "error": "request body is required" }).to_string(),
        };
    };

    let parsed: ParseDocRequest = match serde_json::from_str(raw_body) {
        Ok(p) => p,
        Err(err) => {
            return WireHttpInvokeResult {
                status: 400,
                headers,
                body: json!({ "error": format!("invalid JSON request body: {err}") }).to_string(),
            };
        }
    };

    let format_hint = parsed
        .format
        .as_deref()
        .or_else(|| req.query.get("format").map(String::as_str));
    let filename_hint = parsed
        .filename
        .as_deref()
        .or_else(|| req.query.get("filename").map(String::as_str));

    let bytes = match decode_base64_bounded(&parsed.content_base64) {
        Ok(b) => b,
        Err(err) => {
            return WireHttpInvokeResult {
                status: 400,
                headers,
                body: json!({ "error": err.to_string() }).to_string(),
            };
        }
    };

    match parse_document(&bytes, format_hint, filename_hint) {
        Ok(docir) => match serde_json::to_string(&docir) {
            Ok(body) => WireHttpInvokeResult {
                status: 200,
                headers,
                body,
            },
            Err(err) => WireHttpInvokeResult {
                status: 500,
                headers,
                body: json!({ "error": format!("serialize DocIr: {err}") }).to_string(),
            },
        },
        Err(err) => WireHttpInvokeResult {
            status: 400,
            headers,
            body: json!({ "error": err.to_string() }).to_string(),
        },
    }
}

async fn dispatch_tool_async(
    params: WireToolInvokeParams,
    cancel: CancellationToken,
) -> Result<WireToolResultParams, SdkError> {
    if cancel.is_cancelled() {
        return Err(SdkError::Cancelled);
    }
    let cancel_inner = cancel.clone();
    let mut blocking = tokio::task::spawn_blocking(move || {
        if cancel_inner.is_cancelled() {
            return Err(SdkError::Cancelled);
        }
        dispatch_tool(params)
    });
    tokio::select! {
        () = cancel.cancelled() => {
            blocking.abort();
            Err(SdkError::Cancelled)
        }
        joined = &mut blocking => {
            joined.map_err(|err| SdkError::Protocol(format!("blocking office tool task failed: {err}")))?
        }
    }
}

async fn handle_http_request_async(
    req: WireHttpInvokeParams,
    cancel: CancellationToken,
) -> Result<WireHttpInvokeResult, SdkError> {
    if cancel.is_cancelled() {
        return Err(SdkError::Cancelled);
    }
    let cancel_inner = cancel.clone();
    let mut blocking = tokio::task::spawn_blocking(move || {
        if cancel_inner.is_cancelled() {
            return Err(SdkError::Cancelled);
        }
        Ok(handle_http_request(req))
    });
    tokio::select! {
        () = cancel.cancelled() => {
            blocking.abort();
            Err(SdkError::Cancelled)
        }
        joined = &mut blocking => {
            joined.map_err(|err| SdkError::Protocol(format!("blocking office HTTP task failed: {err}")))?
        }
    }
}

fn build_wire_client(
    endpoint: String,
    token: String,
    plugin_id: String,
    version: String,
) -> Result<WireClient, SdkError> {
    let manifest = load_manifest()?;
    let mut config = WireClientConfig::new(endpoint, token, plugin_id.clone(), version);
    config.capabilities = manifest.capabilities.clone();
    config.manifest = Some(manifest);

    let mut builder = WireClient::builder(config);
    for descriptor in build_tool_descriptors(&plugin_id) {
        builder = builder.tool(
            descriptor,
            Arc::new(|params, cancel| Box::pin(dispatch_tool_async(params, cancel))),
        );
    }

    builder
        .on_http(Arc::new(|req, cancel| {
            Box::pin(handle_http_request_async(req, cancel))
        }))
        .on_health(Arc::new(|| {
            Box::pin(async move {
                Ok(json!({
                    "ok": true,
                    "plugin": DEFAULT_PLUGIN_ID,
                    "formats": ["docx", "xlsx", "pptx", "pdf"],
                }))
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

    let endpoint = env::var("FDBASE_WIRE_URL").map_err(|_| {
        SdkError::Protocol("FDBASE_WIRE_URL environment variable is required".to_string())
    })?;
    let token = env::var("FDBASE_PLUGIN_TOKEN").map_err(|_| {
        SdkError::Auth("FDBASE_PLUGIN_TOKEN environment variable is required".to_string())
    })?;
    let plugin_id = env::var("FDBASE_PLUGIN_ID").unwrap_or_else(|_| DEFAULT_PLUGIN_ID.to_string());
    let version =
        env::var("FDBASE_PLUGIN_VERSION").unwrap_or_else(|_| env!("CARGO_PKG_VERSION").to_string());

    let client = build_wire_client(endpoint, token, plugin_id, version)?;

    let shutdown = Default::default();
    let signal_token = Clone::clone(&shutdown);
    let run_fut = client.run_with_reconnect(shutdown);
    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        tracing::info!("shutdown signal received; closing ext-office-refinery sidecar");
        signal_token.cancel();
    });

    run_fut.await?;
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
    use crate::docir::{DocFormat, DocIr};

    #[test]
    fn embedded_manifest_is_valid_v2() -> Result<(), Box<dyn std::error::Error>> {
        let manifest = load_manifest()?;
        assert_eq!(manifest.schema_version, MANIFEST_SCHEMA_VERSION_V2);
        assert_eq!(manifest.id, "ext-office-refinery");
        assert_eq!(manifest.slug, "ext-office-refinery");
        assert_eq!(manifest.runtime.tier, RuntimeTier::Sidecar);
        assert_eq!(manifest.runtime.transport, TransportType::ReverseWs);
        assert_eq!(manifest.capabilities, vec!["tools", "http"]);
        assert_eq!(manifest.public_routes, vec!["/api/office/parse"]);
        assert!(manifest.permissions.egress_domains.is_empty());
        assert_eq!(manifest.tools.len(), 4);
        for tool in &manifest.tools {
            assert_eq!(tool.risk_level, ToolRiskLevel::ReadOnly);
        }
        Ok(())
    }

    #[test]
    fn wire_client_builds_with_valid_config() -> Result<(), Box<dyn std::error::Error>> {
        let _client = build_wire_client(
            "ws://127.0.0.1:9000/api/v1/ext/wire/ws".to_string(),
            "test-token".to_string(),
            DEFAULT_PLUGIN_ID.to_string(),
            "0.1.0".to_string(),
        )?;
        Ok(())
    }

    #[test]
    fn tool_generate_docx_then_parse_and_extract_tables_roundtrip()
    -> Result<(), Box<dyn std::error::Error>> {
        let gen_res = dispatch_tool(WireToolInvokeParams {
            tool_name: "office_generate_docx".to_string(),
            space_id: "sp-1".to_string(),
            arguments: json!({
                "title": "Design Spec",
                "paragraphs": ["Intro paragraph.", "Details paragraph."],
                "tables": [{
                    "headers": ["Metric", "Target"],
                    "rows": [["Latency", "< 20ms"], ["Egress", "0"]]
                }]
            }),
        })?;
        assert!(gen_res.ok);
        let b64 = gen_res.result_json["content_base64"]
            .as_str()
            .ok_or("missing content_base64")?;

        let parse_res = dispatch_tool(WireToolInvokeParams {
            tool_name: "office_parse_docir".to_string(),
            space_id: "sp-1".to_string(),
            arguments: json!({ "content_base64": b64 }),
        })?;
        assert!(parse_res.ok);
        let docir: DocIr = serde_json::from_value(parse_res.result_json)?;
        assert_eq!(docir.format, DocFormat::Docx);
        assert_eq!(docir.title, "Design Spec");
        assert_eq!(docir.tables.len(), 1);

        let table_res = dispatch_tool(WireToolInvokeParams {
            tool_name: "office_extract_tables".to_string(),
            space_id: "sp-1".to_string(),
            arguments: json!({ "content_base64": b64 }),
        })?;
        assert!(table_res.ok);
        assert_eq!(table_res.result_json["table_count"], json!(1));
        Ok(())
    }

    #[test]
    fn tool_generate_xlsx_then_http_parse_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let gen_res = dispatch_tool(WireToolInvokeParams {
            tool_name: "office_generate_xlsx".to_string(),
            space_id: "sp-1".to_string(),
            arguments: json!({
                "sheet_name": "Ledger",
                "headers": ["Account", "Amount"],
                "rows": [["Cash", "1000"], ["Receivables", "2500.5"]]
            }),
        })?;
        assert!(gen_res.ok);
        let b64 = gen_res.result_json["content_base64"]
            .as_str()
            .ok_or("missing content_base64")?;

        let http_res = handle_http_request(WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/api/office/parse".to_string(),
            query: HashMap::new(),
            headers: HashMap::new(),
            body: Some(json!({ "content_base64": b64 }).to_string()),
        });
        assert_eq!(http_res.status, 200);
        let docir: DocIr = serde_json::from_str(&http_res.body)?;
        assert_eq!(docir.format, DocFormat::Xlsx);
        assert_eq!(docir.title, "Ledger");
        assert_eq!(docir.tables.len(), 1);
        assert_eq!(docir.tables[0].rows.len(), 2);
        Ok(())
    }

    #[test]
    fn http_endpoint_handles_errors_and_spoofed_pdf() {
        let bad_method = handle_http_request(WireHttpInvokeParams {
            method: "GET".to_string(),
            path: "/api/office/parse".to_string(),
            query: HashMap::new(),
            headers: HashMap::new(),
            body: None,
        });
        assert_eq!(bad_method.status, 405);

        let not_found = handle_http_request(WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/api/office/other".to_string(),
            query: HashMap::new(),
            headers: HashMap::new(),
            body: None,
        });
        assert_eq!(not_found.status, 404);

        let spoofed_b64 = BASE64_STANDARD.encode(b"NOT_A_PDF_HEADER");
        let spoof_res = handle_http_request(WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/api/office/parse".to_string(),
            query: HashMap::new(),
            headers: HashMap::new(),
            body: Some(
                json!({
                    "content_base64": spoofed_b64,
                    "format": "pdf"
                })
                .to_string(),
            ),
        });
        assert_eq!(spoof_res.status, 400);
    }

    #[test]
    fn http_endpoint_parses_real_pdf() -> Result<(), Box<dyn std::error::Error>> {
        let pdf_bytes = crate::pdf::tests::build_sample_pdf(
            "HTTP PDF Test",
            &["BT /F1 15 Tf 72 720 Td (Hello PDF API) Tj ET"],
        );
        let b64 = BASE64_STANDARD.encode(&pdf_bytes);
        let res = handle_http_request(WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/api/office/parse".to_string(),
            query: HashMap::new(),
            headers: HashMap::new(),
            body: Some(json!({ "content_base64": b64 }).to_string()),
        });
        assert_eq!(res.status, 200);
        let docir: DocIr = serde_json::from_str(&res.body)?;
        assert_eq!(docir.format, DocFormat::Pdf);
        assert_eq!(docir.title, "HTTP PDF Test");
        assert_eq!(docir.chunks.len(), 1);
        assert_eq!(docir.chunks[0].text, "Hello PDF API");
        Ok(())
    }

    #[test]
    fn tool_rejects_zip_bomb_cleanly() -> Result<(), Box<dyn std::error::Error>> {
        use std::io::{Cursor, Write};
        use zip::CompressionMethod;
        use zip::write::SimpleFileOptions;

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            writer.start_file("word/document.xml", options)?;
            writer.write_all(&vec![0u8; 65 * 1024 * 1024])?;
            writer.finish()?;
        }

        let bomb_b64 = BASE64_STANDARD.encode(cursor.into_inner());
        let res = dispatch_tool(WireToolInvokeParams {
            tool_name: "office_parse_docir".to_string(),
            space_id: "sp-1".to_string(),
            arguments: json!({ "content_base64": bomb_b64 }),
        });
        assert!(res.is_err());

        let http_res = handle_http_request(WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/api/office/parse".to_string(),
            query: HashMap::new(),
            headers: HashMap::new(),
            body: Some(json!({ "content_base64": bomb_b64 }).to_string()),
        });
        assert_eq!(http_res.status, 400);
        assert!(http_res.body.contains("exceeds maximum"));
        Ok(())
    }

    #[test]
    fn tool_generate_multisheet_xlsx_and_parse_docir_markdown_summary()
    -> Result<(), Box<dyn std::error::Error>> {
        let gen_res = dispatch_tool(WireToolInvokeParams {
            tool_name: "office_generate_xlsx".to_string(),
            space_id: "sp-1".to_string(),
            arguments: json!({
                "sheets": [
                    {
                        "name": "报价单",
                        "headers": ["产品", "金额"],
                        "rows": [["主机 & 配件", "12500.5"]]
                    },
                    {
                        "name": "条款",
                        "headers": ["条目", "说明"],
                        "rows": [["交期", "30天"]]
                    }
                ]
            }),
        })?;
        assert!(gen_res.ok);
        assert_eq!(gen_res.result_json["sheet_count"], json!(2));
        let b64 = gen_res.result_json["content_base64"]
            .as_str()
            .ok_or("missing content_base64")?;

        let parse_res = dispatch_tool(WireToolInvokeParams {
            tool_name: "office_parse_docir".to_string(),
            space_id: "sp-1".to_string(),
            arguments: json!({ "content_base64": b64 }),
        })?;
        assert!(parse_res.ok);
        let docir: DocIr = serde_json::from_value(parse_res.result_json)?;
        assert_eq!(docir.page_count, 2);
        assert_eq!(docir.tables.len(), 2);
        assert_eq!(docir.tables[0].locator, "sheet:1#table:0");
        assert_eq!(docir.tables[1].locator, "sheet:2#table:1");
        assert!(docir.markdown_summary.contains("## Sheet 1: 报价单"));
        assert!(docir.markdown_summary.contains("## Sheet 2: 条款"));
        Ok(())
    }

    #[tokio::test]
    async fn async_dispatch_offloads_to_blocking_pool_and_honors_cancellation()
    -> Result<(), Box<dyn std::error::Error>> {
        let flate_pdf = crate::pdf::tests::build_flate_pdf(
            "Compressed Brief",
            &[
                "BT /F1 16 Tf 72 720 Td (FlateDecode Heading) Tj /F1 12 Tf 0 -20 Td (Compressed body text.) Tj ET",
            ],
        )?;
        let b64 = BASE64_STANDARD.encode(&flate_pdf);

        let parsed = dispatch_tool_async(
            WireToolInvokeParams {
                tool_name: "office_parse_docir".to_string(),
                space_id: "sp-1".to_string(),
                arguments: json!({ "content_base64": b64 }),
            },
            CancellationToken::new(),
        )
        .await?;
        assert!(parsed.ok);
        let docir: DocIr = serde_json::from_value(parsed.result_json)?;
        assert_eq!(docir.chunks.len(), 2);
        assert_eq!(docir.chunks[0].text, "FlateDecode Heading");
        assert_eq!(docir.chunks[1].text, "Compressed body text.");

        // Cancelled token returns SdkError::Cancelled without executing CPU work.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let tool_err = dispatch_tool_async(
            WireToolInvokeParams {
                tool_name: "office_parse_docir".to_string(),
                space_id: "sp-1".to_string(),
                arguments: json!({ "content_base64": b64 }),
            },
            cancelled.clone(),
        )
        .await
        .err()
        .ok_or("expected cancelled tool error")?;
        assert!(matches!(tool_err, SdkError::Cancelled));

        let http_err = handle_http_request_async(
            WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/api/office/parse".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: Some(json!({ "content_base64": b64 }).to_string()),
            },
            cancelled,
        )
        .await
        .err()
        .ok_or("expected cancelled http error")?;
        assert!(matches!(http_err, SdkError::Cancelled));
        Ok(())
    }
}
