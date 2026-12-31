//! Desktop native I/O & server interaction subsystem sunk from Electron main process into `edge-core`:
//! - Streaming SHA-256 verified local file cache (`stats`, `clear`, `download`) with `0700` `realpath`
//!   containment, `O_NOFOLLOW` symlink rejection, Content-Length & mid-stream byte caps, and LRU budget eviction.
//! - Native `fdbase` `/api/v1/capabilities` + `/api/v1/plugins` capability & route resolution (`meetings`, `agent`, `task`).
//! - Native `fdbase` Quick Capture (`POST /api/v1/kb/documents` & `POST /api/v1/kb/upload`) and streaming drop-ingest.
//!
//! Zero OS audio or GUI dependencies so `edge-core` stays headless-compatible.

use std::error::Error as StdError;
use std::fmt;
use std::fs;
use std::io::{Read, Write as _};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use bytes::Bytes;
use chrono::Utc;
use reqwest::header::{
    ACCEPT, AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, COOKIE, ETAG, IF_NONE_MATCH, ORIGIN,
    REFERER,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;
use uuid::Uuid;

use crate::credentials::{
    CredentialStore, atomic_write_private_file, ensure_private_dir, get_secret_async,
    read_regular_file_nofollow,
};
use crate::error::{EdgeError, EdgeResult};
use crate::ipc::ServerProfile;
use crate::tls::build_rustls_client_config;
use crate::watch_folder::should_hard_ignore_rel_path;

pub const DEFAULT_MAX_CACHE_FILE_BYTES: u64 = 100 * 1024 * 1024; // 100 MiB
pub const DEFAULT_MAX_FILE_CACHE_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB
const UI_MANIFEST_TIMEOUT: Duration = Duration::from_secs(4);
const QUICK_CAPTURE_TIMEOUT: Duration = Duration::from_secs(15);
const FILE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug)]
pub struct OriginMismatchRedirectError {
    pub expected_origin: String,
    pub target_url: String,
}

impl fmt::Display for OriginMismatchRedirectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "ORIGIN_MISMATCH: cross-origin redirect from '{}' to '{}'",
            self.expected_origin, self.target_url
        )
    }
}

impl StdError for OriginMismatchRedirectError {}

/// Inspects a `reqwest::Error` causal chain to check if our same-origin redirect guard blocked a cross-origin redirect.
pub fn is_origin_mismatch_error(err: &reqwest::Error) -> bool {
    let mut cur: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(e) = cur {
        if e.downcast_ref::<OriginMismatchRedirectError>().is_some() {
            return true;
        }
        cur = e.source();
    }
    err.to_string().contains("ORIGIN_MISMATCH")
}

/// Strictly validates that `raw_url` is a clean `http:`/`https:` URL without credentials or control
/// characters and shares the exact ASCII origin (`scheme://host[:port]`) of `server_origin`.
pub fn is_same_server_origin(raw_url: &str, server_origin: &str) -> bool {
    if raw_url.is_empty()
        || raw_url.len() > 4096
        || raw_url != raw_url.trim()
        || raw_url.bytes().any(|b| b < 0x20 || b == 0x7f)
        || server_origin.is_empty()
        || server_origin.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return false;
    }
    let (Ok(target), Ok(base)) = (Url::parse(raw_url), Url::parse(server_origin.trim())) else {
        return false;
    };
    if !matches!(target.scheme(), "http" | "https")
        || !matches!(base.scheme(), "http" | "https")
        || !target.username().is_empty()
        || target.password().is_some()
        || !base.username().is_empty()
        || base.password().is_some()
        || target.host_str().is_none()
        || base.host_str().is_none()
    {
        return false;
    }
    target.origin() == base.origin()
}

/// Resolves a relative or absolute path/URL against `server_origin`, returning `Err("ORIGIN_MISMATCH")`
/// if the resulting URL escapes `server_origin`.
pub fn resolve_same_origin_url(
    raw_path_or_url: &str,
    server_origin: &str,
) -> Result<Url, &'static str> {
    let trimmed = raw_path_or_url.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("INVALID_URL");
    }
    let base = Url::parse(server_origin.trim()).map_err(|_| "INVALID_URL")?;
    let base_with_slash = if server_origin.ends_with('/') {
        base.clone()
    } else {
        Url::parse(&format!("{}/", server_origin.trim_end_matches('/')))
            .map_err(|_| "INVALID_URL")?
    };
    let resolved = base_with_slash.join(trimmed).map_err(|_| "INVALID_URL")?;
    if !matches!(resolved.scheme(), "http" | "https")
        || !resolved.username().is_empty()
        || resolved.password().is_some()
        || resolved.origin() != base.origin()
    {
        return Err("ORIGIN_MISMATCH");
    }
    Ok(resolved)
}

/// Builds a `reqwest::Client` using `rustls` (`ring`), optional SPKI pinning, and a strict
/// same-origin redirect policy that aborts before following any cross-origin 3xx redirect.
pub fn build_same_origin_http_client(
    server_origin: &str,
    pinned_spki_sha256: Option<&str>,
    timeout: Duration,
) -> EdgeResult<reqwest::Client> {
    let base = Url::parse(server_origin.trim()).map_err(|e| {
        EdgeError::InvalidConfig(format!("invalid server origin '{server_origin}': {e}"))
    })?;
    let expected_origin = base.origin();
    let expected_origin_label = expected_origin.ascii_serialization();
    let tls_config = build_rustls_client_config(pinned_spki_sha256)?;

    let policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error("too many HTTP redirects");
        }
        let next = attempt.url();
        if !matches!(next.scheme(), "http" | "https")
            || !next.username().is_empty()
            || next.password().is_some()
            || next.origin() != expected_origin
        {
            let target_url = next.to_string();
            return attempt.error(OriginMismatchRedirectError {
                expected_origin: expected_origin_label.clone(),
                target_url,
            });
        }
        attempt.follow()
    });

    reqwest::Client::builder()
        .tls_backend_preconfigured((*tls_config).clone())
        .timeout(timeout)
        .redirect(policy)
        .pool_max_idle_per_host(4)
        .user_agent(concat!("FDBase-Edge/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| EdgeError::Tls(format!("failed to build same-origin HTTP client: {e}")))
}

/// Attaches server origin, referer, and either stored Bearer token (`CredentialStore`) or transient
/// Electron partition `Cookie` header to an outgoing `reqwest::RequestBuilder`.
pub fn attach_server_auth_and_origin(
    mut builder: reqwest::RequestBuilder,
    server_origin: &str,
    bearer_token: Option<&str>,
    cookie_header: Option<&str>,
    include_referer: bool,
) -> reqwest::RequestBuilder {
    let clean_origin = server_origin.trim().trim_end_matches('/');
    builder = builder.header(ORIGIN, clean_origin);
    if include_referer {
        builder = builder.header(REFERER, format!("{clean_origin}/"));
    }
    if let Some(tok) = bearer_token
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.bytes().any(|b| b < 0x20 || b == 0x7f))
    {
        builder = builder.header(AUTHORIZATION, format!("Bearer {tok}"));
    } else if let Some(cookie) = cookie_header
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.bytes().any(|b| b < 0x20 || b == 0x7f))
    {
        builder = builder.header(COOKIE, cookie);
    }
    builder
}

pub fn lookup_server_bearer(credentials: &dyn CredentialStore, server_id: &str) -> Option<String> {
    credentials
        .get_secret(&format!("server:{server_id}:token"))
        .ok()
        .flatten()
        .map(|z| z.as_str().to_string())
}

pub async fn lookup_server_bearer_async(
    credentials: &Arc<dyn CredentialStore>,
    server_id: &str,
) -> Option<String> {
    get_secret_async(credentials, &format!("server:{server_id}:token"))
        .await
        .ok()
        .flatten()
        .map(|z| z.as_str().to_string())
}

// --- UI Manifest Capability & Route Resolution ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UiTargetKind {
    Meetings,
    Agent,
    Task,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedUiTarget {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<String>,
    pub provider: String, // "plugin" | "builtin" | "none"
    pub missing_plugin_slug: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveUiRouteRequest {
    pub kind: UiTargetKind,
    pub cookie_header: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveUiRouteResponse {
    pub status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<String>,
    pub provider: String,
    pub missing_plugin_slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

fn safe_relative_route(raw: Option<&str>) -> Option<String> {
    let s = raw?;
    if s.starts_with('/') && !s.starts_with("//") && !s.bytes().any(|b| b < 0x20 || b == 0x7f) {
        Some(s.to_string())
    } else {
        None
    }
}

pub fn append_route_query(route: &str, key: &str, value: &str) -> String {
    let encoded: String = url::form_urlencoded::byte_serialize(value.as_bytes()).collect();
    let sep = if route.contains('?') { '&' } else { '?' };
    format!("{route}{sep}{key}={encoded}")
}

/// Pure function resolving dynamic routes from native `fdbase` `/api/v1/capabilities`
/// (`enabled_plugins`), `/api/v1/plugins`, or legacy `/api/v1/extensions/ui-manifest`.
pub fn resolve_ui_manifest_target(
    manifest: Option<&serde_json::Value>,
    kind: UiTargetKind,
) -> ResolvedUiTarget {
    let missing_slug = match kind {
        UiTargetKind::Meetings => "workspace-meetings",
        UiTargetKind::Agent => "workspace-hub-chat",
        UiTargetKind::Task => "workspace-projects",
    };
    let Some(m) = manifest.and_then(|v| v.as_object()) else {
        return ResolvedUiTarget {
            route: None,
            provider: "none".to_string(),
            missing_plugin_slug: missing_slug.to_string(),
        };
    };

    let caps = m.get("capabilities").and_then(|v| v.as_object());
    let exts = m.get("extensions").and_then(|v| v.as_array());
    let slots = m.get("slots").and_then(|v| v.as_array());
    let enabled_plugins = m.get("enabled_plugins").and_then(|v| v.as_array());
    let rust_plugins = m.get("plugins").and_then(|v| v.as_array());

    let has = |slugs: &[&str], cap_tokens: &[&str]| -> bool {
        if let Some(ep) = enabled_plugins
            && ep
                .iter()
                .filter_map(|v| v.as_str())
                .any(|p| slugs.contains(&p))
        {
            return true;
        }
        if let Some(rp) = rust_plugins {
            for plugin in rp {
                let Some(obj) = plugin.as_object() else {
                    continue;
                };
                if obj.get("enabled").and_then(|v| v.as_bool()) != Some(true) {
                    continue;
                }
                let id_match = obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| slugs.contains(&s));
                let mod_match = obj
                    .get("module_id")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| slugs.contains(&s));
                if id_match || mod_match {
                    return true;
                }
            }
        }
        if let Some(c) = caps
            && (slugs
                .iter()
                .any(|s| c.get(*s).and_then(|v| v.as_bool()) == Some(true))
                || cap_tokens
                    .iter()
                    .any(|ct| c.get(*ct).and_then(|v| v.as_bool()) == Some(true)))
        {
            return true;
        }
        if let Some(list) = exts {
            for ext in list {
                let Some(obj) = ext.as_object() else { continue };
                if obj.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
                    continue;
                }
                if let Some(slug) = obj.get("slug").and_then(|v| v.as_str())
                    && slugs.contains(&slug)
                {
                    return true;
                }
                if let Some(ecaps) = obj.get("capabilities").and_then(|v| v.as_array())
                    && ecaps
                        .iter()
                        .filter_map(|v| v.as_str())
                        .any(|c| cap_tokens.contains(&c))
                {
                    return true;
                }
            }
        }
        false
    };

    let slot_path =
        |slugs: &[&str], cap_tokens: &[&str], fallback_path: Option<&str>| -> Option<String> {
            let list = slots?;
            for slot_val in list {
                let Some(s) = slot_val.as_object() else {
                    continue;
                };
                if let Some(slot_kind) = s.get("slot").and_then(|v| v.as_str())
                    && slot_kind != "view.route"
                    && slot_kind != "nav.workspace"
                {
                    continue;
                }
                let Some(p) = safe_relative_route(s.get("path").and_then(|v| v.as_str())) else {
                    continue;
                };
                let ext_match = s
                    .get("extension")
                    .and_then(|v| v.as_str())
                    .is_some_and(|e| slugs.contains(&e));
                let nav_match = s
                    .get("nav_key")
                    .and_then(|v| v.as_str())
                    .is_some_and(|n| slugs.contains(&n));
                let cap_match = s
                    .get("capability")
                    .and_then(|v| v.as_str())
                    .is_some_and(|c| cap_tokens.contains(&c));
                let fb_match = fallback_path.is_some_and(|fb| p == fb);
                if ext_match || nav_match || cap_match || fb_match {
                    return Some(p);
                }
            }
            None
        };

    match kind {
        UiTargetKind::Meetings => {
            let p = slot_path(
                &["workspace-meetings"],
                &["cap.workspace.meetings/v1"],
                None,
            );
            if p.is_some() || has(&["workspace-meetings"], &["cap.workspace.meetings/v1"]) {
                return ResolvedUiTarget {
                    route: Some(p.unwrap_or_else(|| "/workspace/meetings".to_string())),
                    provider: "plugin".to_string(),
                    missing_plugin_slug: missing_slug.to_string(),
                };
            }
            let b = slot_path(&["ext-meetings", "meetings"], &[], Some("/meetings"));
            if b.is_some() || has(&["ext-meetings", "meetings"], &[]) {
                return ResolvedUiTarget {
                    route: Some(b.unwrap_or_else(|| "/meetings".to_string())),
                    provider: "builtin".to_string(),
                    missing_plugin_slug: missing_slug.to_string(),
                };
            }
        }
        UiTargetKind::Agent => {
            let p = slot_path(
                &["workspace-hub-chat"],
                &["cap.workspace.hub-chat/v1"],
                None,
            );
            if p.is_some() || has(&["workspace-hub-chat"], &["cap.workspace.hub-chat/v1"]) {
                return ResolvedUiTarget {
                    route: Some(p.unwrap_or_else(|| "/workspace/hub-chat".to_string())),
                    provider: "plugin".to_string(),
                    missing_plugin_slug: missing_slug.to_string(),
                };
            }
            let b = slot_path(
                &["ext-conversations", "conversations", "chat"],
                &[],
                Some("/hub"),
            );
            if b.is_some() || has(&["ext-conversations", "conversations", "chat"], &[]) {
                return ResolvedUiTarget {
                    route: Some(b.unwrap_or_else(|| "/hub".to_string())),
                    provider: "builtin".to_string(),
                    missing_plugin_slug: missing_slug.to_string(),
                };
            }
        }
        UiTargetKind::Task => {
            let p = slot_path(
                &["workspace-projects", "ext-pm"],
                &["cap.workspace.projects/v1"],
                None,
            );
            if p.is_some()
                || has(
                    &["workspace-projects", "ext-pm"],
                    &["cap.workspace.projects/v1"],
                )
            {
                let default_route = if has(&["workspace-projects"], &["cap.workspace.projects/v1"])
                {
                    "/workspace/projects"
                } else {
                    "/spaces"
                };
                return ResolvedUiTarget {
                    route: Some(p.unwrap_or_else(|| default_route.to_string())),
                    provider: "plugin".to_string(),
                    missing_plugin_slug: missing_slug.to_string(),
                };
            }
            let b = slot_path(&["ext-projects", "projects"], &[], Some("/projects"));
            if b.is_some() || has(&["ext-projects", "projects"], &[]) {
                return ResolvedUiTarget {
                    route: Some(b.unwrap_or_else(|| "/projects".to_string())),
                    provider: "builtin".to_string(),
                    missing_plugin_slug: missing_slug.to_string(),
                };
            }
        }
    }

    ResolvedUiTarget {
        route: None,
        provider: "none".to_string(),
        missing_plugin_slug: missing_slug.to_string(),
    }
}

pub struct FetchedUiManifest {
    pub status: u16,
    pub manifest: Option<serde_json::Value>,
    pub origin_mismatch: bool,
}

async fn fetch_json_manifest_endpoint(
    client: &reqwest::Client,
    server: &ServerProfile,
    path: &str,
    bearer_token: Option<&str>,
    cookie_header: Option<&str>,
) -> FetchedUiManifest {
    let endpoint = format!("{}{path}", server.url.trim_end_matches('/'));
    let req = attach_server_auth_and_origin(
        client
            .get(&endpoint)
            .header(ACCEPT, "application/json")
            .header("X-Client-Version", env!("CARGO_PKG_VERSION"))
            .header("X-Client-Platform", "desktop"),
        &server.url,
        bearer_token,
        cookie_header,
        false,
    );
    match req.send().await {
        Ok(resp) => {
            if !is_same_server_origin(resp.url().as_str(), &server.url) {
                return FetchedUiManifest {
                    status: 0,
                    manifest: None,
                    origin_mismatch: true,
                };
            }
            let status = resp.status().as_u16();
            if !resp.status().is_success() {
                return FetchedUiManifest {
                    status,
                    manifest: None,
                    origin_mismatch: false,
                };
            }
            let parsed = resp.json::<serde_json::Value>().await.ok();
            let manifest = match parsed {
                Some(serde_json::Value::Object(map)) => Some(serde_json::Value::Object(map)),
                Some(serde_json::Value::Array(arr)) => Some(serde_json::json!({ "plugins": arr })),
                _ => None,
            };
            FetchedUiManifest {
                status,
                manifest,
                origin_mismatch: false,
            }
        }
        Err(err) => FetchedUiManifest {
            status: 0,
            manifest: None,
            origin_mismatch: is_origin_mismatch_error(&err),
        },
    }
}

fn manifest_has_plugin_metadata(val: &serde_json::Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    obj.get("enabled_plugins").is_some_and(|v| v.is_array())
        || obj.get("plugins").is_some_and(|v| v.is_array())
        || obj.get("extensions").is_some_and(|v| v.is_array())
        || obj.get("slots").is_some_and(|v| v.is_array())
        || obj.get("capabilities").is_some_and(|v| v.is_object())
}

pub async fn fetch_ui_manifest(
    server: &ServerProfile,
    bearer_token: Option<&str>,
    cookie_header: Option<&str>,
) -> FetchedUiManifest {
    let Ok(client) = build_same_origin_http_client(
        &server.url,
        server.pinned_cert_spki_sha256.as_deref(),
        UI_MANIFEST_TIMEOUT,
    ) else {
        return FetchedUiManifest {
            status: 0,
            manifest: None,
            origin_mismatch: false,
        };
    };

    // 1. Primary native `fdbase` capabilities handshake (`GET /api/v1/capabilities`).
    let caps = fetch_json_manifest_endpoint(
        &client,
        server,
        "/api/v1/capabilities",
        bearer_token,
        cookie_header,
    )
    .await;
    if caps.origin_mismatch
        || caps
            .manifest
            .as_ref()
            .is_some_and(manifest_has_plugin_metadata)
    {
        return caps;
    }

    // 2. Native `fdbase` Core Plugins list (`GET /api/v1/plugins`).
    let plugins = fetch_json_manifest_endpoint(
        &client,
        server,
        "/api/v1/plugins",
        bearer_token,
        cookie_header,
    )
    .await;
    if plugins.origin_mismatch
        || plugins
            .manifest
            .as_ref()
            .is_some_and(manifest_has_plugin_metadata)
    {
        return plugins;
    }

    // 3. Transitional fallback for legacy servers exposing `/api/v1/extensions/ui-manifest`.
    fetch_json_manifest_endpoint(
        &client,
        server,
        "/api/v1/extensions/ui-manifest",
        bearer_token,
        cookie_header,
    )
    .await
}

pub async fn resolve_server_ui_route(
    server: &ServerProfile,
    bearer_token: Option<&str>,
    cookie_header: Option<&str>,
    kind: UiTargetKind,
) -> ResolveUiRouteResponse {
    let fetched = fetch_ui_manifest(server, bearer_token, cookie_header).await;
    if fetched.origin_mismatch {
        let fallback = resolve_ui_manifest_target(None, kind);
        return ResolveUiRouteResponse {
            status: 0,
            route: None,
            provider: "none".to_string(),
            missing_plugin_slug: fallback.missing_plugin_slug,
            error_code: Some("ORIGIN_MISMATCH".to_string()),
        };
    }
    let resolved = resolve_ui_manifest_target(fetched.manifest.as_ref(), kind);
    ResolveUiRouteResponse {
        status: fetched.status,
        route: resolved.route,
        provider: resolved.provider,
        missing_plugin_slug: resolved.missing_plugin_slug,
        error_code: None,
    }
}

// --- Quick Capture Note Upload & Route Resolution ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCaptureSubmitRequest {
    pub server_id: String,
    pub mode: String, // "note" | "agent" | "task"
    pub text: String,
    pub title: Option<String>,
    pub space_slug: Option<String>,
    pub cookie_header: Option<String>,
    #[serde(default, alias = "image_data_url")]
    pub image_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCaptureSubmitResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>, // "SAVED" | "OPENED" | "AUTH_REQUIRED" | "NOTE_SAVE_FAILED" | "IMAGE_UPLOAD_FAILED"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_plugin_slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_detail: Option<String>,
}

pub fn sanitize_quick_note_stem(title: Option<&str>, text: &str) -> String {
    let base = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            text.trim()
                .lines()
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("");
    let truncated: String = base.chars().take(48).collect();
    let mut out = String::with_capacity(truncated.len());
    let mut prev_dash = false;
    for ch in truncated.chars() {
        let replace = matches!(
            ch,
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '.'
        ) || ch.is_control()
            || ch.is_whitespace();
        if replace {
            if !prev_dash && !out.is_empty() {
                out.push('-');
                prev_dash = true;
            }
        } else {
            out.push(ch);
            prev_dash = ch == '-';
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "quick-note".to_string()
    } else {
        trimmed.to_string()
    }
}

fn sanitize_space_slug_segment(raw: Option<&str>) -> String {
    let candidate = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("personal");
    let cleaned: String = candidate
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "personal".to_string()
    } else {
        cleaned
    }
}

const MAX_QUICK_CAPTURE_IMAGE_DATA_URL_BYTES: usize = 10 * 1024 * 1024;

fn quick_capture_error(
    code: &str,
    message: impl Into<String>,
    raw_detail: Option<String>,
) -> QuickCaptureSubmitResponse {
    QuickCaptureSubmitResponse {
        ok: false,
        code: Some(code.to_string()),
        route: None,
        note_path: None,
        missing_plugin_slug: None,
        error_code: Some(code.to_string()),
        message: Some(message.into()),
        raw_detail,
    }
}

fn sanitize_multipart_header_value(raw: &str) -> String {
    raw.chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '"') && !c.is_control())
        .collect()
}

/// Builds an RFC 7578 `multipart/form-data` request body targeting native `fdbase`
/// `POST /api/v1/kb/upload` (`space_id` + `file`).
pub fn build_kb_multipart_bytes(
    space_id: &str,
    filename: &str,
    mime_type: &str,
    file_bytes: &[u8],
) -> (Vec<u8>, String) {
    let boundary = format!("fdbase-kb-{}", Uuid::new_v4().simple());
    let safe_space = sanitize_multipart_header_value(space_id);
    let safe_name = sanitize_multipart_header_value(filename);
    let safe_mime = sanitize_multipart_header_value(mime_type);
    let mut body = Vec::with_capacity(file_bytes.len().saturating_add(384));
    let _ = write!(
        &mut body,
        "--{boundary}\r\nContent-Disposition: form-data; name=\"space_id\"\r\n\r\n{safe_space}\r\n\
         --{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\n\
         Content-Type: {safe_mime}\r\n\r\n"
    );
    body.extend_from_slice(file_bytes);
    let _ = write!(&mut body, "\r\n--{boundary}--\r\n");
    (body, format!("multipart/form-data; boundary={boundary}"))
}

enum KbMultipartStreamPhase {
    Prefix,
    File,
    Done,
}

/// Streams a regular `std::fs::File` into an RFC 7578 `multipart/form-data` `reqwest::Body`
/// in bounded 64 KiB chunks (`O(1)` RAM) for native `fdbase` `POST /api/v1/kb/upload`.
pub fn build_kb_multipart_file_stream(
    space_id: &str,
    filename: &str,
    mime_type: &str,
    std_file: std::fs::File,
    file_len: u64,
    on_chunk: Option<Arc<dyn Fn(u64) + Send + Sync>>,
) -> (reqwest::Body, String, u64) {
    let boundary = format!("fdbase-kb-{}", Uuid::new_v4().simple());
    let safe_space = sanitize_multipart_header_value(space_id);
    let safe_name = sanitize_multipart_header_value(filename);
    let safe_mime = sanitize_multipart_header_value(mime_type);

    let mut prefix = Vec::with_capacity(320);
    let _ = write!(
        &mut prefix,
        "--{boundary}\r\nContent-Disposition: form-data; name=\"space_id\"\r\n\r\n{safe_space}\r\n\
         --{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\n\
         Content-Type: {safe_mime}\r\n\r\n"
    );
    let suffix = format!("\r\n--{boundary}--\r\n").into_bytes();
    let total_len = (prefix.len() as u64)
        .saturating_add(file_len)
        .saturating_add(suffix.len() as u64);
    let content_type = format!("multipart/form-data; boundary={boundary}");
    let async_file = tokio::fs::File::from_std(std_file);

    let stream = futures_util::stream::unfold(
        (
            KbMultipartStreamPhase::Prefix,
            Some(Bytes::from(prefix)),
            async_file,
            Some(Bytes::from(suffix)),
            0u64,
            on_chunk,
        ),
        |(phase, mut pre, mut f, mut suf, mut sent, cb)| async move {
            match phase {
                KbMultipartStreamPhase::Prefix => {
                    let b = pre.take().unwrap_or_default();
                    Some((
                        Ok::<Bytes, std::io::Error>(b),
                        (KbMultipartStreamPhase::File, None, f, suf, sent, cb),
                    ))
                }
                KbMultipartStreamPhase::File => {
                    let mut buf = vec![0u8; 64 * 1024];
                    match f.read(&mut buf).await {
                        Ok(0) => {
                            let b = suf.take().unwrap_or_default();
                            Some((
                                Ok(b),
                                (KbMultipartStreamPhase::Done, None, f, None, sent, cb),
                            ))
                        }
                        Ok(n) => {
                            buf.truncate(n);
                            sent = sent.saturating_add(n as u64);
                            if let Some(ref notify) = cb {
                                notify(sent);
                            }
                            Some((
                                Ok(Bytes::from(buf)),
                                (KbMultipartStreamPhase::File, None, f, suf, sent, cb),
                            ))
                        }
                        Err(err) => Some((
                            Err(err),
                            (KbMultipartStreamPhase::Done, None, f, None, sent, cb),
                        )),
                    }
                }
                KbMultipartStreamPhase::Done => None,
            }
        },
    );

    (reqwest::Body::wrap_stream(stream), content_type, total_len)
}

/// Resolves a space slug or ID to a native `fdbase` `SpaceId` via `GET /api/v1/spaces`.
/// If `space_slug_or_id` is already a UUID or the spaces endpoint is unavailable, returns it verbatim.
pub async fn resolve_space_id_for_origin(
    client: &reqwest::Client,
    server_origin: &str,
    bearer_token: Option<&str>,
    cookie_header: Option<&str>,
    space_slug_or_id: &str,
) -> String {
    let trimmed = space_slug_or_id.trim();
    if trimmed.is_empty() || Uuid::parse_str(trimmed).is_ok() {
        return trimmed.to_string();
    }
    let endpoint = format!("{}/api/v1/spaces", server_origin.trim_end_matches('/'));
    let req = attach_server_auth_and_origin(
        client
            .get(&endpoint)
            .header(ACCEPT, "application/json")
            .header("X-Client-Version", env!("CARGO_PKG_VERSION"))
            .header("X-Client-Platform", "desktop"),
        server_origin,
        bearer_token,
        cookie_header,
        false,
    );
    let Ok(resp) = req.send().await else {
        return trimmed.to_string();
    };
    if !resp.status().is_success() || !is_same_server_origin(resp.url().as_str(), server_origin) {
        return trimmed.to_string();
    }
    let Ok(val) = resp.json::<serde_json::Value>().await else {
        return trimmed.to_string();
    };
    let list = val
        .as_array()
        .or_else(|| val.get("spaces").and_then(|v| v.as_array()));
    let Some(spaces) = list else {
        return trimmed.to_string();
    };
    let mut default_id: Option<String> = None;
    let mut first_id: Option<String> = None;
    for sp in spaces {
        let Some(id) = sp
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if first_id.is_none() {
            first_id = Some(id.to_string());
        }
        if sp.get("is_default").and_then(|v| v.as_bool()) == Some(true) {
            default_id = Some(id.to_string());
        }
        let slug_match = sp
            .get("slug")
            .and_then(|v| v.as_str())
            .is_some_and(|s| s.eq_ignore_ascii_case(trimmed));
        if id == trimmed || slug_match {
            return id.to_string();
        }
    }
    default_id
        .or(first_id)
        .unwrap_or_else(|| trimmed.to_string())
}

fn image_mime_and_ext_from_data_url(data_url: &str) -> Option<(&'static str, &'static str, &str)> {
    let rest = data_url.strip_prefix("data:image/")?;
    let (mime_sub, after_semi) = rest.split_once(';')?;
    let b64_payload = after_semi.strip_prefix("base64,")?;
    match mime_sub.to_ascii_lowercase().as_str() {
        "png" => Some(("image/png", "png", b64_payload)),
        "jpeg" | "jpg" => Some(("image/jpeg", "jpg", b64_payload)),
        "webp" => Some(("image/webp", "webp", b64_payload)),
        "gif" => Some(("image/gif", "gif", b64_payload)),
        "svg+xml" => Some(("image/svg+xml", "svg", b64_payload)),
        _ => None,
    }
}

fn has_any_server_auth(bearer_token: Option<&str>, cookie_header: Option<&str>) -> bool {
    let has_bearer = bearer_token.is_some_and(|t| !t.trim().is_empty());
    let has_cookie = cookie_header.is_some_and(|c| !c.trim().is_empty());
    has_bearer || has_cookie
}

async fn create_kb_document(
    server: &ServerProfile,
    bearer_token: Option<&str>,
    cookie_header: Option<&str>,
    space_slug: &str,
    title: &str,
    content_md: &str,
    failure_code: &str,
) -> Result<Option<String>, Box<QuickCaptureSubmitResponse>> {
    if !has_any_server_auth(bearer_token, cookie_header) {
        return Err(Box::new(quick_capture_error(
            "AUTH_REQUIRED",
            "Authentication is required to create a knowledge base document.",
            Some("missing_auth".to_string()),
        )));
    }
    let client = build_same_origin_http_client(
        &server.url,
        server.pinned_cert_spki_sha256.as_deref(),
        QUICK_CAPTURE_TIMEOUT,
    )
    .map_err(|err| {
        Box::new(quick_capture_error(
            failure_code,
            format!("Failed to initialize HTTP client: {err}"),
            Some(err.to_string()),
        ))
    })?;
    let space_id = resolve_space_id_for_origin(
        &client,
        &server.url,
        bearer_token,
        cookie_header,
        space_slug,
    )
    .await;
    let endpoint = format!("{}/api/v1/kb/documents", server.url.trim_end_matches('/'));
    let post_req = attach_server_auth_and_origin(
        client
            .post(&endpoint)
            .header(ACCEPT, "application/json")
            .header(CONTENT_TYPE, "application/json")
            .json(&serde_json::json!({
                "space_id": space_id,
                "title": title,
                "content_md": content_md,
            })),
        &server.url,
        bearer_token,
        cookie_header,
        true,
    );
    let resp = post_req.send().await.map_err(|err| {
        let detail = if is_origin_mismatch_error(&err) {
            "origin_mismatch".to_string()
        } else {
            err.to_string()
        };
        Box::new(quick_capture_error(
            failure_code,
            format!("Document create request failed: {err}"),
            Some(detail),
        ))
    })?;
    if !is_same_server_origin(resp.url().as_str(), &server.url) {
        return Err(Box::new(quick_capture_error(
            failure_code,
            "Server redirected to a different origin during document create.",
            Some("origin_mismatch".to_string()),
        )));
    }
    let status = resp.status();
    if status.is_success() {
        let doc_id = resp.json::<serde_json::Value>().await.ok().and_then(|v| {
            v.get("id")
                .and_then(|id| id.as_str())
                .map(ToString::to_string)
        });
        return Ok(doc_id);
    }
    let code_num = status.as_u16();
    if code_num == 401 || code_num == 403 {
        return Err(Box::new(quick_capture_error(
            "AUTH_REQUIRED",
            format!("Authentication required (HTTP {code_num})."),
            Some(format!("HTTP_{code_num}")),
        )));
    }
    Err(Box::new(quick_capture_error(
        failure_code,
        format!("Server rejected document create with HTTP {code_num}."),
        Some(format!("HTTP_{code_num}")),
    )))
}

struct KbUploadBytesArgs<'a> {
    space_slug: &'a str,
    filename: &'a str,
    mime_type: &'a str,
    bytes: &'a [u8],
    failure_code: &'a str,
}

async fn upload_kb_bytes(
    server: &ServerProfile,
    bearer_token: Option<&str>,
    cookie_header: Option<&str>,
    args: KbUploadBytesArgs<'_>,
) -> Result<Option<String>, Box<QuickCaptureSubmitResponse>> {
    if !has_any_server_auth(bearer_token, cookie_header) {
        return Err(Box::new(quick_capture_error(
            "AUTH_REQUIRED",
            "Authentication is required to upload to the knowledge base.",
            Some("missing_auth".to_string()),
        )));
    }
    let client = build_same_origin_http_client(
        &server.url,
        server.pinned_cert_spki_sha256.as_deref(),
        QUICK_CAPTURE_TIMEOUT,
    )
    .map_err(|err| {
        Box::new(quick_capture_error(
            args.failure_code,
            format!("Failed to initialize HTTP client: {err}"),
            Some(err.to_string()),
        ))
    })?;
    let space_id = resolve_space_id_for_origin(
        &client,
        &server.url,
        bearer_token,
        cookie_header,
        args.space_slug,
    )
    .await;
    let (body, content_type) =
        build_kb_multipart_bytes(&space_id, args.filename, args.mime_type, args.bytes);
    let endpoint = format!("{}/api/v1/kb/upload", server.url.trim_end_matches('/'));
    let post_req = attach_server_auth_and_origin(
        client
            .post(&endpoint)
            .header(ACCEPT, "application/json")
            .header(CONTENT_TYPE, content_type)
            .body(body),
        &server.url,
        bearer_token,
        cookie_header,
        true,
    );
    let resp = post_req.send().await.map_err(|err| {
        let detail = if is_origin_mismatch_error(&err) {
            "origin_mismatch".to_string()
        } else {
            err.to_string()
        };
        Box::new(quick_capture_error(
            args.failure_code,
            format!("Upload request failed: {err}"),
            Some(detail),
        ))
    })?;
    if !is_same_server_origin(resp.url().as_str(), &server.url) {
        return Err(Box::new(quick_capture_error(
            args.failure_code,
            "Server redirected to a different origin during upload.",
            Some("origin_mismatch".to_string()),
        )));
    }
    let status = resp.status();
    if status.is_success() {
        let doc_id = resp.json::<serde_json::Value>().await.ok().and_then(|v| {
            v.get("id")
                .and_then(|id| id.as_str())
                .map(ToString::to_string)
        });
        return Ok(doc_id);
    }
    let code_num = status.as_u16();
    if code_num == 401 || code_num == 403 {
        return Err(Box::new(quick_capture_error(
            "AUTH_REQUIRED",
            format!("Authentication required (HTTP {code_num})."),
            Some(format!("HTTP_{code_num}")),
        )));
    }
    Err(Box::new(quick_capture_error(
        args.failure_code,
        format!("Server rejected upload with HTTP {code_num}."),
        Some(format!("HTTP_{code_num}")),
    )))
}

async fn upload_quick_capture_image(
    server: &ServerProfile,
    bearer_token: Option<&str>,
    cookie_header: Option<&str>,
    space_slug: &str,
    image_data_url: Option<&str>,
) -> Result<Option<String>, Box<QuickCaptureSubmitResponse>> {
    let Some(raw_img) = image_data_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if raw_img.len() > MAX_QUICK_CAPTURE_IMAGE_DATA_URL_BYTES {
        return Err(Box::new(quick_capture_error(
            "IMAGE_UPLOAD_FAILED",
            "Image attachment exceeds maximum allowed size.",
            Some("image_too_large".to_string()),
        )));
    }
    let Some((mime, ext, b64_payload)) = image_mime_and_ext_from_data_url(raw_img) else {
        return Err(Box::new(quick_capture_error(
            "IMAGE_UPLOAD_FAILED",
            "Unsupported or invalid image data URL.",
            Some("invalid_image_data_url".to_string()),
        )));
    };
    let clean_b64: String = b64_payload.chars().filter(|c| !c.is_whitespace()).collect();
    let decoded = BASE64_STANDARD.decode(&clean_b64).map_err(|_| {
        Box::new(quick_capture_error(
            "IMAGE_UPLOAD_FAILED",
            "Invalid base64 image payload.",
            Some("invalid_image_base64".to_string()),
        ))
    })?;
    let ts = Utc::now().format("%Y-%m-%dT%H-%M-%S").to_string();
    let short_id = &Uuid::new_v4().simple().to_string()[..8];
    let attachment_path = format!("captures/{ts}-{short_id}.{ext}");
    upload_kb_bytes(
        server,
        bearer_token,
        cookie_header,
        KbUploadBytesArgs {
            space_slug,
            filename: &attachment_path,
            mime_type: mime,
            bytes: &decoded,
            failure_code: "IMAGE_UPLOAD_FAILED",
        },
    )
    .await?;
    Ok(Some(attachment_path))
}

pub async fn submit_quick_capture(
    server: &ServerProfile,
    bearer_token: Option<&str>,
    req: QuickCaptureSubmitRequest,
) -> QuickCaptureSubmitResponse {
    let mode = req.mode.trim();
    if !matches!(mode, "note" | "agent" | "task") {
        return QuickCaptureSubmitResponse {
            ok: false,
            code: Some("INVALID_INPUT".to_string()),
            route: None,
            note_path: None,
            missing_plugin_slug: None,
            error_code: Some("INVALID_INPUT".to_string()),
            message: Some("Invalid quick capture mode.".to_string()),
            raw_detail: Some("invalid_mode".to_string()),
        };
    }

    let slug = sanitize_space_slug_segment(req.space_slug.as_deref());

    if mode == "note" {
        let uploaded_attachment_path = match upload_quick_capture_image(
            server,
            bearer_token,
            req.cookie_header.as_deref(),
            &slug,
            req.image_data_url.as_deref(),
        )
        .await
        {
            Ok(path) => path,
            Err(err_resp) => return *err_resp,
        };

        let title_trimmed = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let stem = sanitize_quick_note_stem(title_trimmed, &req.text);
        let ts = Utc::now().format("%Y-%m-%dT%H-%M-%S").to_string();
        let note_path = format!("notes/{ts}-{stem}.md");
        let body_with_image = match uploaded_attachment_path {
            Some(ref attachment_path) => {
                if req.text.trim().is_empty() {
                    format!("![capture]({attachment_path})")
                } else {
                    format!("{}\n\n![capture]({attachment_path})", req.text)
                }
            }
            None => req.text.clone(),
        };
        let content = match title_trimmed {
            Some(t) => format!("# {t}\n\n{body_with_image}"),
            None => body_with_image,
        };

        return match create_kb_document(
            server,
            bearer_token,
            req.cookie_header.as_deref(),
            &slug,
            &note_path,
            &content,
            "NOTE_SAVE_FAILED",
        )
        .await
        {
            Ok(_) => QuickCaptureSubmitResponse {
                ok: true,
                code: Some("SAVED".to_string()),
                route: None,
                note_path: Some(note_path),
                missing_plugin_slug: None,
                error_code: None,
                message: None,
                raw_detail: None,
            },
            Err(err_resp) => *err_resp,
        };
    }

    let mut effective_text = req.text.clone();
    let uploaded_attachment_path = match upload_quick_capture_image(
        server,
        bearer_token,
        req.cookie_header.as_deref(),
        &slug,
        req.image_data_url.as_deref(),
    )
    .await
    {
        Ok(path) => path,
        Err(err_resp) => return *err_resp,
    };
    if let Some(ref attachment_path) = uploaded_attachment_path {
        if effective_text.trim().is_empty() {
            effective_text = format!("[attachment: {attachment_path}]");
        } else {
            effective_text = format!("{effective_text}\n[attachment: {attachment_path}]");
        }
    }

    let mut route = "/spaces".to_string();
    let mut missing_plugin_slug = None;
    let kind = if mode == "agent" {
        UiTargetKind::Agent
    } else {
        UiTargetKind::Task
    };
    let fetched = fetch_ui_manifest(server, bearer_token, req.cookie_header.as_deref()).await;
    let target = resolve_ui_manifest_target(fetched.manifest.as_ref(), kind);
    if let Some(target_route) = target.route {
        let qkey = if mode == "agent" {
            "prompt"
        } else {
            "quickTask"
        };
        route = append_route_query(&target_route, qkey, &effective_text);
    } else {
        missing_plugin_slug = Some(target.missing_plugin_slug);
    }

    QuickCaptureSubmitResponse {
        ok: true,
        code: Some("OPENED".to_string()),
        route: Some(route),
        note_path: uploaded_attachment_path,
        missing_plugin_slug,
        error_code: None,
        message: None,
        raw_detail: None,
    }
}

// --- Streaming SHA-256 Verified Local File Cache ---

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCacheStatsQuery {
    pub max_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCacheStatsResponse {
    pub file_count: usize,
    pub total_bytes: u64,
    pub max_bytes: u64,
    pub cache_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCacheClearResponse {
    pub ok: bool,
    pub cleared_files: usize,
    pub freed_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCacheDownloadRequest {
    pub server_id: String,
    pub url: String,
    pub filename: String,
    pub sha256: Option<String>,
    pub max_file_bytes: Option<u64>,
    pub max_total_bytes: Option<u64>,
    pub cookie_header: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCacheDownloadResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safe_filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_cache: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_detail: Option<String>,
}

impl FileCacheDownloadResponse {
    pub fn fail(code: &str, detail: Option<&str>) -> Self {
        Self {
            ok: false,
            local_path: None,
            safe_filename: None,
            from_cache: None,
            size_bytes: None,
            error_code: Some(code.to_string()),
            raw_detail: detail.map(ToString::to_string),
        }
    }
}

struct CachedFileEntry {
    path: PathBuf,
    size: u64,
    mtime: SystemTime,
}

fn list_regular_cache_entries(cache_dir: &Path) -> Vec<CachedFileEntry> {
    let Ok(rd) = fs::read_dir(cache_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.contains(".tmp-") {
            continue;
        }
        out.push(CachedFileEntry {
            path: p,
            size: meta.len(),
            mtime: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
        });
    }
    out
}

pub fn get_file_cache_stats(cache_dir: &Path, max_bytes: Option<u64>) -> FileCacheStatsResponse {
    let entries = list_regular_cache_entries(cache_dir);
    let total_bytes = entries
        .iter()
        .fold(0u64, |acc, e| acc.saturating_add(e.size));
    FileCacheStatsResponse {
        file_count: entries.len(),
        total_bytes,
        max_bytes: max_bytes.unwrap_or(DEFAULT_MAX_FILE_CACHE_BYTES).max(1),
        cache_dir: cache_dir.to_string_lossy().to_string(),
    }
}

pub fn clear_file_cache(cache_dir: &Path) -> FileCacheClearResponse {
    let entries = list_regular_cache_entries(cache_dir);
    let mut cleared_files = 0usize;
    let mut freed_bytes = 0u64;
    for e in entries {
        if fs::remove_file(&e.path).is_ok() {
            cleared_files += 1;
            freed_bytes = freed_bytes.saturating_add(e.size);
        }
    }
    FileCacheClearResponse {
        ok: true,
        cleared_files,
        freed_bytes,
    }
}

fn evict_file_cache_budget(cache_dir: &Path, keep_path: &Path, max_total_bytes: u64) {
    let mut entries = list_regular_cache_entries(cache_dir);
    let mut total = entries
        .iter()
        .fold(0u64, |acc, e| acc.saturating_add(e.size));
    if total <= max_total_bytes {
        return;
    }
    entries.sort_by_key(|e| e.mtime);
    for e in entries {
        if total <= max_total_bytes {
            break;
        }
        if e.path != keep_path && fs::remove_file(&e.path).is_ok() {
            total = total.saturating_sub(e.size);
        }
    }
}

fn sanitize_cache_filename(raw: &str) -> String {
    let basename = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let replaced: String = basename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = replaced.trim_start_matches('.');
    if trimmed.is_empty() {
        "download".to_string()
    } else {
        trimmed.chars().take(180).collect()
    }
}

fn compute_regular_file_sha256_nofollow(path: &Path) -> std::io::Result<(String, u64)> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut size = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        size = size.saturating_add(n as u64);
        hasher.update(&buf[..n]);
    }
    Ok((hex::encode(hasher.finalize()), size))
}

fn create_private_temp_file(path: &Path) -> std::io::Result<fs::File> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

pub async fn download_and_cache_file(
    cache_root: &Path,
    server: &ServerProfile,
    bearer_token: Option<&str>,
    req: FileCacheDownloadRequest,
) -> FileCacheDownloadResponse {
    if req.url.trim().is_empty() || req.filename.trim().is_empty() {
        return FileCacheDownloadResponse::fail("INVALID_INPUT", None);
    }
    if !is_same_server_origin(&req.url, &server.url) {
        return FileCacheDownloadResponse::fail("ORIGIN_MISMATCH", None);
    }
    let expected_sha = match req.sha256.as_deref() {
        Some(raw) => {
            if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
                return FileCacheDownloadResponse::fail("INVALID_INPUT", Some("invalid_sha256"));
            }
            Some(raw.to_ascii_lowercase())
        }
        None => None,
    };

    let max_file_bytes = req
        .max_file_bytes
        .unwrap_or(DEFAULT_MAX_CACHE_FILE_BYTES)
        .max(1);
    let max_total_bytes = req
        .max_total_bytes
        .unwrap_or(DEFAULT_MAX_FILE_CACHE_BYTES)
        .max(max_file_bytes);

    let safe_name = sanitize_cache_filename(&req.filename);
    let hash_prefix = match expected_sha.as_deref() {
        Some(sha) => sha[..16].to_string(),
        None => {
            let url_hash = hex::encode(Sha256::digest(req.url.as_bytes()));
            url_hash[..16].to_string()
        }
    };
    let entry_name = format!("{hash_prefix}-{safe_name}");

    enum CachePrecheck {
        Hit(FileCacheDownloadResponse),
        Miss {
            canon_cache_dir: PathBuf,
            local_path: PathBuf,
        },
        Fail(FileCacheDownloadResponse),
    }

    let cache_root_owned = cache_root.to_path_buf();
    let entry_name_pre = entry_name.clone();
    let safe_name_pre = safe_name.clone();
    let expected_sha_pre = expected_sha.clone();
    let precheck = match tokio::task::spawn_blocking(move || {
        if ensure_private_dir(&cache_root_owned).is_err() {
            return CachePrecheck::Fail(FileCacheDownloadResponse::fail(
                "INVALID_INPUT",
                Some("invalid_cache_dir"),
            ));
        }
        let Ok(canon_cache_dir) = fs::canonicalize(&cache_root_owned) else {
            return CachePrecheck::Fail(FileCacheDownloadResponse::fail(
                "INVALID_INPUT",
                Some("invalid_cache_dir"),
            ));
        };
        let local_path = canon_cache_dir.join(&entry_name_pre);
        if local_path.parent() != Some(canon_cache_dir.as_path()) {
            return CachePrecheck::Fail(FileCacheDownloadResponse::fail(
                "INVALID_INPUT",
                Some("path_traversal"),
            ));
        }
        if let Ok(lmeta) = fs::symlink_metadata(&local_path) {
            if lmeta.file_type().is_symlink() {
                let escapes_root = fs::canonicalize(&local_path)
                    .map(|target| !target.starts_with(&canon_cache_dir))
                    .unwrap_or(true);
                let detail = if escapes_root {
                    "path_traversal"
                } else {
                    "symlink_forbidden"
                };
                return CachePrecheck::Fail(FileCacheDownloadResponse::fail(
                    "INVALID_INPUT",
                    Some(detail),
                ));
            }
            if !lmeta.is_file() {
                return CachePrecheck::Fail(FileCacheDownloadResponse::fail(
                    "INVALID_INPUT",
                    Some("not_regular_file"),
                ));
            }
            match expected_sha_pre.as_deref() {
                Some(exp) => match compute_regular_file_sha256_nofollow(&local_path) {
                    Ok((actual_sha, size)) if actual_sha == exp => {
                        return CachePrecheck::Hit(FileCacheDownloadResponse {
                            ok: true,
                            local_path: Some(local_path.to_string_lossy().to_string()),
                            safe_filename: Some(safe_name_pre),
                            from_cache: Some(true),
                            size_bytes: Some(size),
                            error_code: None,
                            raw_detail: None,
                        });
                    }
                    _ => {
                        let _ = fs::remove_file(&local_path);
                    }
                },
                None => {
                    return CachePrecheck::Hit(FileCacheDownloadResponse {
                        ok: true,
                        local_path: Some(local_path.to_string_lossy().to_string()),
                        safe_filename: Some(safe_name_pre),
                        from_cache: Some(true),
                        size_bytes: Some(lmeta.len()),
                        error_code: None,
                        raw_detail: None,
                    });
                }
            }
        }
        CachePrecheck::Miss {
            canon_cache_dir,
            local_path,
        }
    })
    .await
    {
        Ok(res) => res,
        Err(err) => {
            return FileCacheDownloadResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string()));
        }
    };

    let (canon_cache_dir, local_path) = match precheck {
        CachePrecheck::Hit(resp) | CachePrecheck::Fail(resp) => return resp,
        CachePrecheck::Miss {
            canon_cache_dir,
            local_path,
        } => (canon_cache_dir, local_path),
    };

    let client = match build_same_origin_http_client(
        &server.url,
        server.pinned_cert_spki_sha256.as_deref(),
        FILE_DOWNLOAD_TIMEOUT,
    ) {
        Ok(c) => c,
        Err(err) => {
            return FileCacheDownloadResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string()));
        }
    };

    let get_req = attach_server_auth_and_origin(
        client.get(&req.url),
        &server.url,
        bearer_token,
        req.cookie_header.as_deref(),
        false,
    );

    let mut resp = match get_req.send().await {
        Ok(r) => r,
        Err(err) => {
            if is_origin_mismatch_error(&err) {
                return FileCacheDownloadResponse::fail("ORIGIN_MISMATCH", None);
            }
            return FileCacheDownloadResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string()));
        }
    };

    if !is_same_server_origin(resp.url().as_str(), &server.url) {
        return FileCacheDownloadResponse::fail("ORIGIN_MISMATCH", None);
    }
    if !resp.status().is_success() {
        return FileCacheDownloadResponse::fail(
            "DOWNLOAD_FAILED",
            Some(&format!("HTTP_{}", resp.status().as_u16())),
        );
    }

    if let Some(cl) = resp
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        && cl > max_file_bytes
    {
        return FileCacheDownloadResponse::fail("DOWNLOAD_FAILED", Some("file_too_large"));
    }

    let tmp_path = canon_cache_dir.join(format!(
        "{entry_name}.tmp-{}-{}",
        std::process::id(),
        &Uuid::new_v4().simple().to_string()[..12]
    ));
    let tmp_path_create = tmp_path.clone();
    let std_tmp_file =
        match tokio::task::spawn_blocking(move || create_private_temp_file(&tmp_path_create)).await
        {
            Ok(Ok(f)) => f,
            Ok(Err(err)) => {
                return FileCacheDownloadResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string()));
            }
            Err(err) => {
                return FileCacheDownloadResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string()));
            }
        };
    let mut tmp_file = tokio::fs::File::from_std(std_tmp_file);

    let mut hasher = expected_sha.as_ref().map(|_| Sha256::new());
    let mut written: u64 = 0;

    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                written = written.saturating_add(chunk.len() as u64);
                if written > max_file_bytes {
                    drop(tmp_file);
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return FileCacheDownloadResponse::fail(
                        "DOWNLOAD_FAILED",
                        Some("file_too_large"),
                    );
                }
                if let Some(ref mut h) = hasher {
                    h.update(&chunk);
                }
                if let Err(err) = tmp_file.write_all(&chunk).await {
                    drop(tmp_file);
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return FileCacheDownloadResponse::fail(
                        "DOWNLOAD_FAILED",
                        Some(&err.to_string()),
                    );
                }
            }
            Ok(None) => break,
            Err(err) => {
                drop(tmp_file);
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return FileCacheDownloadResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string()));
            }
        }
    }

    let _ = tmp_file.sync_all().await;
    drop(tmp_file);

    if let (Some(exp), Some(h)) = (expected_sha.as_deref(), hasher) {
        let actual = hex::encode(h.finalize());
        if actual != exp {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return FileCacheDownloadResponse::fail("DOWNLOAD_FAILED", Some("sha256_mismatch"));
        }
    }

    if let Err(err) = tokio::fs::rename(&tmp_path, &local_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return FileCacheDownloadResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string()));
    }

    let cache_dir_evict = canon_cache_dir.clone();
    let keep_path_evict = local_path.clone();
    let _ = tokio::task::spawn_blocking(move || {
        evict_file_cache_budget(&cache_dir_evict, &keep_path_evict, max_total_bytes);
    })
    .await;

    FileCacheDownloadResponse {
        ok: true,
        local_path: Some(local_path.to_string_lossy().to_string()),
        safe_filename: Some(safe_name),
        from_cache: Some(false),
        size_bytes: Some(written),
        error_code: None,
        raw_detail: None,
    }
}

// ============================================================================
// Wave 4 (#350): Desktop Snapshot, Disk LRU Asset Cache & Streaming Drop-Ingest
// ============================================================================

pub const DEFAULT_DESKTOP_ASSET_CACHE_MAX_BYTES: u64 = 128 * 1024 * 1024; // 128 MiB
pub const MAX_DESKTOP_ASSET_ITEM_BYTES: u64 = 32 * 1024 * 1024; // 32 MiB
pub const DEFAULT_DROP_INGEST_PART_BYTES: usize = 5 * 1024 * 1024; // 5 MiB (matches Go KBVFS DefaultPartSizeBytes)
pub const MIN_DROP_INGEST_PART_BYTES: usize = 64 * 1024; // 64 KiB
pub const MAX_DROP_INGEST_PART_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const MAX_DROP_INGEST_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB
pub const MAX_DROP_INGEST_FILES_PER_REQ: usize = 64;
const ASSET_FETCH_TIMEOUT: Duration = Duration::from_secs(20);
const DROP_UPLOAD_TIMEOUT: Duration = Duration::from_secs(120);

/// Process-scoped atomic telemetry for desktop drop-ingest queue & completions.
pub struct DesktopDropIngestMetrics {
    pub active_jobs: AtomicUsize,
    pub queued_files: AtomicUsize,
    pub completed_files: AtomicU64,
    pub failed_files: AtomicU64,
}

impl DesktopDropIngestMetrics {
    fn global() -> &'static Self {
        static METRICS: OnceLock<DesktopDropIngestMetrics> = OnceLock::new();
        METRICS.get_or_init(|| DesktopDropIngestMetrics {
            active_jobs: AtomicUsize::new(0),
            queued_files: AtomicUsize::new(0),
            completed_files: AtomicU64::new(0),
            failed_files: AtomicU64::new(0),
        })
    }

    pub fn snapshot(&self) -> DesktopSnapshotDropIngest {
        DesktopSnapshotDropIngest {
            active_jobs: self.active_jobs.load(Ordering::Relaxed),
            queued_files: self.queued_files.load(Ordering::Relaxed),
            completed_files: self.completed_files.load(Ordering::Relaxed),
            failed_files: self.failed_files.load(Ordering::Relaxed),
        }
    }
}

pub fn desktop_drop_ingest_metrics_snapshot() -> DesktopSnapshotDropIngest {
    DesktopDropIngestMetrics::global().snapshot()
}

struct DropJobGuard {
    remaining_files: usize,
}

impl DropJobGuard {
    fn enter(file_count: usize) -> Self {
        let m = DesktopDropIngestMetrics::global();
        m.active_jobs.fetch_add(1, Ordering::Relaxed);
        m.queued_files.fetch_add(file_count, Ordering::Relaxed);
        Self {
            remaining_files: file_count,
        }
    }

    fn finish_one(&mut self, succeeded: bool) {
        if self.remaining_files > 0 {
            self.remaining_files -= 1;
            let m = DesktopDropIngestMetrics::global();
            m.queued_files.fetch_sub(1, Ordering::Relaxed);
            if succeeded {
                m.completed_files.fetch_add(1, Ordering::Relaxed);
            } else {
                m.failed_files.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}

impl Drop for DropJobGuard {
    fn drop(&mut self) {
        let m = DesktopDropIngestMetrics::global();
        if self.remaining_files > 0 {
            m.queued_files
                .fetch_sub(self.remaining_files, Ordering::Relaxed);
        }
        m.active_jobs.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnapshotCompute {
    pub enabled: bool,
    pub bound: bool,
    pub state: String,
    pub ws_state: String,
    pub active_slots: usize,
    pub max_slots: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnapshotLocalModels {
    pub engines: usize,
    pub healthy_engines: usize,
    pub models_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub discovered_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnapshotWatchFolders {
    pub total: usize,
    pub enabled: usize,
    pub synced_count: u64,
    pub conflict_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnapshotAudioCapture {
    pub spooled_count: usize,
    pub spooled_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnapshotAssetCache {
    pub entry_count: usize,
    pub total_bytes: u64,
    pub max_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnapshotDropIngest {
    pub active_jobs: usize,
    pub queued_files: usize,
    pub completed_files: u64,
    pub failed_files: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnapshotResponse {
    pub ok: bool,
    pub generated_at: String,
    pub app_version: String,
    pub sidecar_version: String,
    pub latency_ms: u64,
    pub compute: DesktopSnapshotCompute,
    pub local_models: DesktopSnapshotLocalModels,
    pub watch_folders: DesktopSnapshotWatchFolders,
    pub audio_capture: DesktopSnapshotAudioCapture,
    pub asset_cache: DesktopSnapshotAssetCache,
    pub drop_ingest: DesktopSnapshotDropIngest,
}

/// Counts spooled audio files under `<data_dir>/recordings/spool` without depending on `edge-audio`.
pub fn count_audio_spool_entries(data_dir: Option<&Path>) -> DesktopSnapshotAudioCapture {
    let Some(root) = data_dir else {
        return DesktopSnapshotAudioCapture {
            spooled_count: 0,
            spooled_bytes: 0,
        };
    };
    let spool_dir = root.join("recordings").join("spool");
    let mut spooled_count = 0usize;
    let mut spooled_bytes = 0u64;
    let Ok(rd) = fs::read_dir(&spool_dir) else {
        return DesktopSnapshotAudioCapture {
            spooled_count: 0,
            spooled_bytes: 0,
        };
    };
    for entry in rd.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_file() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name.ends_with(".wav")
                || name.ends_with(".flac")
                || name.ends_with(".m4a")
                || name.ends_with(".ogg")
            {
                spooled_count += 1;
                spooled_bytes = spooled_bytes.saturating_add(meta.len());
            }
        } else if meta.is_dir()
            && let Ok(sub) = fs::read_dir(&path)
        {
            for child in sub.flatten() {
                let cp = child.path();
                if let Ok(cm) = fs::symlink_metadata(&cp)
                    && !cm.file_type().is_symlink()
                    && cm.is_file()
                {
                    let cname = child.file_name().to_string_lossy().to_lowercase();
                    if cname.ends_with(".wav")
                        || cname.ends_with(".flac")
                        || cname.ends_with(".m4a")
                        || cname.ends_with(".ogg")
                    {
                        spooled_count += 1;
                        spooled_bytes = spooled_bytes.saturating_add(cm.len());
                    }
                }
            }
        }
    }
    DesktopSnapshotAudioCapture {
        spooled_count,
        spooled_bytes,
    }
}

// --- Desktop Asset LRU Cache (/v1/desktop/asset-cache) ---

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopAssetCacheMeta {
    cache_key: String,
    server_id: String,
    asset_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    etag: Option<String>,
    content_type: String,
    size_bytes: u64,
    cached_at: String,
    last_accessed_ms: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAssetCacheQuery {
    pub server_id: Option<String>,
    pub asset_path: Option<String>,
    pub revalidate: Option<bool>,
    pub include_data: Option<bool>,
    pub max_bytes: Option<u64>,
    pub cookie_header: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAssetCachePutRequest {
    pub server_id: String,
    pub asset_path: String,
    pub content_type: Option<String>,
    pub etag: Option<String>,
    pub data_base64: String,
    pub max_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAssetCacheEntryResponse {
    pub ok: bool,
    pub hit: bool,
    pub from_cache: bool,
    pub revalidated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evicted_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_detail: Option<String>,
}

impl DesktopAssetCacheEntryResponse {
    pub fn fail(code: &str, detail: Option<&str>) -> Self {
        Self {
            ok: false,
            hit: false,
            from_cache: false,
            revalidated: false,
            stale: None,
            cache_key: None,
            asset_path: None,
            etag: None,
            content_type: None,
            size_bytes: None,
            local_path: None,
            data_base64: None,
            evicted_count: None,
            error_code: Some(code.to_string()),
            raw_detail: detail.map(ToString::to_string),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAssetCacheDeleteResponse {
    pub ok: bool,
    pub cleared_entries: usize,
    pub freed_bytes: u64,
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Validates that an asset path belongs exclusively to cacheable SPA/shell/plugin-icon surfaces:
/// - `/assets/*`
/// - `/api/v1/shell/assets/{id}`
/// - `*/icon.svg` (plugin icon)
pub fn validate_cacheable_asset_path(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return Err("invalid_asset_path_length");
    }
    if trimmed
        .bytes()
        .any(|b| b < 0x20 || b == 0x7f || b == b'\\' || b == b'?' || b == b'#')
    {
        return Err("invalid_asset_path_chars");
    }
    if !trimmed.starts_with('/') || trimmed.starts_with("//") {
        return Err("asset_path_must_be_relative");
    }
    for seg in trimmed.split('/') {
        if seg == ".." || seg == "." {
            return Err("asset_path_traversal");
        }
    }
    let allowed = (trimmed.starts_with("/assets/") && trimmed.len() > "/assets/".len())
        || (trimmed.starts_with("/api/v1/shell/assets/")
            && trimmed.len() > "/api/v1/shell/assets/".len())
        || (trimmed.ends_with("/icon.svg") && trimmed.len() > "/icon.svg".len());
    if !allowed {
        return Err("asset_path_not_allowlisted");
    }
    Ok(trimmed.to_string())
}

fn desktop_asset_cache_dir(cache_root: &Path) -> PathBuf {
    cache_root.join("desktop-assets")
}

fn desktop_asset_cache_key(server_id: &str, asset_path: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(server_id.as_bytes());
    hasher.update(b"\n");
    hasher.update(asset_path.as_bytes());
    hex::encode(hasher.finalize())
}

fn list_desktop_asset_metas(asset_dir: &Path) -> Vec<(PathBuf, PathBuf, DesktopAssetCacheMeta)> {
    let Ok(rd) = fs::read_dir(asset_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".meta.json") || name.contains(".tmp-") {
            continue;
        }
        let Ok(raw) = read_regular_file_nofollow(&p) else {
            continue;
        };
        let Ok(meta) = serde_json::from_str::<DesktopAssetCacheMeta>(&raw) else {
            continue;
        };
        let bin_path = asset_dir.join(format!("{}.bin", meta.cache_key));
        if let Ok(bm) = fs::symlink_metadata(&bin_path)
            && !bm.file_type().is_symlink()
            && bm.is_file()
        {
            out.push((bin_path, p, meta));
        }
    }
    out
}

pub fn get_desktop_asset_cache_stats(
    cache_root: &Path,
    max_bytes: Option<u64>,
) -> DesktopSnapshotAssetCache {
    let dir = desktop_asset_cache_dir(cache_root);
    let entries = list_desktop_asset_metas(&dir);
    let total_bytes = entries
        .iter()
        .fold(0u64, |acc, (_, _, m)| acc.saturating_add(m.size_bytes));
    DesktopSnapshotAssetCache {
        entry_count: entries.len(),
        total_bytes,
        max_bytes: max_bytes
            .unwrap_or(DEFAULT_DESKTOP_ASSET_CACHE_MAX_BYTES)
            .max(1),
    }
}

fn evict_desktop_asset_cache_lru(asset_dir: &Path, keep_key: &str, max_total_bytes: u64) -> usize {
    let mut entries = list_desktop_asset_metas(asset_dir);
    let mut total = entries
        .iter()
        .fold(0u64, |acc, (_, _, m)| acc.saturating_add(m.size_bytes));
    if total <= max_total_bytes {
        return 0;
    }
    entries.sort_by_key(|(_, _, m)| m.last_accessed_ms);
    let mut evicted = 0usize;
    for (bin_path, meta_path, meta) in entries {
        if total <= max_total_bytes {
            break;
        }
        if meta.cache_key == keep_key {
            continue;
        }
        let _ = fs::remove_file(&bin_path);
        let _ = fs::remove_file(&meta_path);
        total = total.saturating_sub(meta.size_bytes);
        evicted += 1;
    }
    evicted
}

fn write_desktop_asset_entry_sync(
    cache_root: &Path,
    server_id: &str,
    asset_path: &str,
    content_type: &str,
    etag: Option<String>,
    bytes: &[u8],
    max_total_bytes: u64,
) -> Result<(DesktopAssetCacheMeta, PathBuf, usize), String> {
    if bytes.len() as u64 > MAX_DESKTOP_ASSET_ITEM_BYTES {
        return Err("asset_too_large".to_string());
    }
    let dir = desktop_asset_cache_dir(cache_root);
    ensure_private_dir(&dir).map_err(|e| e.to_string())?;
    let key = desktop_asset_cache_key(server_id, asset_path);
    let bin_path = dir.join(format!("{key}.bin"));
    let meta_path = dir.join(format!("{key}.meta.json"));
    atomic_write_private_file(&bin_path, bytes).map_err(|e| e.to_string())?;
    let meta = DesktopAssetCacheMeta {
        cache_key: key.clone(),
        server_id: server_id.to_string(),
        asset_path: asset_path.to_string(),
        etag,
        content_type: content_type.to_string(),
        size_bytes: bytes.len() as u64,
        cached_at: Utc::now().to_rfc3339(),
        last_accessed_ms: now_unix_ms(),
    };
    let meta_json = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    atomic_write_private_file(&meta_path, &meta_json).map_err(|e| e.to_string())?;
    let evicted = evict_desktop_asset_cache_lru(&dir, &key, max_total_bytes);
    Ok((meta, bin_path, evicted))
}

fn read_desktop_asset_entry_sync(
    cache_root: &Path,
    server_id: &str,
    asset_path: &str,
    include_data: bool,
) -> Option<(DesktopAssetCacheMeta, PathBuf, Option<String>)> {
    let dir = desktop_asset_cache_dir(cache_root);
    let key = desktop_asset_cache_key(server_id, asset_path);
    let bin_path = dir.join(format!("{key}.bin"));
    let meta_path = dir.join(format!("{key}.meta.json"));
    let raw_meta = read_regular_file_nofollow(&meta_path).ok()?;
    let mut meta: DesktopAssetCacheMeta = serde_json::from_str(&raw_meta).ok()?;
    let bm = fs::symlink_metadata(&bin_path).ok()?;
    if bm.file_type().is_symlink() || !bm.is_file() {
        return None;
    }
    meta.last_accessed_ms = now_unix_ms();
    if let Ok(updated) = serde_json::to_vec(&meta) {
        let _ = atomic_write_private_file(&meta_path, &updated);
    }
    let data_base64 = if include_data {
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let mut f = opts.open(&bin_path).ok()?;
        let mut buf = Vec::with_capacity(bm.len().min(MAX_DESKTOP_ASSET_ITEM_BYTES) as usize);
        f.read_to_end(&mut buf).ok()?;
        Some(BASE64_STANDARD.encode(&buf))
    } else {
        None
    };
    Some((meta, bin_path, data_base64))
}

pub fn put_desktop_asset_cache_entry(
    cache_root: &Path,
    req: DesktopAssetCachePutRequest,
) -> DesktopAssetCacheEntryResponse {
    if req.server_id.trim().is_empty() {
        return DesktopAssetCacheEntryResponse::fail("INVALID_INPUT", Some("missing_server_id"));
    }
    let asset_path = match validate_cacheable_asset_path(&req.asset_path) {
        Ok(p) => p,
        Err(reason) => return DesktopAssetCacheEntryResponse::fail("INVALID_INPUT", Some(reason)),
    };
    let decoded = match BASE64_STANDARD.decode(req.data_base64.trim()) {
        Ok(b) => b,
        Err(_) => return DesktopAssetCacheEntryResponse::fail("INVALID_INPUT", Some("bad_base64")),
    };
    let content_type = req
        .content_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("application/octet-stream")
        .to_string();
    let max_total = req
        .max_bytes
        .unwrap_or(DEFAULT_DESKTOP_ASSET_CACHE_MAX_BYTES)
        .max(1);
    match write_desktop_asset_entry_sync(
        cache_root,
        req.server_id.trim(),
        &asset_path,
        &content_type,
        req.etag
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        &decoded,
        max_total,
    ) {
        Ok((meta, bin_path, evicted)) => DesktopAssetCacheEntryResponse {
            ok: true,
            hit: false,
            from_cache: false,
            revalidated: false,
            stale: None,
            cache_key: Some(meta.cache_key),
            asset_path: Some(meta.asset_path),
            etag: meta.etag,
            content_type: Some(meta.content_type),
            size_bytes: Some(meta.size_bytes),
            local_path: Some(bin_path.to_string_lossy().to_string()),
            data_base64: None,
            evicted_count: Some(evicted),
            error_code: None,
            raw_detail: None,
        },
        Err(detail) => DesktopAssetCacheEntryResponse::fail("DOWNLOAD_FAILED", Some(&detail)),
    }
}

pub async fn get_or_revalidate_desktop_asset(
    cache_root: &Path,
    server: Option<&ServerProfile>,
    bearer_token: Option<&str>,
    query: DesktopAssetCacheQuery,
) -> DesktopAssetCacheEntryResponse {
    let server_id = query.server_id.as_deref().unwrap_or("").trim();
    if server_id.is_empty() {
        return DesktopAssetCacheEntryResponse::fail("INVALID_INPUT", Some("missing_server_id"));
    }
    let asset_path = match validate_cacheable_asset_path(query.asset_path.as_deref().unwrap_or(""))
    {
        Ok(p) => p,
        Err(reason) => return DesktopAssetCacheEntryResponse::fail("INVALID_INPUT", Some(reason)),
    };
    let include_data = query.include_data.unwrap_or(false);
    let revalidate = query.revalidate.unwrap_or(false);
    let max_total = query
        .max_bytes
        .unwrap_or(DEFAULT_DESKTOP_ASSET_CACHE_MAX_BYTES)
        .max(1);

    let root_c = cache_root.to_path_buf();
    let sid_c = server_id.to_string();
    let path_c = asset_path.clone();
    let cached = tokio::task::spawn_blocking(move || {
        read_desktop_asset_entry_sync(&root_c, &sid_c, &path_c, include_data)
    })
    .await
    .ok()
    .flatten();

    if let Some((meta, bin_path, data_b64)) = cached.as_ref()
        && (!revalidate || server.is_none())
    {
        return DesktopAssetCacheEntryResponse {
            ok: true,
            hit: true,
            from_cache: true,
            revalidated: false,
            stale: None,
            cache_key: Some(meta.cache_key.clone()),
            asset_path: Some(meta.asset_path.clone()),
            etag: meta.etag.clone(),
            content_type: Some(meta.content_type.clone()),
            size_bytes: Some(meta.size_bytes),
            local_path: Some(bin_path.to_string_lossy().to_string()),
            data_base64: data_b64.clone(),
            evicted_count: None,
            error_code: None,
            raw_detail: None,
        };
    }

    let Some(srv) = server else {
        return DesktopAssetCacheEntryResponse::fail("SERVER_NOT_FOUND", Some("cache_miss"));
    };
    let client = match build_same_origin_http_client(
        &srv.url,
        srv.pinned_cert_spki_sha256.as_deref(),
        ASSET_FETCH_TIMEOUT,
    ) {
        Ok(c) => c,
        Err(err) => {
            if let Some((meta, bin_path, data_b64)) = cached {
                return DesktopAssetCacheEntryResponse {
                    ok: true,
                    hit: true,
                    from_cache: true,
                    revalidated: false,
                    stale: Some(true),
                    cache_key: Some(meta.cache_key),
                    asset_path: Some(meta.asset_path),
                    etag: meta.etag,
                    content_type: Some(meta.content_type),
                    size_bytes: Some(meta.size_bytes),
                    local_path: Some(bin_path.to_string_lossy().to_string()),
                    data_base64: data_b64,
                    evicted_count: None,
                    error_code: None,
                    raw_detail: None,
                };
            }
            return DesktopAssetCacheEntryResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string()));
        }
    };
    let url = format!("{}{asset_path}", srv.url.trim_end_matches('/'));
    let mut rb = attach_server_auth_and_origin(
        client.get(&url),
        &srv.url,
        bearer_token,
        query.cookie_header.as_deref(),
        true,
    );
    if let Some((ref meta, _, _)) = cached
        && let Some(ref etag) = meta.etag
    {
        rb = rb.header(IF_NONE_MATCH, etag);
    }

    let resp = match rb.send().await {
        Ok(r) => r,
        Err(err) => {
            if is_origin_mismatch_error(&err) {
                return DesktopAssetCacheEntryResponse::fail(
                    "ORIGIN_MISMATCH",
                    Some("redirect_blocked"),
                );
            }
            if let Some((meta, bin_path, data_b64)) = cached {
                return DesktopAssetCacheEntryResponse {
                    ok: true,
                    hit: true,
                    from_cache: true,
                    revalidated: false,
                    stale: Some(true),
                    cache_key: Some(meta.cache_key),
                    asset_path: Some(meta.asset_path),
                    etag: meta.etag,
                    content_type: Some(meta.content_type),
                    size_bytes: Some(meta.size_bytes),
                    local_path: Some(bin_path.to_string_lossy().to_string()),
                    data_base64: data_b64,
                    evicted_count: None,
                    error_code: None,
                    raw_detail: None,
                };
            }
            return DesktopAssetCacheEntryResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string()));
        }
    };

    if resp.status() == reqwest::StatusCode::NOT_MODIFIED
        && let Some((meta, bin_path, data_b64)) = cached
    {
        return DesktopAssetCacheEntryResponse {
            ok: true,
            hit: true,
            from_cache: true,
            revalidated: true,
            stale: None,
            cache_key: Some(meta.cache_key),
            asset_path: Some(meta.asset_path),
            etag: meta.etag,
            content_type: Some(meta.content_type),
            size_bytes: Some(meta.size_bytes),
            local_path: Some(bin_path.to_string_lossy().to_string()),
            data_base64: data_b64,
            evicted_count: None,
            error_code: None,
            raw_detail: None,
        };
    }

    if !resp.status().is_success() {
        return DesktopAssetCacheEntryResponse::fail(
            &format!("HTTP_{}", resp.status().as_u16()),
            Some(&format!("HTTP {}", resp.status().as_u16())),
        );
    }

    if let Some(cl) = resp
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        && cl > MAX_DESKTOP_ASSET_ITEM_BYTES
    {
        return DesktopAssetCacheEntryResponse::fail("DOWNLOAD_FAILED", Some("asset_too_large"));
    }

    let etag = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("application/octet-stream")
        .to_string();

    let mut body_bytes = Vec::new();
    let mut stream = resp;
    loop {
        match stream.chunk().await {
            Ok(Some(chunk)) => {
                if body_bytes.len().saturating_add(chunk.len()) as u64
                    > MAX_DESKTOP_ASSET_ITEM_BYTES
                {
                    return DesktopAssetCacheEntryResponse::fail(
                        "DOWNLOAD_FAILED",
                        Some("asset_too_large"),
                    );
                }
                body_bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(err) => {
                return DesktopAssetCacheEntryResponse::fail(
                    "DOWNLOAD_FAILED",
                    Some(&err.to_string()),
                );
            }
        }
    }

    let data_b64 = if include_data {
        Some(BASE64_STANDARD.encode(&body_bytes))
    } else {
        None
    };
    let root_w = cache_root.to_path_buf();
    let sid_w = server_id.to_string();
    let path_w = asset_path.clone();
    let ct_w = content_type.clone();
    let etag_w = etag.clone();
    let written = tokio::task::spawn_blocking(move || {
        write_desktop_asset_entry_sync(
            &root_w,
            &sid_w,
            &path_w,
            &ct_w,
            etag_w,
            &body_bytes,
            max_total,
        )
    })
    .await;

    match written {
        Ok(Ok((meta, bin_path, evicted))) => DesktopAssetCacheEntryResponse {
            ok: true,
            hit: false,
            from_cache: false,
            revalidated: revalidate,
            stale: None,
            cache_key: Some(meta.cache_key),
            asset_path: Some(meta.asset_path),
            etag: meta.etag,
            content_type: Some(meta.content_type),
            size_bytes: Some(meta.size_bytes),
            local_path: Some(bin_path.to_string_lossy().to_string()),
            data_base64: data_b64,
            evicted_count: Some(evicted),
            error_code: None,
            raw_detail: None,
        },
        Ok(Err(detail)) => DesktopAssetCacheEntryResponse::fail("DOWNLOAD_FAILED", Some(&detail)),
        Err(err) => DesktopAssetCacheEntryResponse::fail("DOWNLOAD_FAILED", Some(&err.to_string())),
    }
}

pub fn delete_desktop_asset_cache(
    cache_root: &Path,
    server_id: Option<&str>,
    asset_path: Option<&str>,
) -> DesktopAssetCacheDeleteResponse {
    let dir = desktop_asset_cache_dir(cache_root);
    if let (Some(sid), Some(ap)) = (
        server_id.map(str::trim).filter(|s| !s.is_empty()),
        asset_path.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        let Ok(clean_path) = validate_cacheable_asset_path(ap) else {
            return DesktopAssetCacheDeleteResponse {
                ok: false,
                cleared_entries: 0,
                freed_bytes: 0,
            };
        };
        let key = desktop_asset_cache_key(sid, &clean_path);
        let bin_path = dir.join(format!("{key}.bin"));
        let meta_path = dir.join(format!("{key}.meta.json"));
        let size = fs::symlink_metadata(&bin_path)
            .map(|m| m.len())
            .unwrap_or(0);
        let removed_bin = fs::remove_file(&bin_path).is_ok();
        let _ = fs::remove_file(&meta_path);
        return DesktopAssetCacheDeleteResponse {
            ok: true,
            cleared_entries: usize::from(removed_bin),
            freed_bytes: if removed_bin { size } else { 0 },
        };
    }

    let entries = list_desktop_asset_metas(&dir);
    let mut cleared = 0usize;
    let mut freed = 0u64;
    for (bin_path, meta_path, meta) in entries {
        if fs::remove_file(&bin_path).is_ok() {
            cleared += 1;
            freed = freed.saturating_add(meta.size_bytes);
        }
        let _ = fs::remove_file(&meta_path);
    }
    DesktopAssetCacheDeleteResponse {
        ok: true,
        cleared_entries: cleared,
        freed_bytes: freed,
    }
}

// --- Streaming Chunked Drop-Ingest (/v1/desktop/drop-ingest) ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDropFileInput {
    pub local_path: String,
    pub relative_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDropIngestRequest {
    pub server_id: String,
    pub space_slug: String,
    pub remote_prefix: Option<String>,
    pub files: Vec<DesktopDropFileInput>,
    pub cookie_header: Option<String>,
    pub job_id: Option<String>,
    pub part_size_bytes: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDropFileResult {
    pub local_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_path: Option<String>,
    pub size_bytes: u64,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parts_uploaded: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blake3: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDropIngestResponse {
    pub ok: bool,
    pub job_id: String,
    pub space_slug: String,
    pub uploaded_count: usize,
    pub failed_count: usize,
    pub skipped_count: usize,
    pub total_bytes: u64,
    pub results: Vec<DesktopDropFileResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDropProgressEvent {
    pub job_id: String,
    pub server_id: String,
    pub space_slug: String,
    pub file_index: usize,
    pub total_files: usize,
    pub filename: String,
    pub bytes_sent: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub status: String,
}

fn is_valid_space_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && slug
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn sanitize_drop_remote_segment(raw: &str) -> Option<String> {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|&c| (c as u32) >= 0x20 && c != '\x7f' && c != '/' && c != '\\')
        .collect();
    if clean.is_empty() || clean == "." || clean == ".." {
        return None;
    }
    Some(clean.chars().take(180).collect())
}

fn build_drop_remote_path(prefix: Option<&str>, file_name: &str) -> Result<String, &'static str> {
    let safe_name = sanitize_drop_remote_segment(file_name).ok_or("invalid_filename")?;
    let mut parts = Vec::new();
    if let Some(raw_prefix) = prefix {
        for seg in raw_prefix.split(['/', '\\']) {
            let t = seg.trim();
            if t.is_empty() {
                continue;
            }
            if t == "." || t == ".." {
                return Err("invalid_remote_prefix");
            }
            let safe = sanitize_drop_remote_segment(t).ok_or("invalid_remote_prefix")?;
            parts.push(safe);
        }
    }
    parts.push(safe_name);
    Ok(parts.join("/"))
}

fn guess_drop_mime_type(name: &str) -> &'static str {
    let lower = name.to_lowercase();
    if lower.ends_with(".md") {
        "text/markdown"
    } else if lower.ends_with(".txt") {
        "text/plain"
    } else if lower.ends_with(".pdf") {
        "application/pdf"
    } else if lower.ends_with(".json") {
        "application/json"
    } else if lower.ends_with(".csv") {
        "text/csv"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".mp4") {
        "video/mp4"
    } else if lower.ends_with(".mp3") {
        "audio/mpeg"
    } else if lower.ends_with(".wav") {
        "audio/wav"
    } else {
        "application/octet-stream"
    }
}

fn check_drop_path_blacklist(
    segments: &[String],
    file_name: &str,
) -> Result<(), (&'static str, String)> {
    if should_hard_ignore_rel_path(Path::new(file_name)) {
        return Err((
            "SENSITIVE_FILE_BLOCKED",
            format!("blocked sensitive file: {file_name}"),
        ));
    }
    let dir_segments = &segments[..segments.len().saturating_sub(1)];
    if dir_segments
        .last()
        .is_some_and(|parent| parent.eq_ignore_ascii_case("gh"))
        && file_name.eq_ignore_ascii_case("hosts.yml")
    {
        return Err((
            "SENSITIVE_FILE_BLOCKED",
            format!("blocked sensitive file: gh/{file_name}"),
        ));
    }
    for dir_seg in dir_segments {
        let low = dir_seg.to_ascii_lowercase();
        if matches!(
            low.as_str(),
            ".ssh" | ".aws" | ".gnupg" | ".git" | ".kube" | ".docker"
        ) {
            return Err((
                "SENSITIVE_FILE_BLOCKED",
                format!("blocked sensitive directory: {dir_seg}"),
            ));
        }
    }
    Ok(())
}

/// Strictly validates a dropped local file path:
/// - Must be an absolute path with zero control characters and zero `..` components.
/// - Must be a regular non-symlink file (checked via `symlink_metadata`).
/// - Must NOT match the hardcoded sensitive-file/directory blacklist (`.env`, `.ssh`, `*.pem`, etc.)
///   on either lexical OR canonicalized components (closing symlinked parent-directory bypasses).
/// - Must be `<= MAX_DROP_INGEST_FILE_BYTES`.
pub fn validate_drop_ingest_path(
    local_path: &str,
) -> Result<(PathBuf, u64, String), (&'static str, String)> {
    let trimmed = local_path.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return Err(("INVALID_INPUT", "empty_or_overlong_path".to_string()));
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(("INVALID_INPUT", "control_chars_in_path".to_string()));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(("INVALID_INPUT", "path_must_be_absolute".to_string()));
    }
    let mut normal_segments: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::ParentDir => {
                return Err(("INVALID_INPUT", "path_traversal_forbidden".to_string()));
            }
            Component::Normal(s) => {
                normal_segments.push(s.to_string_lossy().to_string());
            }
            Component::RootDir | Component::Prefix(_) | Component::CurDir => {}
        }
    }
    let Some(file_name) = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(ToString::to_string)
    else {
        return Err(("INVALID_INPUT", "missing_filename".to_string()));
    };
    check_drop_path_blacklist(&normal_segments, &file_name)?;
    let meta = fs::symlink_metadata(&path)
        .map_err(|e| ("INVALID_INPUT", format!("cannot stat file: {e}")))?;
    if meta.file_type().is_symlink() {
        return Err(("SYMLINK_FORBIDDEN", "symlink drop is forbidden".to_string()));
    }
    if !meta.is_file() {
        return Err((
            "INVALID_INPUT",
            "only regular files can be ingested".to_string(),
        ));
    }
    let canonical = fs::canonicalize(&path)
        .map_err(|e| ("INVALID_INPUT", format!("cannot canonicalize file: {e}")))?;
    let mut canon_segments: Vec<String> = Vec::new();
    for comp in canonical.components() {
        if let Component::Normal(s) = comp {
            canon_segments.push(s.to_string_lossy().to_string());
        }
    }
    let Some(canon_file_name) = canonical
        .file_name()
        .and_then(|s| s.to_str())
        .map(ToString::to_string)
    else {
        return Err(("INVALID_INPUT", "missing_canonical_filename".to_string()));
    };
    check_drop_path_blacklist(&canon_segments, &canon_file_name)?;
    let canon_meta = fs::symlink_metadata(&canonical)
        .map_err(|e| ("INVALID_INPUT", format!("cannot stat canonical file: {e}")))?;
    if canon_meta.file_type().is_symlink() {
        return Err(("SYMLINK_FORBIDDEN", "symlink drop is forbidden".to_string()));
    }
    if !canon_meta.is_file() {
        return Err((
            "INVALID_INPUT",
            "only regular files can be ingested".to_string(),
        ));
    }
    let size = canon_meta.len();
    if size > MAX_DROP_INGEST_FILE_BYTES {
        return Err((
            "FILE_TOO_LARGE",
            format!("file exceeds {MAX_DROP_INGEST_FILE_BYTES} bytes"),
        ));
    }
    Ok((canonical, size, canon_file_name))
}

fn stream_blake3_file_nofollow(path: &Path) -> std::io::Result<(String, u64)> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut f = opts.open(path)?;
    let meta = f.metadata()?;
    if !meta.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        hasher.update(&buf[..n]);
    }
    Ok((hasher.finalize().to_hex().to_string(), total))
}

/// Streams locally dropped files in bounded 64 KiB chunks directly to native `fdbase`
/// `POST /api/v1/kb/upload` (`multipart/form-data`) without loading full files into RAM.
pub async fn stream_drop_ingest_to_vfs<F>(
    server: &ServerProfile,
    bearer_token: Option<&str>,
    req: DesktopDropIngestRequest,
    mut on_progress: F,
) -> DesktopDropIngestResponse
where
    F: FnMut(DesktopDropProgressEvent),
{
    let job_id = req
        .job_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("drop-{}", Uuid::new_v4()));
    let space_slug = req.space_slug.trim().to_string();
    if !is_valid_space_slug(&space_slug)
        || req.files.is_empty()
        || req.files.len() > MAX_DROP_INGEST_FILES_PER_REQ
    {
        return DesktopDropIngestResponse {
            ok: false,
            job_id,
            space_slug,
            uploaded_count: 0,
            failed_count: req.files.len(),
            skipped_count: 0,
            total_bytes: 0,
            results: Vec::new(),
            error_code: Some("INVALID_INPUT".to_string()),
        };
    }

    let client = match build_same_origin_http_client(
        &server.url,
        server.pinned_cert_spki_sha256.as_deref(),
        DROP_UPLOAD_TIMEOUT,
    ) {
        Ok(c) => c,
        Err(_) => {
            return DesktopDropIngestResponse {
                ok: false,
                job_id,
                space_slug,
                uploaded_count: 0,
                failed_count: req.files.len(),
                skipped_count: 0,
                total_bytes: 0,
                results: Vec::new(),
                error_code: Some("UPLOAD_FAILED".to_string()),
            };
        }
    };

    let chunk_unit = req
        .part_size_bytes
        .unwrap_or(DEFAULT_DROP_INGEST_PART_BYTES)
        .clamp(MIN_DROP_INGEST_PART_BYTES, MAX_DROP_INGEST_PART_BYTES) as u64;
    let total_files = req.files.len();
    let mut guard = DropJobGuard::enter(total_files);
    let mut results = Vec::with_capacity(total_files);
    let mut uploaded_count = 0usize;
    let mut failed_count = 0usize;
    let mut skipped_count = 0usize;
    let mut total_bytes = 0u64;
    let origin = server.url.trim_end_matches('/');
    let resolved_space_id = resolve_space_id_for_origin(
        &client,
        &server.url,
        bearer_token,
        req.cookie_header.as_deref(),
        &space_slug,
    )
    .await;
    let upload_url = format!("{origin}/api/v1/kb/upload");

    for (idx, item) in req.files.iter().enumerate() {
        let (path, size_bytes, file_name) = match validate_drop_ingest_path(&item.local_path) {
            Ok(v) => v,
            Err((code, msg)) => {
                guard.finish_one(false);
                if code == "SENSITIVE_FILE_BLOCKED" {
                    skipped_count += 1;
                } else {
                    failed_count += 1;
                }
                results.push(DesktopDropFileResult {
                    local_path: item.local_path.clone(),
                    remote_path: None,
                    size_bytes: 0,
                    status: if code == "SENSITIVE_FILE_BLOCKED" {
                        "skipped".to_string()
                    } else {
                        "failed".to_string()
                    },
                    parts_uploaded: None,
                    blake3: None,
                    error_code: Some(code.to_string()),
                    error: Some(msg),
                });
                continue;
            }
        };

        let target_name = item
            .relative_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&file_name);
        let remote_path = match build_drop_remote_path(req.remote_prefix.as_deref(), target_name) {
            Ok(rp) => rp,
            Err(reason) => {
                guard.finish_one(false);
                failed_count += 1;
                results.push(DesktopDropFileResult {
                    local_path: item.local_path.clone(),
                    remote_path: None,
                    size_bytes,
                    status: "failed".to_string(),
                    parts_uploaded: None,
                    blake3: None,
                    error_code: Some("INVALID_INPUT".to_string()),
                    error: Some(reason.to_string()),
                });
                continue;
            }
        };

        let path_hash = path.clone();
        let hash_res = tokio::task::spawn_blocking(move || stream_blake3_file_nofollow(&path_hash))
            .await
            .ok()
            .and_then(Result::ok);
        let Some((blake3_hex, actual_size)) = hash_res else {
            guard.finish_one(false);
            failed_count += 1;
            results.push(DesktopDropFileResult {
                local_path: item.local_path.clone(),
                remote_path: Some(remote_path),
                size_bytes,
                status: "failed".to_string(),
                parts_uploaded: None,
                blake3: None,
                error_code: Some("UPLOAD_FAILED".to_string()),
                error: Some("failed to hash local file".to_string()),
            });
            continue;
        };

        let open_path = path.clone();
        let opened = tokio::task::spawn_blocking(move || {
            let mut opts = fs::OpenOptions::new();
            opts.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.custom_flags(libc::O_NOFOLLOW);
            }
            opts.open(&open_path)
        })
        .await;
        let std_file = match opened {
            Ok(Ok(f)) => f,
            Ok(Err(err)) => {
                guard.finish_one(false);
                failed_count += 1;
                results.push(DesktopDropFileResult {
                    local_path: item.local_path.clone(),
                    remote_path: Some(remote_path),
                    size_bytes: actual_size,
                    status: "failed".to_string(),
                    parts_uploaded: None,
                    blake3: Some(blake3_hex),
                    error_code: Some("UPLOAD_FAILED".to_string()),
                    error: Some(err.to_string()),
                });
                continue;
            }
            Err(err) => {
                guard.finish_one(false);
                failed_count += 1;
                results.push(DesktopDropFileResult {
                    local_path: item.local_path.clone(),
                    remote_path: Some(remote_path),
                    size_bytes: actual_size,
                    status: "failed".to_string(),
                    parts_uploaded: None,
                    blake3: Some(blake3_hex),
                    error_code: Some("UPLOAD_FAILED".to_string()),
                    error: Some(err.to_string()),
                });
                continue;
            }
        };

        let mime_type = guess_drop_mime_type(&file_name);
        on_progress(DesktopDropProgressEvent {
            job_id: job_id.clone(),
            server_id: server.id.clone(),
            space_slug: space_slug.clone(),
            file_index: idx,
            total_files,
            filename: file_name.clone(),
            bytes_sent: 0,
            total_bytes: actual_size,
            percent: 0,
            status: "uploading".to_string(),
        });

        let (body, content_type, content_len) = build_kb_multipart_file_stream(
            &resolved_space_id,
            &remote_path,
            mime_type,
            std_file,
            actual_size,
            None,
        );
        let resp = attach_server_auth_and_origin(
            client
                .post(&upload_url)
                .header(ACCEPT, "application/json")
                .header(CONTENT_TYPE, content_type)
                .header(CONTENT_LENGTH, content_len)
                .header("X-FDBase-Blake3", &blake3_hex)
                .body(body),
            &server.url,
            bearer_token,
            req.cookie_header.as_deref(),
            true,
        )
        .send()
        .await;

        let parts_est = actual_size.div_ceil(chunk_unit).max(1) as usize;
        match resp {
            Ok(r) if !is_same_server_origin(r.url().as_str(), &server.url) => {
                guard.finish_one(false);
                failed_count += 1;
                on_progress(DesktopDropProgressEvent {
                    job_id: job_id.clone(),
                    server_id: server.id.clone(),
                    space_slug: space_slug.clone(),
                    file_index: idx,
                    total_files,
                    filename: file_name,
                    bytes_sent: 0,
                    total_bytes: actual_size,
                    percent: 0,
                    status: "failed".to_string(),
                });
                results.push(DesktopDropFileResult {
                    local_path: item.local_path.clone(),
                    remote_path: Some(remote_path),
                    size_bytes: actual_size,
                    status: "failed".to_string(),
                    parts_uploaded: Some(parts_est),
                    blake3: Some(blake3_hex),
                    error_code: Some("ORIGIN_MISMATCH".to_string()),
                    error: Some("cross-origin redirect blocked".to_string()),
                });
            }
            Ok(r) if r.status().is_success() => {
                guard.finish_one(true);
                uploaded_count += 1;
                total_bytes = total_bytes.saturating_add(actual_size);
                on_progress(DesktopDropProgressEvent {
                    job_id: job_id.clone(),
                    server_id: server.id.clone(),
                    space_slug: space_slug.clone(),
                    file_index: idx,
                    total_files,
                    filename: file_name,
                    bytes_sent: actual_size,
                    total_bytes: actual_size,
                    percent: 100,
                    status: "completed".to_string(),
                });
                results.push(DesktopDropFileResult {
                    local_path: item.local_path.clone(),
                    remote_path: Some(remote_path),
                    size_bytes: actual_size,
                    status: "completed".to_string(),
                    parts_uploaded: Some(parts_est),
                    blake3: Some(blake3_hex),
                    error_code: None,
                    error: None,
                });
            }
            Ok(r) => {
                let sc = r.status().as_u16();
                let code = if sc == 401 || sc == 403 {
                    "AUTH_REQUIRED".to_string()
                } else {
                    format!("HTTP_{sc}")
                };
                guard.finish_one(false);
                failed_count += 1;
                on_progress(DesktopDropProgressEvent {
                    job_id: job_id.clone(),
                    server_id: server.id.clone(),
                    space_slug: space_slug.clone(),
                    file_index: idx,
                    total_files,
                    filename: file_name,
                    bytes_sent: 0,
                    total_bytes: actual_size,
                    percent: 0,
                    status: "failed".to_string(),
                });
                results.push(DesktopDropFileResult {
                    local_path: item.local_path.clone(),
                    remote_path: Some(remote_path),
                    size_bytes: actual_size,
                    status: "failed".to_string(),
                    parts_uploaded: Some(parts_est),
                    blake3: Some(blake3_hex),
                    error_code: Some(code),
                    error: Some(format!("kb upload HTTP {sc}")),
                });
            }
            Err(err) => {
                guard.finish_one(false);
                failed_count += 1;
                on_progress(DesktopDropProgressEvent {
                    job_id: job_id.clone(),
                    server_id: server.id.clone(),
                    space_slug: space_slug.clone(),
                    file_index: idx,
                    total_files,
                    filename: file_name,
                    bytes_sent: 0,
                    total_bytes: actual_size,
                    percent: 0,
                    status: "failed".to_string(),
                });
                results.push(DesktopDropFileResult {
                    local_path: item.local_path.clone(),
                    remote_path: Some(remote_path),
                    size_bytes: actual_size,
                    status: "failed".to_string(),
                    parts_uploaded: Some(parts_est),
                    blake3: Some(blake3_hex),
                    error_code: Some(if is_origin_mismatch_error(&err) {
                        "ORIGIN_MISMATCH".to_string()
                    } else {
                        "UPLOAD_FAILED".to_string()
                    }),
                    error: Some(err.to_string()),
                });
            }
        }
    }

    DesktopDropIngestResponse {
        ok: failed_count == 0 && uploaded_count > 0,
        job_id,
        space_slug,
        uploaded_count,
        failed_count,
        skipped_count,
        total_bytes,
        results,
        error_code: if failed_count > 0 {
            Some("UPLOAD_FAILED".to_string())
        } else {
            None
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::Path as AxumPath;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::{IntoResponse, Redirect};
    use axum::routing::get;
    use axum::{Json, Router};
    use tempfile::tempdir;

    fn sample_server(url: &str) -> ServerProfile {
        ServerProfile {
            id: "local".to_string(),
            name: "Local".to_string(),
            url: url.to_string(),
            pinned_cert_spki_sha256: None,
            has_token: false,
            created_at: Utc::now().to_rfc3339(),
        }
    }

    #[test]
    fn ui_manifest_resolves_plugin_builtin_and_none_for_all_kinds() {
        let none_m = serde_json::json!({ "capabilities": {}, "extensions": [], "slots": [] });
        assert_eq!(
            resolve_ui_manifest_target(Some(&none_m), UiTargetKind::Meetings),
            ResolvedUiTarget {
                route: None,
                provider: "none".to_string(),
                missing_plugin_slug: "workspace-meetings".to_string(),
            }
        );

        let plugin_m = serde_json::json!({
            "extensions": [
                { "slug": "workspace-meetings", "enabled": true, "capabilities": ["cap.workspace.meetings/v1"] },
                { "slug": "workspace-hub-chat", "enabled": true },
                { "slug": "workspace-projects", "enabled": true },
            ],
            "slots": [
                { "slot": "view.route", "extension": "workspace-meetings", "path": "/apps/workspace-meetings/" }
            ]
        });
        assert_eq!(
            resolve_ui_manifest_target(Some(&plugin_m), UiTargetKind::Meetings)
                .route
                .as_deref(),
            Some("/apps/workspace-meetings/")
        );
        assert_eq!(
            resolve_ui_manifest_target(Some(&plugin_m), UiTargetKind::Agent)
                .route
                .as_deref(),
            Some("/workspace/hub-chat")
        );
        assert_eq!(
            resolve_ui_manifest_target(Some(&plugin_m), UiTargetKind::Task)
                .route
                .as_deref(),
            Some("/workspace/projects")
        );

        let builtin_m = serde_json::json!({
            "capabilities": { "ext-meetings": true, "conversations": true, "projects": true }
        });
        assert_eq!(
            resolve_ui_manifest_target(Some(&builtin_m), UiTargetKind::Meetings).provider,
            "builtin"
        );
        assert_eq!(
            resolve_ui_manifest_target(Some(&builtin_m), UiTargetKind::Agent)
                .route
                .as_deref(),
            Some("/hub")
        );
        assert_eq!(
            resolve_ui_manifest_target(Some(&builtin_m), UiTargetKind::Task)
                .route
                .as_deref(),
            Some("/projects")
        );
    }

    #[tokio::test]
    async fn file_cache_enforces_origin_sha256_streaming_cap_symlinks_and_lru_eviction() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("file-cache");

        let app = Router::new().route(
            "/files/{name}",
            get(|AxumPath(name): AxumPath<String>| async move {
                match name.as_str() {
                    "oversize-cl.pdf" => (StatusCode::OK, vec![b'x'; 999]).into_response(),
                    "oversize-stream.pdf" => {
                        let body = axum::body::Body::from_stream(futures_util::stream::iter(vec![
                            Ok::<_, std::convert::Infallible>(bytes::Bytes::from(vec![b'a'; 45])),
                            Ok(bytes::Bytes::from(vec![b'b'; 45])),
                        ]));
                        (StatusCode::OK, body).into_response()
                    }
                    "redirect-evil.pdf" => {
                        Redirect::temporary("https://evil.example/pwn.pdf").into_response()
                    }
                    "a.pdf" => (StatusCode::OK, vec![b'A'; 50]).into_response(),
                    "b.pdf" => (StatusCode::OK, vec![b'B'; 50]).into_response(),
                    _ => (StatusCode::NOT_FOUND, "missing").into_response(),
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base_url = format!("http://{addr}");
        let srv = sample_server(&base_url);

        // 1. Cross-origin URL and cross-origin 307 redirect rejected with ORIGIN_MISMATCH
        let bad_origin = download_and_cache_file(
            &cache_dir,
            &srv,
            None,
            FileCacheDownloadRequest {
                server_id: "local".into(),
                url: "https://evil.example/a.pdf".into(),
                filename: "a.pdf".into(),
                sha256: None,
                max_file_bytes: Some(64),
                max_total_bytes: Some(96),
                cookie_header: None,
            },
        )
        .await;
        assert!(!bad_origin.ok);
        assert_eq!(bad_origin.error_code.as_deref(), Some("ORIGIN_MISMATCH"));

        let redir_origin = download_and_cache_file(
            &cache_dir,
            &srv,
            None,
            FileCacheDownloadRequest {
                server_id: "local".into(),
                url: format!("{base_url}/files/redirect-evil.pdf"),
                filename: "a.pdf".into(),
                sha256: None,
                max_file_bytes: Some(64),
                max_total_bytes: Some(96),
                cookie_header: None,
            },
        )
        .await;
        assert!(!redir_origin.ok);
        assert_eq!(redir_origin.error_code.as_deref(), Some("ORIGIN_MISMATCH"));

        // 2. Traversal sha256 & wrong sha256 rejected
        let bad_sha = download_and_cache_file(
            &cache_dir,
            &srv,
            None,
            FileCacheDownloadRequest {
                server_id: "local".into(),
                url: format!("{base_url}/files/a.pdf"),
                filename: "a.pdf".into(),
                sha256: Some("../../../../tmp/".into()),
                max_file_bytes: Some(64),
                max_total_bytes: Some(96),
                cookie_header: None,
            },
        )
        .await;
        assert_eq!(bad_sha.error_code.as_deref(), Some("INVALID_INPUT"));

        let mismatch = download_and_cache_file(
            &cache_dir,
            &srv,
            None,
            FileCacheDownloadRequest {
                server_id: "local".into(),
                url: format!("{base_url}/files/a.pdf"),
                filename: "a.pdf".into(),
                sha256: Some("0".repeat(64)),
                max_file_bytes: Some(64),
                max_total_bytes: Some(96),
                cookie_header: None,
            },
        )
        .await;
        assert_eq!(mismatch.error_code.as_deref(), Some("DOWNLOAD_FAILED"));
        assert_eq!(mismatch.raw_detail.as_deref(), Some("sha256_mismatch"));

        // 3. Content-Length & mid-stream byte caps enforced with zero leftover .tmp-* files
        for ep in ["oversize-cl.pdf", "oversize-stream.pdf"] {
            let over = download_and_cache_file(
                &cache_dir,
                &srv,
                None,
                FileCacheDownloadRequest {
                    server_id: "local".into(),
                    url: format!("{base_url}/files/{ep}"),
                    filename: ep.into(),
                    sha256: None,
                    max_file_bytes: Some(64),
                    max_total_bytes: Some(96),
                    cookie_header: None,
                },
            )
            .await;
            assert!(!over.ok);
            assert_eq!(over.raw_detail.as_deref(), Some("file_too_large"));
        }
        let leftover_tmps: Vec<_> = fs::read_dir(&cache_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftover_tmps.is_empty());

        // 4. Planted symlinks (outside vs inside cache_dir) rejected cleanly
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside = dir.path().join("secret.txt");
            fs::write(&outside, "secret").unwrap();
            let sha_esc = "b".repeat(64);
            symlink(
                &outside,
                cache_dir.join(format!("{}-doc.pdf", &sha_esc[..16])),
            )
            .unwrap();
            let esc_res = download_and_cache_file(
                &cache_dir,
                &srv,
                None,
                FileCacheDownloadRequest {
                    server_id: "local".into(),
                    url: format!("{base_url}/files/a.pdf"),
                    filename: "doc.pdf".into(),
                    sha256: Some(sha_esc),
                    max_file_bytes: Some(64),
                    max_total_bytes: Some(96),
                    cookie_header: None,
                },
            )
            .await;
            assert_eq!(esc_res.raw_detail.as_deref(), Some("path_traversal"));

            let inside = cache_dir.join("real.pdf");
            fs::write(&inside, "inside").unwrap();
            let sha_in = "c".repeat(64);
            symlink(
                &inside,
                cache_dir.join(format!("{}-doc.pdf", &sha_in[..16])),
            )
            .unwrap();
            let in_res = download_and_cache_file(
                &cache_dir,
                &srv,
                None,
                FileCacheDownloadRequest {
                    server_id: "local".into(),
                    url: format!("{base_url}/files/a.pdf"),
                    filename: "doc.pdf".into(),
                    sha256: Some(sha_in),
                    max_file_bytes: Some(64),
                    max_total_bytes: Some(96),
                    cookie_header: None,
                },
            )
            .await;
            assert_eq!(in_res.raw_detail.as_deref(), Some("symlink_forbidden"));
            let _ = fs::remove_file(&inside);
        }

        // 5. Valid download, cache hit, and LRU eviction under 96-byte total budget
        let sha_a = hex::encode(Sha256::digest([b'A'; 50]));
        let f1 = download_and_cache_file(
            &cache_dir,
            &srv,
            None,
            FileCacheDownloadRequest {
                server_id: "local".into(),
                url: format!("{base_url}/files/a.pdf"),
                filename: "a.pdf".into(),
                sha256: Some(sha_a.clone()),
                max_file_bytes: Some(64),
                max_total_bytes: Some(96),
                cookie_header: None,
            },
        )
        .await;
        assert!(f1.ok);
        assert_eq!(f1.from_cache, Some(false));
        let f1_path = PathBuf::from(f1.local_path.unwrap());

        let f1_hit = download_and_cache_file(
            &cache_dir,
            &srv,
            None,
            FileCacheDownloadRequest {
                server_id: "local".into(),
                url: format!("{base_url}/files/a.pdf"),
                filename: "a.pdf".into(),
                sha256: Some(sha_a),
                max_file_bytes: Some(64),
                max_total_bytes: Some(96),
                cookie_header: None,
            },
        )
        .await;
        assert!(f1_hit.ok);
        assert_eq!(f1_hit.from_cache, Some(true));

        tokio::time::sleep(Duration::from_millis(20)).await;
        let f2 = download_and_cache_file(
            &cache_dir,
            &srv,
            None,
            FileCacheDownloadRequest {
                server_id: "local".into(),
                url: format!("{base_url}/files/b.pdf"),
                filename: "b.pdf".into(),
                sha256: None,
                max_file_bytes: Some(64),
                max_total_bytes: Some(96),
                cookie_header: None,
            },
        )
        .await;
        assert!(f2.ok);
        assert!(!f1_path.exists(), "oldest cached file must be evicted");
        assert_eq!(get_file_cache_stats(&cache_dir, Some(96)).file_count, 1);
        assert_eq!(clear_file_cache(&cache_dir).cleared_files, 1);

        srv_task.abort();
    }

    #[tokio::test]
    async fn quick_capture_uploads_note_with_auth_and_resolves_agent_task_routes() {
        let created_docs = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(
            String,
            serde_json::Value,
        )>::new()));
        let uploaded_files =
            std::sync::Arc::new(std::sync::Mutex::new(
                Vec::<(String, String, Vec<u8>)>::new(),
            ));
        let docs_c = created_docs.clone();
        let files_c = uploaded_files.clone();
        let app = Router::new()
            .route(
                "/api/v1/spaces",
                get(|| async {
                    Json(serde_json::json!([
                        { "id": "sp-eng-uuid", "slug": "eng-notes", "name": "Eng Notes", "is_default": false },
                        { "id": "sp-personal-uuid", "slug": "personal", "name": "Personal", "is_default": true }
                    ]))
                }),
            )
            .route(
                "/api/v1/kb/documents",
                axum::routing::post(
                    move |headers: HeaderMap, Json(body): Json<serde_json::Value>| {
                        let cap = docs_c.clone();
                        async move {
                            let auth = headers
                                .get(AUTHORIZATION)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_string();
                            cap.lock().unwrap().push((auth, body));
                            (
                                StatusCode::CREATED,
                                Json(serde_json::json!({ "id": "doc-kb-1" })),
                            )
                        }
                    },
                ),
            )
            .route(
                "/api/v1/kb/upload",
                axum::routing::post(move |headers: HeaderMap, body: axum::body::Bytes| {
                    let cap = files_c.clone();
                    async move {
                        let auth = headers
                            .get(AUTHORIZATION)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let ct = headers
                            .get(CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        cap.lock().unwrap().push((auth, ct, body.to_vec()));
                        (
                            StatusCode::CREATED,
                            Json(serde_json::json!({ "id": "doc-img-1" })),
                        )
                    }
                }),
            )
            .route(
                "/api/v1/capabilities",
                get(|| async {
                    Json(serde_json::json!({
                        "server_version": "0.8.0",
                        "api_version": "1",
                        "enabled_plugins": ["workspace-hub-chat"]
                    }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let srv = sample_server(&format!("http://{addr}"));

        let note_res = submit_quick_capture(
            &srv,
            Some("fdb_tok_123"),
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "note".into(),
                text: "Keep every detail verbatim.".into(),
                title: Some("Arch / Q4..".into()),
                space_slug: Some("eng-notes".into()),
                cookie_header: None,
                image_data_url: None,
            },
        )
        .await;
        assert!(note_res.ok);
        assert_eq!(note_res.code.as_deref(), Some("SAVED"));
        {
            let logs = created_docs.lock().unwrap();
            assert_eq!(logs.len(), 1);
            assert_eq!(logs[0].0, "Bearer fdb_tok_123");
            assert_eq!(logs[0].1["space_id"].as_str(), Some("sp-eng-uuid"));
            assert!(!logs[0].1["title"].as_str().unwrap().contains(".."));
            assert!(
                logs[0].1["content_md"]
                    .as_str()
                    .unwrap()
                    .contains("# Arch / Q4..")
            );
        }

        // Missing auth on note mode must fail closed with AUTH_REQUIRED (never fake OPENED)
        let unauth_note = submit_quick_capture(
            &srv,
            None,
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "note".into(),
                text: "Must not drop".into(),
                title: None,
                space_slug: None,
                cookie_header: None,
                image_data_url: None,
            },
        )
        .await;
        assert!(!unauth_note.ok);
        assert_eq!(unauth_note.code.as_deref(), Some("AUTH_REQUIRED"));
        assert!(unauth_note.route.is_none());

        let agent_res = submit_quick_capture(
            &srv,
            None,
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "agent".into(),
                text: "Summarize sprint".into(),
                title: None,
                space_slug: None,
                cookie_header: None,
                image_data_url: None,
            },
        )
        .await;
        assert_eq!(agent_res.code.as_deref(), Some("OPENED"));
        assert_eq!(
            agent_res.route.as_deref(),
            Some("/workspace/hub-chat?prompt=Summarize+sprint")
        );

        // Agent mode with imageDataUrl uploads decoded image via POST /api/v1/kb/upload
        let agent_img_res = submit_quick_capture(
            &srv,
            Some("fdb_tok_123"),
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "agent".into(),
                text: "Analyze screenshot".into(),
                title: None,
                space_slug: Some("personal".into()),
                cookie_header: None,
                image_data_url: Some("data:image/png;base64,iVBORw0KGgo=".into()),
            },
        )
        .await;
        assert!(agent_img_res.ok);
        assert_eq!(agent_img_res.code.as_deref(), Some("OPENED"));
        let att_path = agent_img_res
            .note_path
            .as_deref()
            .expect("uploaded attachment path must be returned");
        assert!(att_path.starts_with("captures/") && att_path.ends_with(".png"));
        let agent_img_route = agent_img_res.route.as_deref().unwrap_or("");
        assert!(
            agent_img_route.contains("attachment") && agent_img_route.contains("captures"),
            "expected attachment reference in route: {agent_img_route}"
        );

        let task_res = submit_quick_capture(
            &srv,
            None,
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "task".into(),
                text: "Ship PR".into(),
                title: None,
                space_slug: None,
                cookie_header: None,
                image_data_url: None,
            },
        )
        .await;
        assert_eq!(task_res.code.as_deref(), Some("OPENED"));
        assert_eq!(task_res.route.as_deref(), Some("/spaces"));
        assert_eq!(
            task_res.missing_plugin_slug.as_deref(),
            Some("workspace-projects")
        );

        // Note mode with imageDataUrl uploads attachment to /api/v1/kb/upload and note to /api/v1/kb/documents
        let note_img_res = submit_quick_capture(
            &srv,
            Some("fdb_tok_123"),
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "note".into(),
                text: "Whiteboard snapshot.".into(),
                title: Some("Design Sync".into()),
                space_slug: Some("eng-notes".into()),
                cookie_header: None,
                image_data_url: Some("data:image/png;base64,iVBORw0KGgo=".into()),
            },
        )
        .await;
        assert!(note_img_res.ok);
        assert_eq!(note_img_res.code.as_deref(), Some("SAVED"));
        let saved_note_path = note_img_res
            .note_path
            .as_deref()
            .expect("saved note_path must be returned");
        assert!(saved_note_path.starts_with("notes/") && saved_note_path.ends_with(".md"));
        {
            let uploads = uploaded_files.lock().unwrap();
            assert_eq!(
                uploads.len(),
                2,
                "expected 2 multipart /api/v1/kb/upload calls"
            );
            assert!(uploads[1].1.starts_with("multipart/form-data; boundary="));
            let raw_str = String::from_utf8_lossy(&uploads[1].2);
            assert!(raw_str.contains("name=\"space_id\"\r\n\r\nsp-eng-uuid"));
            assert!(raw_str.contains("Content-Type: image/png"));

            let docs = created_docs.lock().unwrap();
            let note_entry = &docs[docs.len() - 1];
            let note_body = note_entry.1["content_md"].as_str().unwrap();
            assert!(note_body.contains("# Design Sync"));
            assert!(note_body.contains("Whiteboard snapshot."));
            assert!(
                note_body.contains("![capture](captures/"),
                "note body must embed uploaded image markdown, got: {note_body}"
            );
        }

        srv_task.abort();
    }

    #[tokio::test]
    async fn quick_capture_note_and_image_upload_failures_do_not_silently_fallback() {
        let app = Router::new()
            .route(
                "/api/v1/kb/documents",
                axum::routing::post(|Json(body): Json<serde_json::Value>| async move {
                    if body["space_id"].as_str() == Some("unauth") {
                        (StatusCode::UNAUTHORIZED, Json(serde_json::json!({})))
                    } else {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(serde_json::json!({ "error": "disk full" })),
                        )
                    }
                }),
            )
            .route(
                "/api/v1/kb/upload",
                axum::routing::post(|body: axum::body::Bytes| async move {
                    let s = String::from_utf8_lossy(&body);
                    if s.contains("name=\"space_id\"\r\n\r\nunauth\r\n") {
                        (StatusCode::UNAUTHORIZED, Json(serde_json::json!({})))
                    } else {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(serde_json::json!({ "error": "disk full" })),
                        )
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let srv = sample_server(&format!("http://{addr}"));

        // 401 on note save -> AUTH_REQUIRED
        let r401 = submit_quick_capture(
            &srv,
            Some("expired_tok"),
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "note".into(),
                text: "Important note".into(),
                title: None,
                space_slug: Some("unauth".into()),
                cookie_header: None,
                image_data_url: None,
            },
        )
        .await;
        assert!(!r401.ok);
        assert_eq!(r401.code.as_deref(), Some("AUTH_REQUIRED"));
        assert!(r401.route.is_none());

        // 500 on note save -> NOTE_SAVE_FAILED
        let r500 = submit_quick_capture(
            &srv,
            Some("tok"),
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "note".into(),
                text: "Important note".into(),
                title: None,
                space_slug: Some("broken".into()),
                cookie_header: None,
                image_data_url: None,
            },
        )
        .await;
        assert!(!r500.ok);
        assert_eq!(r500.code.as_deref(), Some("NOTE_SAVE_FAILED"));
        assert!(r500.route.is_none());

        // 401 on agent image upload -> AUTH_REQUIRED
        let img401 = submit_quick_capture(
            &srv,
            Some("expired_tok"),
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "agent".into(),
                text: "Look at this".into(),
                title: None,
                space_slug: Some("unauth".into()),
                cookie_header: None,
                image_data_url: Some("data:image/png;base64,AAAA".into()),
            },
        )
        .await;
        assert!(!img401.ok);
        assert_eq!(img401.code.as_deref(), Some("AUTH_REQUIRED"));

        // 500 on task image upload -> IMAGE_UPLOAD_FAILED
        let img500 = submit_quick_capture(
            &srv,
            Some("tok"),
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "task".into(),
                text: "Fix bug".into(),
                title: None,
                space_slug: Some("broken".into()),
                cookie_header: None,
                image_data_url: Some("data:image/jpeg;base64,AAAA".into()),
            },
        )
        .await;
        assert!(!img500.ok);
        assert_eq!(img500.code.as_deref(), Some("IMAGE_UPLOAD_FAILED"));

        // 401 on note image upload -> AUTH_REQUIRED (never drops draft)
        let note_img401 = submit_quick_capture(
            &srv,
            Some("expired_tok"),
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "note".into(),
                text: "Screenshot note".into(),
                title: Some("Incident".into()),
                space_slug: Some("unauth".into()),
                cookie_header: None,
                image_data_url: Some("data:image/png;base64,AAAA".into()),
            },
        )
        .await;
        assert!(!note_img401.ok);
        assert_eq!(note_img401.code.as_deref(), Some("AUTH_REQUIRED"));
        assert!(note_img401.route.is_none());

        // 500 on note image upload -> IMAGE_UPLOAD_FAILED (never writes broken note)
        let note_img500 = submit_quick_capture(
            &srv,
            Some("tok"),
            QuickCaptureSubmitRequest {
                server_id: "local".into(),
                mode: "note".into(),
                text: "Screenshot note".into(),
                title: Some("Incident".into()),
                space_slug: Some("broken".into()),
                cookie_header: None,
                image_data_url: Some("data:image/png;base64,AAAA".into()),
            },
        )
        .await;
        assert!(!note_img500.ok);
        assert_eq!(note_img500.code.as_deref(), Some("IMAGE_UPLOAD_FAILED"));
        assert!(note_img500.route.is_none());

        srv_task.abort();
    }

    #[test]
    fn wave4_350_asset_cache_allowlist_lru_and_delete() {
        assert!(validate_cacheable_asset_path("/assets/index-abc123.js").is_ok());
        assert!(validate_cacheable_asset_path("/api/v1/shell/assets/wall-01").is_ok());
        assert!(validate_cacheable_asset_path("/apps/crm/icon.svg").is_ok());
        assert!(validate_cacheable_asset_path("/etc/passwd").is_err());
        assert!(validate_cacheable_asset_path("/assets/../secret.txt").is_err());
        assert!(validate_cacheable_asset_path("/api/v1/auth/web-ticket").is_err());
        assert!(validate_cacheable_asset_path("https://evil.example/assets/x.js").is_err());

        let tmp = tempdir().unwrap();
        let p1 = put_desktop_asset_cache_entry(
            tmp.path(),
            DesktopAssetCachePutRequest {
                server_id: "srv-1".into(),
                asset_path: "/api/v1/shell/assets/wall-a".into(),
                content_type: Some("image/webp".into()),
                etag: Some("\"etag-a\"".into()),
                data_base64: BASE64_STANDARD.encode([b'A'; 60]),
                max_bytes: Some(100),
            },
        );
        assert!(p1.ok);
        assert_eq!(p1.size_bytes, Some(60));

        std::thread::sleep(Duration::from_millis(5));
        let p2 = put_desktop_asset_cache_entry(
            tmp.path(),
            DesktopAssetCachePutRequest {
                server_id: "srv-1".into(),
                asset_path: "/api/v1/shell/assets/wall-b".into(),
                content_type: Some("image/webp".into()),
                etag: Some("\"etag-b\"".into()),
                data_base64: BASE64_STANDARD.encode([b'B'; 60]),
                max_bytes: Some(100),
            },
        );
        assert!(p2.ok);
        assert_eq!(
            p2.evicted_count,
            Some(1),
            "LRU must evict oldest entry over 100B cap"
        );

        let stats = get_desktop_asset_cache_stats(tmp.path(), Some(100));
        assert_eq!(stats.entry_count, 1);
        assert_eq!(stats.total_bytes, 60);

        let cleared = delete_desktop_asset_cache(tmp.path(), None, None);
        assert!(cleared.ok);
        assert_eq!(cleared.cleared_entries, 1);
        assert_eq!(cleared.freed_bytes, 60);
    }

    #[tokio::test]
    async fn wave4_350_asset_cache_etag_revalidation_and_304() {
        let version = Arc::new(AtomicUsize::new(1));
        let v_clone = version.clone();
        let app = Router::new().route(
            "/api/v1/shell/assets/{id}",
            get(move |headers: HeaderMap| {
                let v = v_clone.clone();
                async move {
                    let cur = v.load(Ordering::SeqCst);
                    let etag = format!("\"v{cur}\"");
                    if headers.get(IF_NONE_MATCH).and_then(|h| h.to_str().ok())
                        == Some(etag.as_str())
                    {
                        return (StatusCode::NOT_MODIFIED, [(ETAG, etag)], Vec::<u8>::new())
                            .into_response();
                    }
                    (
                        StatusCode::OK,
                        [(ETAG, etag), (CONTENT_TYPE, "image/webp".to_string())],
                        format!("payload-v{cur}").into_bytes(),
                    )
                        .into_response()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempdir().unwrap();
        let srv = sample_server(&format!("http://{addr}"));
        let miss = get_or_revalidate_desktop_asset(
            tmp.path(),
            Some(&srv),
            None,
            DesktopAssetCacheQuery {
                server_id: Some("local".into()),
                asset_path: Some("/api/v1/shell/assets/hero".into()),
                revalidate: Some(false),
                include_data: Some(true),
                max_bytes: None,
                cookie_header: None,
            },
        )
        .await;
        assert!(miss.ok && !miss.from_cache);
        assert_eq!(miss.etag.as_deref(), Some("\"v1\""));

        let reval_304 = get_or_revalidate_desktop_asset(
            tmp.path(),
            Some(&srv),
            None,
            DesktopAssetCacheQuery {
                server_id: Some("local".into()),
                asset_path: Some("/api/v1/shell/assets/hero".into()),
                revalidate: Some(true),
                include_data: Some(true),
                max_bytes: None,
                cookie_header: None,
            },
        )
        .await;
        assert!(reval_304.ok && reval_304.from_cache && reval_304.revalidated);

        version.store(2, Ordering::SeqCst);
        let reval_200 = get_or_revalidate_desktop_asset(
            tmp.path(),
            Some(&srv),
            None,
            DesktopAssetCacheQuery {
                server_id: Some("local".into()),
                asset_path: Some("/api/v1/shell/assets/hero".into()),
                revalidate: Some(true),
                include_data: Some(true),
                max_bytes: None,
                cookie_header: None,
            },
        )
        .await;
        assert!(reval_200.ok && !reval_200.from_cache && reval_200.revalidated);
        assert_eq!(reval_200.etag.as_deref(), Some("\"v2\""));
        assert_eq!(
            BASE64_STANDARD
                .decode(reval_200.data_base64.unwrap())
                .unwrap(),
            b"payload-v2"
        );
        srv_task.abort();
    }

    #[tokio::test]
    async fn wave4_350_drop_ingest_streaming_chunks_and_secret_blacklist() {
        let tmp = tempdir().unwrap();
        let big_file = tmp.path().join("report-256k.bin");
        let payload: Vec<u8> = (0..(200 * 1024)).map(|i| (i % 251) as u8).collect();
        fs::write(&big_file, &payload).unwrap();
        let secret_env = tmp.path().join(".env");
        fs::write(&secret_env, "SECRET=1").unwrap();

        // Validation rejects relative path, traversal, and sensitive files
        assert_eq!(
            validate_drop_ingest_path("relative.txt").unwrap_err().0,
            "INVALID_INPUT"
        );
        assert_eq!(
            validate_drop_ingest_path(secret_env.to_str().unwrap())
                .unwrap_err()
                .0,
            "SENSITIVE_FILE_BLOCKED"
        );

        type CapturedUploads = Arc<tokio::sync::Mutex<Vec<(String, String, Vec<u8>)>>>;
        let uploads_store: CapturedUploads = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let us_c = uploads_store.clone();

        let app = Router::new()
            .route(
                "/api/v1/spaces",
                get(|| async {
                    Json(serde_json::json!([
                        { "id": "sp-personal-350", "slug": "personal", "is_default": true }
                    ]))
                }),
            )
            .route(
                "/api/v1/kb/upload",
                axum::routing::post(move |headers: HeaderMap, body: axum::body::Bytes| {
                    let store = us_c.clone();
                    async move {
                        let ct = headers
                            .get(CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let blake = headers
                            .get("x-fdbase-blake3")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        store.lock().await.push((ct, blake, body.to_vec()));
                        (
                            StatusCode::CREATED,
                            Json(serde_json::json!({ "id": "doc-drop-350" })),
                        )
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let srv = sample_server(&format!("http://{addr}"));
        let mut progress_events = Vec::new();
        let res = stream_drop_ingest_to_vfs(
            &srv,
            Some("tok-350"),
            DesktopDropIngestRequest {
                server_id: "local".into(),
                space_slug: "personal".into(),
                remote_prefix: Some("inbox".into()),
                files: vec![
                    DesktopDropFileInput {
                        local_path: big_file.to_string_lossy().to_string(),
                        relative_name: None,
                    },
                    DesktopDropFileInput {
                        local_path: secret_env.to_string_lossy().to_string(),
                        relative_name: None,
                    },
                ],
                cookie_header: None,
                job_id: Some("job-350".into()),
                part_size_bytes: Some(65536),
            },
            |ev| progress_events.push(ev),
        )
        .await;

        assert!(res.ok);
        assert_eq!(res.uploaded_count, 1);
        assert_eq!(res.skipped_count, 1);
        assert_eq!(res.failed_count, 0);
        assert_eq!(res.total_bytes, payload.len() as u64);
        assert_eq!(
            res.results[0].remote_path.as_deref(),
            Some("inbox/report-256k.bin")
        );
        assert_eq!(res.results[0].parts_uploaded, Some(4));
        assert_eq!(
            res.results[1].error_code.as_deref(),
            Some("SENSITIVE_FILE_BLOCKED")
        );
        assert!(progress_events.len() >= 2);
        assert_eq!(progress_events.last().unwrap().percent, 100);

        let uploads = uploads_store.lock().await;
        assert_eq!(uploads.len(), 1);
        assert!(uploads[0].0.starts_with("multipart/form-data; boundary="));
        assert_eq!(uploads[0].1, blake3::hash(&payload).to_hex().to_string());
        let raw_body = &uploads[0].2;
        assert!(
            raw_body
                .windows(b"sp-personal-350".len())
                .any(|w| w == b"sp-personal-350")
        );
        assert!(
            raw_body
                .windows(payload.len())
                .any(|w| w == payload.as_slice())
        );
        srv_task.abort();
    }

    #[tokio::test]
    async fn wave4_350_drop_ingest_streams_large_files_to_kb_upload() {
        assert_eq!(DEFAULT_DROP_INGEST_PART_BYTES, 5 * 1024 * 1024);

        let tmp = tempdir().unwrap();
        let file_9m = tmp.path().join("archive-9m.bin");
        let file_11m = tmp.path().join("archive-11m.bin");
        let payload_9m = vec![0xA5u8; 9 * 1024 * 1024];
        let payload_11m = vec![0x5Au8; 11 * 1024 * 1024];
        fs::write(&file_9m, &payload_9m).unwrap();
        fs::write(&file_11m, &payload_11m).unwrap();

        let uploaded_sizes: Arc<tokio::sync::Mutex<Vec<usize>>> =
            Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let us_c = uploaded_sizes.clone();

        let app = Router::new()
            .route(
                "/api/v1/kb/upload",
                axum::routing::post(move |body: axum::body::Bytes| {
                    let s = us_c.clone();
                    async move {
                        s.lock().await.push(body.len());
                        (
                            StatusCode::CREATED,
                            Json(serde_json::json!({ "id": "doc-large" })),
                        )
                    }
                }),
            )
            .layer(axum::extract::DefaultBodyLimit::max(16 * 1024 * 1024));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let srv = sample_server(&format!("http://{addr}"));

        let res = stream_drop_ingest_to_vfs(
            &srv,
            Some("tok-kbvfs"),
            DesktopDropIngestRequest {
                server_id: "local".into(),
                space_slug: "personal".into(),
                remote_prefix: Some("drops".into()),
                files: vec![
                    DesktopDropFileInput {
                        local_path: file_9m.to_string_lossy().to_string(),
                        relative_name: None,
                    },
                    DesktopDropFileInput {
                        local_path: file_11m.to_string_lossy().to_string(),
                        relative_name: None,
                    },
                ],
                cookie_header: None,
                job_id: Some("job-5mib".into()),
                part_size_bytes: None,
            },
            |_| {},
        )
        .await;

        assert!(
            res.ok,
            "expected 9 MiB + 11 MiB drop-ingest to succeed: {res:?}"
        );
        assert_eq!(res.uploaded_count, 2);
        assert_eq!(res.failed_count, 0);
        assert_eq!(res.results[0].parts_uploaded, Some(2));
        assert_eq!(res.results[1].parts_uploaded, Some(3));

        let recorded = uploaded_sizes.lock().await;
        assert_eq!(recorded.len(), 2);
        assert!(recorded[0] > 9 * 1024 * 1024);
        assert!(recorded[1] > 11 * 1024 * 1024);
        srv_task.abort();
    }

    #[cfg(unix)]
    #[test]
    fn wave4_350_drop_ingest_blocks_symlinked_parent_sensitive_dirs() {
        use std::os::unix::fs::symlink;

        let tmp = tempdir().unwrap();

        // 1. Symlinked parent directory -> .ssh/config MUST be blocked.
        let ssh_dir = tmp.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        let ssh_cfg = ssh_dir.join("config");
        fs::write(&ssh_cfg, "Host prod\n").unwrap();
        let link_to_ssh = tmp.path().join("link_to_ssh");
        symlink(&ssh_dir, &link_to_ssh).unwrap();
        let via_symlink_ssh = link_to_ssh.join("config");
        assert_eq!(
            validate_drop_ingest_path(via_symlink_ssh.to_str().unwrap())
                .unwrap_err()
                .0,
            "SENSITIVE_FILE_BLOCKED"
        );

        // 2. Symlinked parent directory -> .aws/credentials MUST be blocked.
        let aws_dir = tmp.path().join(".aws");
        fs::create_dir_all(&aws_dir).unwrap();
        fs::write(aws_dir.join("credentials"), "[default]\n").unwrap();
        let link_to_aws = tmp.path().join("innocent_folder");
        symlink(&aws_dir, &link_to_aws).unwrap();
        assert_eq!(
            validate_drop_ingest_path(link_to_aws.join("credentials").to_str().unwrap())
                .unwrap_err()
                .0,
            "SENSITIVE_FILE_BLOCKED"
        );

        // 3. Symlinked parent directory -> gh/hosts.yml MUST be blocked.
        let gh_dir = tmp.path().join("gh");
        fs::create_dir_all(&gh_dir).unwrap();
        fs::write(gh_dir.join("hosts.yml"), "github.com:\n").unwrap();
        let link_to_gh = tmp.path().join("link_to_gh");
        symlink(&gh_dir, &link_to_gh).unwrap();
        assert_eq!(
            validate_drop_ingest_path(link_to_gh.join("hosts.yml").to_str().unwrap())
                .unwrap_err()
                .0,
            "SENSITIVE_FILE_BLOCKED"
        );

        // 4. Final symlink file itself remains SYMLINK_FORBIDDEN.
        let safe_dir = tmp.path().join("docs");
        fs::create_dir_all(&safe_dir).unwrap();
        let safe_file = safe_dir.join("report.txt");
        fs::write(&safe_file, "hello").unwrap();
        let direct_symlink = tmp.path().join("report-link.txt");
        symlink(&safe_file, &direct_symlink).unwrap();
        assert_eq!(
            validate_drop_ingest_path(direct_symlink.to_str().unwrap())
                .unwrap_err()
                .0,
            "SYMLINK_FORBIDDEN"
        );

        // 5. Benign symlinked parent pointing to a normal safe directory still succeeds and returns canonical path.
        let link_to_safe = tmp.path().join("link_to_docs");
        symlink(&safe_dir, &link_to_safe).unwrap();
        let (canon_path, size, fname) =
            validate_drop_ingest_path(link_to_safe.join("report.txt").to_str().unwrap()).unwrap();
        assert_eq!(canon_path, fs::canonicalize(&safe_file).unwrap());
        assert_eq!(size, 5);
        assert_eq!(fname, "report.txt");
    }
}
