//! Static SPA asset serving and fallback handler for `fdbase-server`.

use std::path::{Component, Path, PathBuf};

use axum::Json;
use axum::extract::State;
use axum::http::{StatusCode, Uri, header};
use axum::response::{Html, IntoResponse, Response};
use fdbase_proto::AppError;

use crate::state::AppState;

const FALLBACK_SPA_HTML: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\" /><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" /><title>FDBase</title></head><body><main><h1>FDBase</h1><p>Frontend assets (<code>web/dist</code>) are not built yet.</p></main></body></html>";

#[cfg(feature = "embed-web")]
#[derive(rust_embed::RustEmbed)]
#[folder = "../../../apps/web/dist"]
struct EmbeddedWebAssets;

pub(crate) async fn spa_fallback(State(state): State<AppState>, uri: Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');
    if raw_path == "api" || raw_path.starts_with("api/") {
        let body = AppError::NotFound(format!("route '/{raw_path}' not found")).to_error_body();
        return (StatusCode::NOT_FOUND, Json(body)).into_response();
    }

    let sanitized = sanitize_relative_path(raw_path);

    // 1. Prefer runtime filesystem `web/dist` when present (supports local dev & hot overrides).
    if state.web_dist_dir.is_dir() {
        if let Some(rel_path) = sanitized.as_ref() {
            let candidate = state.web_dist_dir.join(rel_path);
            if candidate.is_file()
                && let Ok(bytes) = tokio::fs::read(&candidate).await
            {
                let mime = mime_guess::from_path(&candidate).first_or_octet_stream();
                return ([(header::CONTENT_TYPE, mime.as_ref().to_string())], bytes)
                    .into_response();
            }
        }

        let index_path = state.web_dist_dir.join("index.html");
        if index_path.is_file()
            && let Ok(html) = tokio::fs::read_to_string(&index_path).await
        {
            return Html(html).into_response();
        }
    }

    // 2. Fall back to compile-time embedded `web/dist` when built with `--features embed-web`.
    #[cfg(feature = "embed-web")]
    {
        if let Some(rel_path) = sanitized.as_ref()
            && let Some(key) = rel_path.to_str()
            && let Some(asset) = EmbeddedWebAssets::get(key)
        {
            let mime = mime_guess::from_path(key).first_or_octet_stream();
            let cache_control = if key.starts_with("assets/") {
                "public, max-age=31536000, immutable"
            } else {
                "no-cache"
            };
            return (
                [
                    (header::CONTENT_TYPE, mime.as_ref().to_string()),
                    (header::CACHE_CONTROL, cache_control.to_string()),
                ],
                asset.data.into_owned(),
            )
                .into_response();
        }

        if let Some(index) = EmbeddedWebAssets::get("index.html") {
            return (
                [
                    (header::CONTENT_TYPE, "text/html; charset=utf-8".to_string()),
                    (header::CACHE_CONTROL, "no-cache".to_string()),
                ],
                index.data.into_owned(),
            )
                .into_response();
        }
    }

    Html(FALLBACK_SPA_HTML).into_response()
}

fn sanitize_relative_path(raw: &str) -> Option<PathBuf> {
    if raw.is_empty() {
        return None;
    }
    let mut clean = PathBuf::new();
    for component in Path::new(raw).components() {
        match component {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    (!clean.as_os_str().is_empty()).then_some(clean)
}
