//! Knowledge Base document download route with RFC 5987 UTF-8 `Content-Disposition`.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::IntoResponse;
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;
use fdbase_proto::{DocumentId, ErrorBody, SpaceRole};

use super::require_kb_space_access;
use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Downloads a document's raw binary or markdown payload.
#[utoipa::path(
    get,
    path = "/api/v1/kb/documents/{id}/download",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(("id" = DocumentId, Path, description = "Document ID")),
    responses(
        (status = 200, description = "Raw document bytes", content_type = "application/octet-stream"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Document not found", body = ErrorBody)
    )
)]
pub async fn download_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<DocumentId>,
) -> ApiResult<impl IntoResponse> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
        .await?;
    let existing = services.kb.get_document(&principal, id).await?;
    require_kb_space_access(services, &principal, existing.space_id, SpaceRole::Viewer).await?;

    let (filename, mime_type, bytes) = services.kb.download_file(&principal, id).await?;

    let mut headers = HeaderMap::new();
    let content_type = HeaderValue::from_str(&mime_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    headers.insert(header::CONTENT_TYPE, content_type);

    let disposition_str = build_content_disposition_attachment(&filename);
    if let Ok(val) = HeaderValue::from_str(&disposition_str) {
        headers.insert(header::CONTENT_DISPOSITION, val);
    }

    Ok((headers, bytes))
}

/// Builds an RFC 5987 compliant `Content-Disposition: attachment` header preserving UTF-8 / CJK
/// filenames via `filename*=UTF-8''...` alongside a safe ASCII fallback `filename="..."`.
pub(crate) fn build_content_disposition_attachment(filename: &str) -> String {
    let sanitized: String = filename.chars().filter(|c| !c.is_control()).collect();
    let clean = sanitized.trim();
    let effective = if clean.is_empty() { "download" } else { clean };

    let ascii_fallback: String = effective
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let ascii_fallback = if ascii_fallback.trim().is_empty() {
        "download".to_string()
    } else {
        ascii_fallback
    };

    let percent_encoded = encode_rfc5987_attr_value(effective);
    format!("attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{percent_encoded}")
}

fn encode_rfc5987_attr_value(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len() * 3);
    for &byte in input.as_bytes() {
        let is_attr_char = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            );
        if is_attr_char {
            out.push(char::from(byte));
        } else {
            out.push('%');
            out.push(char::from(HEX[usize::from(byte >> 4)]));
            out.push(char::from(HEX[usize::from(byte & 0x0F)]));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_disposition_emits_rfc5987_utf8_and_ascii_fallback() {
        assert_eq!(
            build_content_disposition_attachment("guide.md"),
            "attachment; filename=\"guide.md\"; filename*=UTF-8''guide.md"
        );
        assert_eq!(
            build_content_disposition_attachment("产品规划 2026.md"),
            "attachment; filename=\"____ 2026.md\"; filename*=UTF-8''%E4%BA%A7%E5%93%81%E8%A7%84%E5%88%92%202026.md"
        );
        let injected = build_content_disposition_attachment("evil\"\r\nX-Test: 1.txt");
        assert!(!injected.contains('\r') && !injected.contains('\n'));
        assert!(
            injected.starts_with("attachment; filename=\"evil_X-Test_ 1.txt\"; filename*=UTF-8''")
        );
    }
}
