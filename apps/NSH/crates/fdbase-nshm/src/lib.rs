//! `fdbase-nshm`: Zero-IPC Longbridge NSH native Rust module (`fdbase-native`).
//!
//! Embeds `edge-core`, `edge-audio`, local `fdbase` + portable PG17 supervision,
//! OIDC loopback PKCE, `fdb://` deep link validation, and `cap-std` capability-hardened
//! workspace handles directly inside the NSH process.

pub mod app_state;
pub mod audio;
pub mod audio_export;
pub mod deep_link;
pub mod desktop_shell;
pub mod eventkit;
pub mod events;
pub mod file_upload;
pub mod git_ops;
pub mod local_server;
pub mod locale_packs;
pub mod oidc;
pub mod runtime;
pub mod speech;
pub mod ssh_tunnel;
pub mod updater;
pub mod voice_shortcut;
pub mod workspace_cap;

use std::cell::Cell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use nsh_core::prelude::*;
use serde_json::Value;

use edge_core::compute_node::{LocalCapabilities, read_reqwest_body_bounded};
use edge_core::credentials::{delete_secret_async, get_secret_async, set_secret_async};
use edge_core::folder_trust::FolderTrustLevel;
use edge_core::ipc::{
    AddServerRequest, BindNodeRequest, CancelLocalRunRequest, PersistedServerPolicy,
    RespondLocalPermissionRequest, SetCapabilitiesRequest, StartLocalRunRequest,
    SteerLocalRunRequest,
};
use edge_core::pty::{PtyEvent, PtySpawnConfig};
use edge_core::services::{
    ServiceError, compute_supervisor as cs_svc, desktop as desk_svc, diagnostics as diag_svc,
    fallback_usage as fb_svc, harness_mgmt as hm_svc, probe_pair as probe_svc,
    pty_shim as shim_svc, run_orchestrator as run_svc, servers as srv_svc, ssh as ssh_svc,
    watch_folders as watch_svc, worktrees_trust as wt_svc,
};
use edge_core::ssh_node::SshNodeTarget;
use edge_core::tls::build_http_client;
use edge_core::watch_folder::AddWatchFolderInput;

use crate::audio::NshAudioStartInput;
use crate::deep_link::{ClassifiedDeepLink, classify_fdb_deep_link};
use crate::events::spawn_event_pump;
use crate::file_upload::UploadLocalFileRequest;
use crate::git_ops::{
    GitCheckpointCreateOptions, GitCheckpointRollbackRequest, GitDiffOptions, GitDiscardOptions,
};
use crate::local_server::LocalServerStartOptions;
use crate::runtime::{
    InitEdgeOptions, LiveEdgeContext, NshEdgeRuntime, default_local_desktop_capabilities,
};

/// Registers the `fdbase-native` module (`Edge`) with the Longbridge NSH engine.
#[native_module("fdbase-native")]
fn native(registry: &mut Registry) {
    registry.module::<Edge>();
}

fn js_err(code: &str, msg: impl Into<String>) -> JsError {
    JsError::Error(msg.into()).with_code(code)
}

fn to_json_string(val: &impl serde::Serialize) -> Result<String, JsError> {
    serde_json::to_string(val).map_err(|e| js_err("SERIALIZE_ERROR", e.to_string()))
}

fn to_json_val(val: &impl serde::Serialize) -> Result<Value, (String, String)> {
    serde_json::to_value(val).map_err(|e| ("SERIALIZE_ERROR".to_string(), e.to_string()))
}

fn parse_json_arg<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, JsError> {
    serde_json::from_str(raw).map_err(|e| js_err("INVALID_INPUT", format!("invalid JSON: {e}")))
}

fn capture_nsh_dirs() -> (Option<PathBuf>, Option<PathBuf>) {
    (nsh_core::data_dir(), nsh_core::cache_dir())
}

async fn with_ctx<F, Fut, T>(dirs: (Option<PathBuf>, Option<PathBuf>), op: F) -> Result<T, JsError>
where
    F: FnOnce(std::sync::Arc<LiveEdgeContext>) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Result<T, (String, String)>> + Send + 'static,
    T: Send + 'static,
{
    let rt = NshEdgeRuntime::global().map_err(|e| js_err("RUNTIME_INIT_FAILED", e))?;
    rt.run(async move {
        let ctx = NshEdgeRuntime::global()
            .map_err(|e| ("RUNTIME_INIT_FAILED".to_string(), e))?
            .ensure_context(dirs.0, dirs.1)
            .await
            .map_err(|e| ("RUNTIME_INIT_FAILED".to_string(), e))?;
        op(ctx).await
    })
    .await
    .map_err(|e| js_err("RUNTIME_TASK_FAILED", e))?
    .map_err(|(code, msg)| js_err(&code, msg))
}

fn parse_trust_level(raw: &str) -> Result<FolderTrustLevel, JsError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "read_only" | "readonly" => Ok(FolderTrustLevel::ReadOnly),
        "standard" => Ok(FolderTrustLevel::Standard),
        "full_agent" | "fullagent" => Ok(FolderTrustLevel::FullAgent),
        other => Err(js_err(
            "INVALID_INPUT",
            format!("invalid folder trust level '{other}'"),
        )),
    }
}

fn is_allowed_vault_key(key: &str) -> bool {
    let k = key.trim();
    if k.is_empty() || k.len() > 256 || k.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    k.starts_with("app:") || k.starts_with("server:") || k.starts_with("session:")
}

/// Zero-IPC in-process FDBase Desktop native engine (`edge-core` + `edge-audio` +
/// local `fdbase`/PG17 supervisor + OIDC loopback PKCE + `cap-std` workspace handles).
#[module]
pub struct Edge;

#[module]
impl Edge {
    /// Explicitly initializes the in-process FDBase edge runtime with optional overrides
    /// (`{ dataDir?, fileCacheDir?, resourcesDir?, appVersion?, fileKeystore? }`) and returns
    /// runtime health JSON.
    pub async fn init(opts_json: Option<String>) -> Result<String, JsError> {
        let (nsh_data, nsh_cache) = capture_nsh_dirs();
        let mut opts: InitEdgeOptions = match opts_json.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => parse_json_arg(s)?,
            _ => InitEdgeOptions::default(),
        };
        if opts.data_dir.is_none() {
            opts.data_dir = nsh_data.map(|p| p.to_string_lossy().to_string());
        }
        if opts.file_cache_dir.is_none() {
            opts.file_cache_dir = nsh_cache.map(|p| p.to_string_lossy().to_string());
        }
        let rt = NshEdgeRuntime::global().map_err(|e| js_err("RUNTIME_INIT_FAILED", e))?;
        let health = rt
            .run(async move {
                let ctx = NshEdgeRuntime::global()
                    .map_err(|e| ("RUNTIME_INIT_FAILED".to_string(), e))?
                    .init_context(opts)
                    .await
                    .map_err(|e| ("RUNTIME_INIT_FAILED".to_string(), e))?;
                Ok::<_, (String, String)>(desk_svc::health(&ctx.state))
            })
            .await
            .map_err(|e| js_err("RUNTIME_TASK_FAILED", e))?
            .map_err(|(c, m)| js_err(&c, m))?;
        to_json_string(&health)
    }

    /// Gracefully shuts down all in-process subsystems (runs, compute nodes, audio capture,
    /// watch folders, local `fdbase` + PG17, `cap-std` workspace handles, and OIDC listeners).
    pub async fn shutdown() -> Result<(), JsError> {
        let rt = NshEdgeRuntime::global().map_err(|e| js_err("RUNTIME_INIT_FAILED", e))?;
        rt.run(async move {
            if let Ok(global) = NshEdgeRuntime::global() {
                global.shutdown_context().await;
            }
        })
        .await
        .map_err(|e| js_err("RUNTIME_TASK_FAILED", e))
    }

    // ── Local fdbase + Portable PG17 Supervisor ─────────────────────────────

    /// Returns the current status JSON of the bundled local `fdbase` + portable PG17 instance.
    pub async fn local_server_status() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let st = with_ctx(
            dirs,
            |ctx| async move { Ok(ctx.local_server.status().await) },
        )
        .await?;
        to_json_string(&st)
    }

    /// Starts the bundled local `fdbase` + portable PG17 instance and waits for readiness.
    pub async fn local_server_start(opts_json: Option<String>) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let opts: LocalServerStartOptions = match opts_json.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => parse_json_arg(s)?,
            _ => LocalServerStartOptions::default(),
        };
        let st = with_ctx(dirs, move |ctx| async move {
            ctx.local_server
                .start(opts)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&st)
    }

    /// Exchanges the internal zeroized bootstrap token for an authenticated local session JWT.
    pub async fn local_server_exchange_session() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, |ctx| async move {
            ctx.local_server
                .exchange_session()
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Probes `GET /api/v1/health` on the running local `fdbase` instance over loopback.
    pub async fn local_server_health() -> Result<bool, JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, |ctx| async move {
            Ok(ctx.local_server.health_check().await)
        })
        .await
    }

    /// Gracefully stops the local `fdbase` + portable PG17 instance (9s PG17 flush budget).
    pub async fn local_server_stop() -> Result<(), JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, |ctx| async move {
            ctx.local_server.stop().await;
            Ok(())
        })
        .await
    }

    /// Idempotently starts the bundled local `fdbase` + portable PG17 instance, exchanges its
    /// zeroized bootstrap token for a session JWT, registers the `"local"` server profile with an
    /// ephemeral in-memory session token (avoiding OS Keychain / disk writes for loopback JWTs),
    /// and returns `{ phase, ready, url, baseUrl, dataDir, pgBinDir, bundledAvailable, token,
    /// user, org }`.
    pub async fn local_server_ensure_ready(opts_json: Option<String>) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let opts: LocalServerStartOptions = match opts_json.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => parse_json_arg(s)?,
            _ => LocalServerStartOptions::default(),
        };
        let payload = with_ctx(dirs, move |ctx| async move {
            let st = ctx
                .local_server
                .start(opts)
                .await
                .map_err(|e| (e.code.to_string(), e.message))?;
            let url = st.url.clone().ok_or_else(|| {
                (
                    "LOCAL_INSTANCE_NOT_READY".to_string(),
                    "local server ready without loopback url".to_string(),
                )
            })?;
            let sess = ctx
                .local_server
                .exchange_session()
                .await
                .map_err(|e| (e.code.to_string(), e.message))?;
            // Register `"local"` server profile and store its ephemeral loopback JWT in memory
            // via `EphemeralLocalCredentialStore` (never touching OS Keychain or disk vault).
            let _ = srv_svc::add_server(
                &ctx.state,
                AddServerRequest {
                    id: Some("local".to_string()),
                    name: "我的本机".to_string(),
                    url: url.clone(),
                    api_token: Some(sess.token.clone()),
                    pinned_cert_spki_sha256: None,
                },
            )
            .await;
            let _ = ctx.sync_allowed_roots_from_trust().await;
            let policies_snap = {
                let mut policies = ctx.state.server_policies.write().await;
                let entry =
                    policies
                        .entry("local".to_string())
                        .or_insert_with(|| PersistedServerPolicy {
                            local_capabilities: default_local_desktop_capabilities(),
                            allowed_roots: Vec::new(),
                            compute_enabled: false,
                        });
                if entry.local_capabilities == LocalCapabilities::default() {
                    entry.local_capabilities = default_local_desktop_capabilities();
                }
                policies.clone()
            };
            ctx.state.persist_server_policies_async(policies_snap).await;
            Ok(serde_json::json!({
                "phase": st.phase,
                "state": st.state,
                "ready": true,
                "url": st.url,
                "baseUrl": st.base_url,
                "dataDir": st.data_dir,
                "pgBinDir": st.pg_bin_dir,
                "bundledAvailable": st.bundled_available,
                "error": Value::Null,
                "token": sess.token,
                "user": sess.user,
                "org": sess.org,
            }))
        })
        .await?;
        to_json_string(&payload)
    }

    // ── Persisted Non-Secret App State & Native Desktop Plumbing ────────────

    /// Loads persisted non-secret desktop UI preferences (`activeServerId`, `activeSpaceId`,
    /// `appearanceMode`, `sidebarCollapsed`, `activeRoute`, `lastRepoRoot`, `recentItems`).
    pub async fn app_state_get() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let prefs = with_ctx(dirs, |ctx| async move { Ok(ctx.app_state.get()) }).await?;
        to_json_string(&prefs)
    }

    /// Merges a JSON object patch into `<data_dir>/desktop-prefs.json` (`0600`, rejects secret keys).
    pub async fn app_state_patch(patch_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let patch: Value = parse_json_arg(&patch_json)?;
        let prefs = with_ctx(dirs, move |ctx| async move {
            ctx.app_state
                .patch(patch)
                .map_err(|(c, m)| (c.to_string(), m))
        })
        .await?;
        to_json_string(&prefs)
    }

    /// Lists all valid installed language pack `.json` plugins in `<data_dir>/plugins/locales/`.
    pub async fn locale_packs_list() -> Result<String, JsError> {
        to_json_string(&with_ctx(capture_nsh_dirs(), crate::locale_packs::list_for_ctx).await?)
    }
    /// Validates a `fdbase.locale.pack/v1` JSON payload and atomically installs it on disk.
    pub async fn locale_pack_install_json(raw_json: String) -> Result<String, JsError> {
        let f = move |ctx| crate::locale_packs::install_json_for_ctx(ctx, raw_json);
        to_json_string(&with_ctx(capture_nsh_dirs(), f).await?)
    }
    /// Reads an arbitrary user-picked `.json` file (`O_NOFOLLOW`, <= 2 MiB) and installs it on disk.
    pub async fn locale_pack_install_file(source_path: String) -> Result<String, JsError> {
        let f = move |ctx| crate::locale_packs::install_file_for_ctx(ctx, source_path);
        to_json_string(&with_ctx(capture_nsh_dirs(), f).await?)
    }

    /// Downloads a `fdbase.locale.pack/v1` JSON pack over HTTPS (or loopback HTTP), verifies its
    /// optional SHA-256 digest and 2 MiB ceiling, and atomically installs it on disk.
    pub async fn locale_pack_install_url(
        url: String,
        expected_sha256: Option<String>,
    ) -> Result<String, JsError> {
        let f = move |ctx| crate::locale_packs::install_url_for_ctx(ctx, url, expected_sha256);
        to_json_string(&with_ctx(capture_nsh_dirs(), f).await?)
    }

    /// Uninstalls a language pack plugin by locale or plugin ID, enforcing `LAST_LOCALE_GUARD`.
    pub async fn locale_pack_uninstall(locale_or_plugin_id: String) -> Result<String, JsError> {
        let f = move |ctx| crate::locale_packs::uninstall_for_ctx(ctx, locale_or_plugin_id);
        to_json_string(&with_ctx(capture_nsh_dirs(), f).await?)
    }

    /// Opens an external `https://`, `http://`, or `mailto:` URL in the OS default browser/app.
    pub async fn open_external(url: String) -> Result<bool, JsError> {
        let f = move |_| crate::desktop_shell::open_external_owned(url);
        with_ctx(capture_nsh_dirs(), f).await
    }

    /// Reveals an existing local file or folder in macOS Finder / Windows Explorer / Linux FM.
    pub async fn reveal_in_finder(path: String) -> Result<bool, JsError> {
        let f = move |_| crate::desktop_shell::reveal_in_finder_owned(path);
        with_ctx(capture_nsh_dirs(), f).await
    }

    /// Opens a safe non-executable local file (PDF, Markdown, Office, image, audio) in OS viewer.
    pub async fn open_local_path(path: String) -> Result<bool, JsError> {
        let f = move |_| crate::desktop_shell::open_local_path_owned(path);
        with_ctx(capture_nsh_dirs(), f).await
    }

    /// Uploads a user-selected local file directly from disk to `POST {baseUrl}/api/v1/kb/upload`
    /// as RFC 7578 `multipart/form-data` (`{ baseUrl?, serverId?, token?, spaceId, folderId?, filePath, filename?, mimeType? }`).
    pub async fn upload_local_file(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let req: UploadLocalFileRequest = parse_json_arg(&req_json)?;
        let val = with_ctx(dirs, move |ctx| async move {
            crate::file_upload::upload_local_file(ctx.state.clone(), req)
                .await
                .map_err(|(c, m)| (c.to_string(), m))
        })
        .await?;
        to_json_string(&val)
    }

    /// Safely reads a user-selected local file (`O_NOFOLLOW`, sensitive-file denylist, <= 25 MiB)
    /// into `{ filename, mimeType, sizeBytes, base64 }`.
    pub async fn read_local_file_base64(
        file_path: String,
        max_bytes: Option<u64>,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            crate::file_upload::read_local_file_base64(ctx.state.clone(), file_path, max_bytes)
                .await
                .map_err(|(c, m)| (c.to_string(), m))
        })
        .await?;
        to_json_string(&res)
    }

    // ── Servers, Keychain Vault, TLS SPKI Pinning & LAN Discovery ───────────

    /// Lists all persisted server profiles with their policy flags as a JSON array.
    pub async fn servers_list() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let list = with_ctx(dirs, |ctx| async move {
            let servers = ctx.state.servers.read().await.clone();
            let policies = ctx.state.server_policies.read().await.clone();
            let local_url = ctx.local_server.status().await.url;
            let mapped: Vec<Value> = servers
                .into_iter()
                .map(|s| {
                    let pol = policies.get(&s.id);
                    let is_local = is_strict_loopback_url(&s.url)
                        || (local_url.as_deref() == Some(s.url.as_str())
                            && is_strict_loopback_url(&s.url));
                    serde_json::json!({
                        "id": s.id,
                        "name": s.name,
                        "origin": s.url,
                        "url": s.url,
                        "isLocal": is_local,
                        "pinnedSpkiSha256": s.pinned_cert_spki_sha256,
                        "hasToken": s.has_token,
                        "createdAt": s.created_at,
                        "allowLocalCli": pol.is_some_and(|p| p.local_capabilities.local_cli_agents),
                        "allowLocalLlm": pol.is_some_and(|p| p.local_capabilities.local_model_bridge),
                        "allowComputeNode": pol.is_some_and(|p| p.compute_enabled),
                    })
                })
                .collect();
            Ok(mapped)
        })
        .await?;
        to_json_string(&list)
    }

    /// Creates or updates a server profile and stores any provided `apiToken` in the OS Keychain.
    pub async fn servers_upsert(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let mut raw: Value = parse_json_arg(&req_json)?;
        let requested_allow_cli = raw.get("allowLocalCli").and_then(|v| v.as_bool());
        let requested_allow_llm = raw.get("allowLocalLlm").and_then(|v| v.as_bool());
        // Normalize `origin` -> `url` and `pinnedSpkiSha256` -> `pinnedCertSpkiSha256`.
        if let Some(obj) = raw.as_object_mut() {
            if !obj.contains_key("url")
                && let Some(origin) = obj.get("origin").cloned()
            {
                obj.insert("url".to_string(), origin);
            }
            if !obj.contains_key("pinnedCertSpkiSha256")
                && let Some(pin) = obj.get("pinnedSpkiSha256").cloned()
            {
                obj.insert("pinnedCertSpkiSha256".to_string(), pin);
            }
        }
        let add_req: edge_core::ipc::AddServerRequest =
            serde_json::from_value(raw).map_err(|e| js_err("INVALID_INPUT", e.to_string()))?;
        let val = with_ctx(dirs, move |ctx| async move {
            let profile = srv_svc::add_server(&ctx.state, add_req)
                .await
                .map_err(ServiceError::into_code_message)?;
            let url = profile.url.clone();
            let id = profile.id.clone();
            let is_local = is_strict_loopback_url(&url);

            if !id.is_empty() {
                let existing_pol = ctx.state.server_policies.read().await.get(&id).cloned();
                let should_update_caps = requested_allow_cli.is_some()
                    || requested_allow_llm.is_some()
                    || (is_local && existing_pol.is_none());
                if should_update_caps {
                    let mut caps = existing_pol
                        .as_ref()
                        .map(|p| p.local_capabilities)
                        .unwrap_or_else(|| {
                            if is_local {
                                default_local_desktop_capabilities()
                            } else {
                                LocalCapabilities::default()
                            }
                        });
                    if let Some(cli) = requested_allow_cli {
                        caps.local_cli_agents = cli;
                    }
                    if let Some(llm) = requested_allow_llm {
                        caps.local_model_bridge = llm;
                    }
                    cs_svc::set_capabilities(
                        &ctx.state,
                        SetCapabilitiesRequest {
                            server_id: Some(id.clone()),
                            local_capabilities: Some(caps),
                            ..SetCapabilitiesRequest::default()
                        },
                    )
                    .await
                    .map_err(ServiceError::into_code_message)?;
                    let _ = ctx.sync_allowed_roots_from_trust().await;
                }
            }

            let pol = ctx.state.server_policies.read().await.get(&id).cloned();
            Ok(serde_json::json!({
                "id": id,
                "name": profile.name,
                "origin": url,
                "url": profile.url,
                "isLocal": is_local,
                "pinnedSpkiSha256": profile.pinned_cert_spki_sha256,
                "hasToken": profile.has_token,
                "createdAt": profile.created_at,
                "allowLocalCli": pol.as_ref().is_some_and(|p| p.local_capabilities.local_cli_agents),
                "allowLocalLlm": pol.as_ref().is_some_and(|p| p.local_capabilities.local_model_bridge),
                "allowComputeNode": pol.as_ref().is_some_and(|p| p.compute_enabled),
            }))
        })
        .await?;
        to_json_string(&val)
    }

    /// Removes a server profile and purges its stored credential from the OS Keychain.
    pub async fn servers_delete(id: String) -> Result<bool, JsError> {
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            Ok(srv_svc::delete_server(&ctx.state, &id).await)
        })
        .await
    }

    /// Probes a remote or local FDBase server origin for reachability, version, capabilities,
    /// and public OIDC login providers (`oidcProviders: [{ slug, name }]`).
    pub async fn servers_probe(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let mut raw: Value = parse_json_arg(&req_json)?;
        let origin_str = raw
            .get("url")
            .or_else(|| raw.get("origin"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let explicit_pin = raw
            .get("pinnedCertSpkiSha256")
            .or_else(|| raw.get("pinnedSpkiSha256"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let req_server_id = raw
            .get("serverId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if let Some(obj) = raw.as_object_mut() {
            if !obj.contains_key("url")
                && let Some(origin) = obj.get("origin").cloned()
            {
                obj.insert("url".to_string(), origin);
            }
            if !obj.contains_key("pinnedCertSpkiSha256")
                && let Some(pin) = obj.get("pinnedSpkiSha256").cloned()
            {
                obj.insert("pinnedCertSpkiSha256".to_string(), pin);
            }
        }
        let probe_req: edge_core::ipc::ProbeServerRequest = serde_json::from_value(raw)
            .map_err(|e| js_err("INVALID_INPUT", format!("invalid probe request: {e}")))?;
        let val = with_ctx(dirs, move |ctx| async move {
            let res = to_json_val(&probe_svc::probe_server(&ctx.state, probe_req).await)?;
            let reachable = res
                .get("reachable")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let effective_origin = res
                .get("url")
                .and_then(|v| v.as_str())
                .unwrap_or(&origin_str)
                .to_string();
            let mut oidc_providers = normalize_oidc_providers_value(&res);
            if oidc_providers.is_empty() && reachable {
                let effective_pin = if explicit_pin.is_some() {
                    explicit_pin
                } else {
                    let servers = ctx.state.servers.read().await;
                    req_server_id
                        .as_deref()
                        .and_then(|sid| servers.iter().find(|s| s.id == sid))
                        .or_else(|| {
                            servers
                                .iter()
                                .find(|s| s.url.trim_end_matches('/') == effective_origin)
                        })
                        .and_then(|s| s.pinned_cert_spki_sha256.clone())
                };
                oidc_providers =
                    fetch_public_oidc_providers(&effective_origin, effective_pin.as_deref()).await;
            }
            Ok(build_probe_response_json(
                &res,
                &effective_origin,
                oidc_providers,
            ))
        })
        .await?;
        to_json_string(&val)
    }

    /// Inspects the remote TLS leaf certificate and returns its SPKI SHA-256 fingerprint JSON.
    pub async fn servers_inspect_cert(
        url: String,
        timeout_ms: Option<u64>,
    ) -> Result<String, JsError> {
        let req = edge_core::ipc::InspectCertRequest {
            url,
            timeout_ms: Some(timeout_ms.unwrap_or(5_000)),
        };
        let res = with_ctx(capture_nsh_dirs(), move |_| async move {
            srv_svc::inspect_cert(req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&res)
    }

    /// Previews a `fdb://pair` pairing code against a target server origin.
    pub async fn servers_preview_pair(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let req: edge_core::ipc::PreviewPairRequest = parse_json_arg(&req_json)?;
        let val = with_ctx(dirs, move |ctx| async move {
            Ok(probe_svc::preview_pair(&ctx.state, req).await)
        })
        .await?;
        to_json_string(&val)
    }

    /// Browses the local LAN via mDNS (`_fdbase._tcp.local.`) for FDBase servers.
    pub async fn servers_discover_lan(timeout_ms: Option<u64>) -> Result<String, JsError> {
        let ms = Some(timeout_ms.unwrap_or(1_500));
        let services = with_ctx(capture_nsh_dirs(), move |_| async move {
            Ok(srv_svc::discover_lan(ms).await)
        })
        .await?;
        to_json_string(&services)
    }

    /// Reads a secret from the OS Keychain / AES-256-GCM vault (`app:*`, `server:*`, `session:*`).
    pub async fn vault_get_secret(key: String) -> Result<Option<String>, JsError> {
        if !is_allowed_vault_key(&key) {
            return Err(js_err(
                "PERMISSION_DENIED",
                "vault key must use app:, server:, or session: prefix",
            ));
        }
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            get_secret_async(&ctx.state.credentials, &key)
                .await
                .map(|opt| opt.map(|z| z.as_str().to_string()))
                .map_err(|e| ("VAULT_ERROR".to_string(), e.to_string()))
        })
        .await
    }

    /// Stores a secret in the OS Keychain / AES-256-GCM vault (`app:*`, `server:*`, `session:*`).
    pub async fn vault_set_secret(key: String, value: String) -> Result<(), JsError> {
        if !is_allowed_vault_key(&key) {
            return Err(js_err(
                "PERMISSION_DENIED",
                "vault key must use app:, server:, or session: prefix",
            ));
        }
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            set_secret_async(&ctx.state.credentials, &key, &value)
                .await
                .map_err(|e| ("VAULT_ERROR".to_string(), e.to_string()))
        })
        .await
    }

    /// Deletes a secret from the OS Keychain / AES-256-GCM vault.
    pub async fn vault_delete_secret(key: String) -> Result<bool, JsError> {
        if !is_allowed_vault_key(&key) {
            return Err(js_err(
                "PERMISSION_DENIED",
                "vault key must use app:, server:, or session: prefix",
            ));
        }
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            delete_secret_async(&ctx.state.credentials, &key)
                .await
                .map_err(|e| ("VAULT_ERROR".to_string(), e.to_string()))
        })
        .await
    }

    /// Synchronously validates and classifies an untrusted `fdb://` deep link URI.
    pub fn validate_deep_link(uri: String) -> Result<String, JsError> {
        match classify_fdb_deep_link(&uri) {
            Ok(classified) => {
                let (kind, route) = match &classified {
                    ClassifiedDeepLink::Pair { pair } => ("pair", pair.origin.clone()),
                    ClassifiedDeepLink::AuthCallback { auth_callback } => {
                        ("auth-callback", auth_callback.origin.clone())
                    }
                    ClassifiedDeepLink::Resource { resource } => {
                        ("resource", resource.route_path.clone())
                    }
                };
                to_json_string(&serde_json::json!({
                    "valid": true,
                    "kind": kind,
                    "route": route,
                    "parsed": classified,
                }))
            }
            Err(err) => to_json_string(&serde_json::json!({
                "valid": false,
                "errorCode": err.code,
                "error": err.message,
            })),
        }
    }

    // ── OIDC Loopback PKCE (S256) ───────────────────────────────────────────

    /// Starts an ephemeral `127.0.0.1:0` OIDC PKCE loopback listener and returns the browser login URL JSON.
    pub async fn oidc_start(
        server_id: String,
        provider_slug: String,
        timeout_ms: Option<u64>,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            ctx.oidc
                .start_login(ctx.state.clone(), server_id, provider_slug, timeout_ms)
                .await
                .map_err(|(c, m)| (c.to_string(), m))
        })
        .await?;
        to_json_string(&res)
    }

    /// Completes an active OIDC flow using an `origin` and `code` from a `fdb://auth-callback` deep link.
    pub async fn oidc_complete_callback(origin: String, code: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            Ok(ctx
                .oidc
                .handle_deep_link_callback(ctx.state.clone(), &origin, &code)
                .await)
        })
        .await?;
        to_json_string(&res)
    }

    /// Redeems a manually pasted OIDC authorization code for the given `server_id`.
    pub async fn oidc_redeem_manual(server_id: String, code: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            Ok(ctx
                .oidc
                .redeem_manual_code(ctx.state.clone(), &server_id, &code)
                .await)
        })
        .await?;
        to_json_string(&res)
    }

    /// Cancels an active OIDC loopback login flow (optionally scoped to `server_id`).
    pub async fn oidc_cancel(server_id: Option<String>) -> Result<bool, JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            Ok(ctx.oidc.cancel(server_id.as_deref()).await)
        })
        .await
    }

    // ── Folder Trust & `cap-std` Capability-Hardened Workspace I/O ──────────

    /// Lists all persisted trusted workspace directories as a JSON array.
    pub async fn trust_list() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let list = with_ctx(dirs, |ctx| async move {
            let entries = ctx.state.folder_trust.list();
            let mapped: Vec<Value> = entries
                .into_iter()
                .map(|e| {
                    serde_json::json!({
                        "path": e.canonical_path.to_string_lossy(),
                        "level": e.trust_level,
                        "label": e.label,
                        "addedAt": e.granted_at,
                    })
                })
                .collect();
            Ok(mapped)
        })
        .await?;
        to_json_string(&list)
    }

    /// Grants folder trust (`read_only` | `standard` | `full_agent`) for a workspace path
    /// and immediately re-synchronizes `LocalTaskExecutor` `allowed_roots`.
    pub async fn trust_grant(
        path: String,
        level: String,
        label: Option<String>,
    ) -> Result<String, JsError> {
        let parsed_level = parse_trust_level(&level)?;
        let dirs = capture_nsh_dirs();
        let entry = with_ctx(dirs, move |ctx| async move {
            let e = ctx
                .state
                .folder_trust
                .grant(&path, parsed_level, label, "user")
                .map_err(|err| ("TRUST_DENIED".to_string(), err.to_string()))?;
            ctx.workspace_caps
                .sync_with_trust_store(&ctx.state.folder_trust);
            ctx.sync_allowed_roots_from_trust().await?;
            Ok(serde_json::json!({
                "path": e.canonical_path.to_string_lossy(),
                "level": e.trust_level,
                "label": e.label,
                "addedAt": e.granted_at,
            }))
        })
        .await?;
        to_json_string(&entry)
    }

    /// Revokes persisted folder trust for `path` and re-synchronizes `LocalTaskExecutor`
    /// `allowed_roots`.
    pub async fn trust_revoke(path: String) -> Result<bool, JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            let removed = ctx
                .state
                .folder_trust
                .revoke(&path)
                .map_err(|e| ("TRUST_ERROR".to_string(), e.to_string()))?;
            ctx.workspace_caps
                .sync_with_trust_store(&ctx.state.folder_trust);
            ctx.sync_allowed_roots_from_trust().await?;
            Ok(removed)
        })
        .await
    }

    /// Checks whether `path` satisfies the required folder trust level (`read_only` by default).
    pub async fn trust_check(
        path: String,
        required_level: Option<String>,
    ) -> Result<String, JsError> {
        let req = match required_level.as_deref() {
            Some(l) if !l.trim().is_empty() => parse_trust_level(l)?,
            _ => FolderTrustLevel::ReadOnly,
        };
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            match ctx.state.folder_trust.check_access(&path, req) {
                Ok(entry) => Ok(serde_json::json!({
                    "trusted": true,
                    "path": entry.canonical_path.to_string_lossy(),
                    "level": entry.trust_level,
                    "label": entry.label,
                })),
                Err(err) => Ok(serde_json::json!({
                    "trusted": false,
                    "error": err.to_string(),
                })),
            }
        })
        .await?;
        to_json_string(&res)
    }

    /// Opens an explicit `cap-std` directory descriptor handle for a trusted workspace root.
    pub async fn workspace_open(root_path: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let info = with_ctx(dirs, move |ctx| async move {
            ctx.workspace_caps
                .open(&ctx.state.folder_trust, &root_path)
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&info)
    }

    /// Closes an open `cap-std` workspace handle, releasing its OS directory descriptor.
    pub async fn workspace_close(handle_id: String) -> Result<bool, JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            ctx.workspace_caps
                .close(&handle_id)
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await
    }

    /// Lists entries inside a trusted workspace root or `ws-*` handle via `cap-std`.
    pub async fn workspace_list_dir(
        root_path: String,
        rel_path: Option<String>,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let list = with_ctx(dirs, move |ctx| async move {
            let handle = ctx
                .workspace_caps
                .resolve_handle(&ctx.state.folder_trust, &root_path)
                .map_err(|e| (e.code.to_string(), e.message))?;
            ctx.workspace_caps
                .list_dir(&ctx.state.folder_trust, &handle, rel_path.as_deref())
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&list)
    }

    /// Reads a file inside a trusted workspace root or `ws-*` handle via `cap-std`.
    pub async fn workspace_read_file(
        root_path: String,
        rel_path: String,
        max_bytes: Option<u64>,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            let handle = ctx
                .workspace_caps
                .resolve_handle(&ctx.state.folder_trust, &root_path)
                .map_err(|e| (e.code.to_string(), e.message))?;
            ctx.workspace_caps
                .read_file(
                    &ctx.state.folder_trust,
                    &handle,
                    &rel_path,
                    max_bytes.map(|n| n as usize),
                )
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Writes UTF-8 file content inside a trusted (`standard`/`full_agent`) workspace via `cap-std`.
    pub async fn workspace_write_file(
        root_path: String,
        rel_path: String,
        content: String,
    ) -> Result<(), JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            let handle = ctx
                .workspace_caps
                .resolve_handle(&ctx.state.folder_trust, &root_path)
                .map_err(|e| (e.code.to_string(), e.message))?;
            ctx.workspace_caps
                .write_file(&ctx.state.folder_trust, &handle, &rel_path, &content, false)
                .map(|_| ())
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await
    }

    // ── Agent Harness, Runs, Fallback & Usage Limits ────────────────────────

    /// Lists persisted workspace-level tool/command allowlist rules (`ZC-12`), optionally filtered
    /// by `workspace_path`.
    pub async fn trust_permission_rules_list(
        workspace_path: Option<String>,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let rules = with_ctx(dirs, move |ctx| async move {
            Ok(wt_svc::list_permission_rules(
                &ctx.state,
                workspace_path.as_deref(),
            ))
        })
        .await?;
        to_json_string(&rules)
    }

    /// Adds a persisted workspace-level tool or safe shell command prefix allowlist rule (`ZC-12`)
    /// (`{ workspacePath, kind: "tool" | "shell_prefix" | "mcp_tool", pattern, note? }`).
    pub async fn trust_permission_rules_add(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let req: wt_svc::AddPermissionRuleRequest = parse_json_arg(&req_json)?;
        let rule = with_ctx(dirs, move |ctx| async move {
            wt_svc::add_permission_rule(&ctx.state, req).map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&rule)
    }

    /// Removes a persisted workspace-level permission allowlist rule by ID (`ZC-12`).
    pub async fn trust_permission_rules_remove(rule_id: String) -> Result<bool, JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            wt_svc::remove_permission_rule(&ctx.state, &rule_id)
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Inspects the single-source-of-truth effective runtime configuration (`EffectiveRuntimeSnapshot`)
    /// for a local harness run without spawning a process (`ZC-32`). Returns redacted applied env,
    /// explicitly blocked env keys, mounted MCP servers, MemoryHub bridge status, permission mode,
    /// sandbox roots, `configEpoch`, and three-tier hot-reload `effectScopes`.
    pub async fn harness_inspect_effective_runtime(req_json: String) -> Result<String, JsError> {
        let raw: Value = parse_json_arg(&req_json)?;
        let snap = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            let default_sid = resolve_default_server_id(&ctx).await;
            let req: StartLocalRunRequest =
                serde_json::from_value(prepare_run_start_payload(raw, &default_sid))
                    .map_err(|e| ("INVALID_INPUT".to_string(), format!("invalid request: {e}")))?;
            run_svc::inspect_effective_runtime(&ctx.state, &req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&snap)
    }

    /// Returns SemVer floor diagnostics, Claude BYOK vs OAuth distinction, copyable remediation
    /// commands, and own-memory isolation descriptors for local CLI/ACP harnesses (`ZC-23`).
    pub async fn harness_diagnostics(force_refresh: Option<bool>) -> Result<String, JsError> {
        let force = force_refresh.unwrap_or(false);
        let val = with_ctx(capture_nsh_dirs(), move |_| async move {
            Ok(hm_svc::harness_diagnostics(force).await)
        })
        .await?;
        to_json_string(&val)
    }

    /// Returns the persisted trusted local HTTP proxy, `NO_PROXY`, and custom CA bundle config (`ZC-23`).
    pub async fn network_proxy_get() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, |ctx| async move {
            Ok(desk_svc::network_proxy_get(&ctx.state))
        })
        .await?;
        to_json_string(&val)
    }

    /// Validates, persists (`0600`), and activates trusted HTTP proxy / `NO_PROXY` / custom CA
    /// settings, bumping `configEpoch` and broadcasting `runtime_config_changed` (`ZC-23`/`ZC-32`).
    pub async fn network_proxy_set(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let req: edge_core::tls::TrustedNetworkProxyConfig = parse_json_arg(&req_json)?;
        let val = with_ctx(dirs, move |ctx| async move {
            desk_svc::network_proxy_set(&ctx.state, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&val)
    }

    /// Runs a Dry-Run local import conflict probe over local Ollama/LM Studio servers and
    /// redacted environment variable previews without exposing full secrets (`ZC-28`).
    pub async fn discovery_import_probe(req_json: Option<String>) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let req: edge_core::discovery::LocalImportDryRunRequest =
            match req_json.as_deref().map(str::trim) {
                Some(s) if !s.is_empty() => parse_json_arg(s)?,
                _ => Default::default(),
            };
        let res = with_ctx(dirs, move |_| async move {
            Ok(desk_svc::import_probe(&req).await)
        })
        .await?;
        to_json_string(&res)
    }

    /// Lists disk-spooled ZeroClaw background shell tasks (`ZC-28`).
    pub async fn background_shell_list() -> Result<String, JsError> {
        let tasks = with_ctx(capture_nsh_dirs(), |_| async move {
            Ok(hm_svc::background_shells_list())
        })
        .await?;
        to_json_string(&tasks)
    }

    /// Performs a bounded 8 KiB read-only tail read of a disk-spooled background shell log (`ZC-28`).
    pub async fn background_shell_tail(
        task_id: String,
        max_bytes: Option<u32>,
    ) -> Result<String, JsError> {
        let tail = with_ctx(capture_nsh_dirs(), move |_| async move {
            hm_svc::background_shell_tail(task_id, max_bytes.map(|n| n as usize))
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&tail)
    }

    /// Cancels a running disk-spooled background shell task (`ZC-28`).
    pub async fn background_shell_cancel(task_id: String) -> Result<bool, JsError> {
        with_ctx(capture_nsh_dirs(), move |_| async move {
            hm_svc::background_shell_cancel(&task_id)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Returns the unified discovered local CLI/ACP harness agent registry as a JSON array.
    pub async fn harness_registry() -> Result<String, JsError> {
        let val = with_ctx(capture_nsh_dirs(), |ctx| async move {
            let snap = hm_svc::harness_registry(&ctx.state)
                .await
                .map_err(ServiceError::into_code_message)?;
            Ok(snap
                .get("agents")
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new())))
        })
        .await?;
        to_json_string(&val)
    }

    /// Registers or updates a custom ACP harness agent in the local registry.
    pub async fn harness_upsert_agent(req_json: String) -> Result<String, JsError> {
        let req: edge_core::harness::acp_registry::UpsertCustomHarnessRequest =
            parse_json_arg(&req_json)?;
        let agent = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            hm_svc::upsert_harness_agent(&ctx.state, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&agent)
    }

    /// Removes a custom ACP harness agent by ID.
    pub async fn harness_remove_agent(id: String) -> Result<bool, JsError> {
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            hm_svc::delete_harness_agent(&ctx.state, id)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Starts a local agent harness run and emits streaming `local_run_event` frames on `onEvent`.
    /// Accepts optional `serverId` (defaulting safely to the active or `"local"` server while
    /// preserving `edge-core`'s non-loopback `http://` `INSECURE_ORIGIN` guardrail).
    pub async fn run_start(req_json: String) -> Result<String, JsError> {
        let raw: Value = parse_json_arg(&req_json)?;
        let val = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            let default_sid = resolve_default_server_id(&ctx).await;
            let req: StartLocalRunRequest =
                serde_json::from_value(prepare_run_start_payload(raw, &default_sid))
                    .map_err(|e| ("INVALID_INPUT".to_string(), format!("invalid request: {e}")))?;
            run_svc::start_local_run(&ctx.state, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&val)
    }

    /// Steers an in-flight local harness run with a follow-up prompt.
    pub async fn run_steer(
        run_id: String,
        prompt: String,
        mode: Option<String>,
    ) -> Result<(), JsError> {
        let req = SteerLocalRunRequest {
            prompt,
            mode: Some(mode.unwrap_or_else(|| "steer".to_string())),
            server_id: None,
        };
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            run_svc::steer_local_run(&ctx.state, &run_id, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Cancels an active local harness run.
    pub async fn run_cancel(run_id: String, reason: Option<String>) -> Result<(), JsError> {
        let req = CancelLocalRunRequest {
            reason: Some(reason.unwrap_or_else(|| "user_cancelled".to_string())),
            server_id: None,
        };
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            run_svc::cancel_local_run(&ctx.state, &run_id, Some(req))
                .await
                .map(|_| ())
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Resolves an inline HITL permission prompt (`approve_once` | `allow_session` | `allow_workspace` | `deny`)
    /// with optional denial feedback `reason`/`note` injected into the next turn context (`ZC-12`).
    pub async fn run_respond_permission(req_json: String) -> Result<(), JsError> {
        let mut raw: Value = parse_json_arg(&req_json)?;
        let run_id = raw
            .get("runId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| js_err("INVALID_INPUT", "missing runId"))?
            .to_string();
        if let Some(obj) = raw.as_object_mut()
            && let Some(dec) = obj.get("decision").and_then(|v| v.as_str())
        {
            let normalized = match dec {
                "approve_once" => "allow_once",
                "allow_workspace" => "allow_workspace",
                "allow_session" => "allow_session",
                other => other,
            };
            obj.insert(
                "decision".to_string(),
                Value::String(normalized.to_string()),
            );
        }
        let req: RespondLocalPermissionRequest = serde_json::from_value(raw)
            .map_err(|e| js_err("INVALID_INPUT", format!("invalid permission request: {e}")))?;
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            run_svc::respond_local_permission(&ctx.state, &run_id, req)
                .await
                .map(|_| ())
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Clears cooldown/unhealthy status on a specific fallback router profile (`ZC-22`).
    pub async fn fallback_clear_health(profile_id: String) -> Result<bool, JsError> {
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            fb_svc::clear_fallback_health(&ctx.state, &profile_id)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Returns the configured model/harness fallback router profiles normalized to flat camelCase
    /// (`{ id, name, label, provider, engine, model, billingMode, priority, enabled, healthy,
    /// isAvailable, healthState, cooldownUntil, cooldownRemainingSecs, healthReason }`).
    pub async fn fallback_status() -> Result<String, JsError> {
        let snap = with_ctx(capture_nsh_dirs(), |ctx| async move {
            Ok(fb_svc::get_fallback_status(&ctx.state).await)
        })
        .await?;
        let raw =
            serde_json::to_value(&snap).map_err(|e| js_err("INTERNAL_ERROR", e.to_string()))?;
        let normalized: Vec<Value> = raw
            .get("profiles")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().map(normalize_fallback_profile).collect())
            .unwrap_or_default();
        to_json_string(&Value::Array(normalized))
    }

    /// Updates fallback router profile list (accepts camelCase or snake_case profile entries)
    /// and returns `{ profiles, primaryProfileId }` with normalized profile snapshots.
    pub async fn fallback_set_profiles(profiles_json: String) -> Result<String, JsError> {
        let prepared = prepare_fallback_profiles_input(parse_json_arg(&profiles_json)?);
        let req: fb_svc::SetFallbackProfilesRequest =
            serde_json::from_value(serde_json::json!({ "profiles": prepared }))
                .map_err(|e| js_err("INVALID_INPUT", e.to_string()))?;
        let snap = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            fb_svc::set_fallback_profiles(&ctx.state, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        let raw =
            serde_json::to_value(&snap).map_err(|e| js_err("INTERNAL_ERROR", e.to_string()))?;
        let normalized: Vec<Value> = raw
            .get("profiles")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().map(normalize_fallback_profile).collect())
            .unwrap_or_default();
        to_json_string(&serde_json::json!({
            "profiles": normalized,
            "primaryProfileId": snap.primary_profile_id,
        }))
    }

    /// Returns aggregated local CLI/LLM usage limits and ledger snapshot with top-level
    /// `usedTokens`, `limitTokens`, `windowLabel`, `utilizationPct`, `resetAt` alongside full
    /// `ProviderUsageSnapshot` fields (`windows`, totals, `source`, `stale`).
    pub async fn usage_limits() -> Result<String, JsError> {
        let providers = with_ctx(capture_nsh_dirs(), |ctx| async move {
            fb_svc::get_usage_limits(&ctx.state)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        let raw = serde_json::to_value(&providers)
            .map_err(|e| js_err("INTERNAL_ERROR", e.to_string()))?;
        let list = raw
            .as_array()
            .map(|arr| arr.iter().map(normalize_usage_limit).collect())
            .unwrap_or_default();
        to_json_string(&Value::Array(list))
    }

    /// Records a token usage ledger entry.
    pub async fn usage_record(record_json: String) -> Result<(), JsError> {
        let req: fb_svc::RecordUsageRequest = parse_json_arg(&record_json)?;
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            fb_svc::record_usage(&ctx.state, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    // ── PTY & Agent Shim ────────────────────────────────────────────────────

    /// Spawns a real native interactive PTY session (`openpty`/`setsid`/`TIOCSWINSZ`) and streams
    /// live UTF-8 `pty.output` and `pty.exit` events over `onEvent`.
    pub async fn pty_spawn(cfg_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let raw: Value = parse_json_arg(&cfg_json)?;
        let val = with_ctx(dirs, move |ctx| async move {
            let requested_cwd = raw
                .get("cwd")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != ".");
            let cwd_path = match requested_cwd {
                Some(p) => PathBuf::from(p),
                None => ctx
                    .state
                    .folder_trust
                    .list()
                    .into_iter()
                    .find(|e| e.trust_level >= FolderTrustLevel::Standard)
                    .map(|e| e.canonical_path)
                    .or_else(|| std::env::current_dir().ok())
                    .unwrap_or_else(|| PathBuf::from(".")),
            };
            let command = raw
                .get("command")
                .or_else(|| raw.get("shell"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let args: Vec<String> = raw
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(ToString::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let cols = raw
                .get("cols")
                .and_then(|v| v.as_u64())
                .and_then(|n| u16::try_from(n).ok())
                .unwrap_or(100);
            let rows = raw
                .get("rows")
                .and_then(|v| v.as_u64())
                .and_then(|n| u16::try_from(n).ok())
                .unwrap_or(24);
            let env: HashMap<String, String> = raw
                .get("env")
                .and_then(|v| v.as_object())
                .map(|obj| {
                    obj.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            let config = PtySpawnConfig {
                session_id: raw
                    .get("sessionId")
                    .or_else(|| raw.get("session_id"))
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                cwd: cwd_path,
                command,
                args,
                cols,
                rows,
                env,
                worktree_id: raw
                    .get("worktreeId")
                    .or_else(|| raw.get("worktree_id"))
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
            };

            let pty_mgr = ctx.state.pty_manager.clone();
            let trust = ctx.state.folder_trust.clone();
            let info = tokio::task::spawn_blocking(move || pty_mgr.spawn(config, &trust))
                .await
                .map_err(|e| ("PTY_SPAWN_FAILED".to_string(), e.to_string()))?
                .map_err(|e| ("PTY_SPAWN_FAILED".to_string(), e.to_string()))?;

            // Bridge live PTY output and exit events directly onto the unified EdgeEvent bus.
            if let Ok(mut rx) = ctx.state.pty_manager.subscribe(&info.session_id) {
                let state = ctx.state.clone();
                let sid = info.session_id.clone();
                let tok = ctx.state.shutdown.token();
                tokio::spawn(async move {
                    loop {
                        tokio::select! {
                            _ = tok.cancelled() => break,
                            item = rx.recv() => {
                                match item {
                                    Ok(PtyEvent::Output { data_b64, seq }) => {
                                        let decoded = BASE64
                                            .decode(&data_b64)
                                            .map(|b| String::from_utf8_lossy(&b).into_owned())
                                            .unwrap_or_default();
                                        state.emit_event(
                                            "pty.output",
                                            serde_json::json!({
                                                "sessionId": sid,
                                                "data": decoded,
                                                "dataB64": data_b64,
                                                "seq": seq,
                                            }),
                                        );
                                    }
                                    Ok(PtyEvent::Exited { exit_code }) => {
                                        state.emit_event(
                                            "pty.exit",
                                            serde_json::json!({
                                                "sessionId": sid,
                                                "exitCode": exit_code,
                                            }),
                                        );
                                        break;
                                    }
                                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                                }
                            }
                        }
                    }
                });
            }

            Ok(serde_json::json!({
                "sessionId": info.session_id,
                "cwd": info.cwd.to_string_lossy(),
                "command": info.command,
                "cols": info.cols,
                "rows": info.rows,
                "pid": info.pid,
                "alive": info.alive,
            }))
        })
        .await?;
        to_json_string(&val)
    }

    /// Lists active native PTY sessions.
    pub async fn pty_list() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, |ctx| async move {
            let list: Vec<Value> = ctx
                .state
                .pty_manager
                .list_sessions()
                .into_iter()
                .map(|s| {
                    serde_json::json!({
                        "sessionId": s.session_id,
                        "cwd": s.cwd.to_string_lossy(),
                        "command": s.command,
                        "cols": s.cols,
                        "rows": s.rows,
                        "pid": s.pid,
                        "alive": s.alive,
                    })
                })
                .collect();
            Ok(list)
        })
        .await?;
        to_json_string(&val)
    }

    /// Writes UTF-8 input bytes directly into an active PTY session.
    pub async fn pty_write(session_id: String, data: String) -> Result<(), JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            ctx.state
                .pty_manager
                .write_input(&session_id, data.as_bytes())
                .map_err(|e| ("PTY_ERROR".to_string(), e.to_string()))
        })
        .await
    }

    /// Resizes an active PTY session (`cols`, `rows`).
    pub async fn pty_resize(session_id: String, cols: u32, rows: u32) -> Result<(), JsError> {
        let dirs = capture_nsh_dirs();
        let c = u16::try_from(cols.clamp(1, u16::MAX as u32)).unwrap_or(80);
        let r = u16::try_from(rows.clamp(1, u16::MAX as u32)).unwrap_or(24);
        with_ctx(dirs, move |ctx| async move {
            ctx.state
                .pty_manager
                .resize(&session_id, c, r)
                .map_err(|e| ("PTY_ERROR".to_string(), e.to_string()))
        })
        .await
    }

    /// Closes an active PTY session and reaps its entire process group cleanly.
    pub async fn pty_close(session_id: String) -> Result<(), JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            let pty_mgr = ctx.state.pty_manager.clone();
            tokio::task::spawn_blocking(move || pty_mgr.close(&session_id))
                .await
                .map_err(|e| ("PTY_ERROR".to_string(), e.to_string()))?
                .map(|_| ())
                .map_err(|e| ("PTY_ERROR".to_string(), e.to_string()))
        })
        .await
    }

    /// Alias for [`Edge::pty_close`]: terminates and reaps an active PTY session by ID.
    pub async fn pty_kill(session_id: String) -> Result<(), JsError> {
        Self::pty_close(session_id).await
    }

    /// Lists active supervised agent shim sessions.
    pub async fn shim_list() -> Result<String, JsError> {
        let sessions = with_ctx(capture_nsh_dirs(), |ctx| async move {
            Ok(shim_svc::shim_list_sessions(&ctx.state))
        })
        .await?;
        to_json_string(&sessions)
    }

    /// Resolves a HITL prompt on a supervised agent shim session.
    pub async fn shim_resolve_hitl(
        session_id: String,
        request_id: String,
        decision: String,
    ) -> Result<(), JsError> {
        let req = shim_svc::ShimResolveHitlRequest {
            request_id,
            decision,
        };
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            shim_svc::shim_resolve_hitl(&ctx.state, &session_id, req)
                .map(|_| ())
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Sends a POSIX/Windows termination signal (`SIGINT` | `SIGTERM` | `SIGKILL`) to a shim session.
    pub async fn shim_signal(session_id: String, signal: String) -> Result<(), JsError> {
        let sig: edge_core::agent_shim::ShimSignalKind =
            serde_json::from_value(Value::String(signal))
                .map_err(|e| js_err("INVALID_INPUT", format!("invalid signal: {e}")))?;
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            shim_svc::shim_signal(&ctx.state, &session_id, sig)
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    // ── Git Status / Diff / Log / Branches & Worktrees ──────────────────────

    /// Returns real working-tree Git status (branch, ahead/behind, staged/unstaged/untracked)
    /// for a trusted workspace repository.
    pub async fn git_status(repo_root: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_status(&ctx.state.folder_trust, &repo_root)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Computes a bounded unified diff (`{ patch, stats, truncated }`) for `<DiffView>` on a
    /// trusted Git repository (`optsJson`: `{ path?, staged?, baseRef?, maxBytes? }`).
    pub async fn git_diff(repo_root: String, opts_json: Option<String>) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let opts: GitDiffOptions = match opts_json.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => parse_json_arg(s)?,
            _ => GitDiffOptions::default(),
        };
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_diff(&ctx.state.folder_trust, &repo_root, opts)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Returns recent Git commits for a trusted workspace repository.
    pub async fn git_log(repo_root: String, limit: Option<u32>) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_log(&ctx.state.folder_trust, &repo_root, limit)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Lists local branches and active branch for a trusted workspace repository.
    pub async fn git_branches(repo_root: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_branches(&ctx.state.folder_trust, &repo_root)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Stages specific relative file paths (JSON string array) or all working-tree changes
    /// inside a trusted (`standard`+) Git repository (`ZC-19`).
    pub async fn git_stage(
        repo_root: String,
        paths_json: Option<String>,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let paths: Option<Vec<String>> = match paths_json.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => Some(parse_json_arg(s)?),
            _ => None,
        };
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_stage(&ctx.state.folder_trust, &repo_root, paths)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Unstages specific relative file paths (JSON string array) or all staged changes inside
    /// a trusted (`standard`+) Git repository (`ZC-19`).
    pub async fn git_unstage(
        repo_root: String,
        paths_json: Option<String>,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let paths: Option<Vec<String>> = match paths_json.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => Some(parse_json_arg(s)?),
            _ => None,
        };
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_unstage(&ctx.state.folder_trust, &repo_root, paths)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Discards unstaged changes (and optionally confirmed untracked files) in a trusted
    /// (`standard`+) Git repository (`reqJson`: `{ paths?: string[], includeUntracked?: boolean }`) (`ZC-19`).
    pub async fn git_discard(
        repo_root: String,
        req_json: Option<String>,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let opts: GitDiscardOptions = match req_json.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => parse_json_arg(s)?,
            _ => GitDiscardOptions::default(),
        };
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_discard(&ctx.state.folder_trust, &repo_root, opts)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Commits staged changes in a trusted (`standard`+) Git repository (`ZC-19`).
    pub async fn git_commit(repo_root: String, message: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_commit(&ctx.state.folder_trust, &repo_root, &message)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Creates a non-destructive Turn-level workspace checkpoint snapshot without mutating
    /// git history (`reqJson`: `{ label?: string, paths?: string[] }`) (`ZC-18`/`ZC-19`).
    pub async fn git_checkpoint_create(
        repo_root: String,
        req_json: Option<String>,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let opts: GitCheckpointCreateOptions = match req_json.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => parse_json_arg(s)?,
            _ => GitCheckpointCreateOptions::default(),
        };
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_checkpoint_create(&ctx.state.folder_trust, &repo_root, opts)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Previews (`dryRun: true`) or rolls back a Turn-level workspace checkpoint while checking
    /// for `HEAD` drift and external manual file edits (`ZC-18`/`ZC-19`).
    pub async fn git_checkpoint_rollback(
        repo_root: String,
        req_json: String,
    ) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let req: GitCheckpointRollbackRequest = parse_json_arg(&req_json)?;
        let res = with_ctx(dirs, move |ctx| async move {
            crate::git_ops::git_checkpoint_rollback(&ctx.state.folder_trust, &repo_root, req)
                .await
                .map_err(|e| (e.code.to_string(), e.message))
        })
        .await?;
        to_json_string(&res)
    }

    /// Audits managed and orphan leftover worktrees under `repo_root` with recursive disk byte
    /// usage statistics (`ZC-24`).
    pub async fn worktree_audit(repo_root: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let report = with_ctx(dirs, move |ctx| async move {
            wt_svc::audit_worktrees(&ctx.state, &repo_root)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&report)
    }

    /// Prunes stale git worktree metadata and cleans unregistered orphan leftover worktree
    /// directories while skipping any worktree held by active runs or PTYs (`ZC-24`).
    pub async fn worktree_cleanup_orphans(repo_root: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            wt_svc::cleanup_orphan_worktrees(&ctx.state, &repo_root)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&res)
    }

    /// Lists isolated agent Git worktrees for `repo_root`.
    pub async fn worktree_list(repo_root: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let list = with_ctx(dirs, move |ctx| async move {
            wt_svc::list_worktrees(&ctx.state, &repo_root)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&list)
    }

    /// Creates a new isolated Git worktree thread (`{ repoRoot, threadId, baseRef? | baseBranch? }`).
    pub async fn worktree_create(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let raw: Value = parse_json_arg(&req_json)?;
        let req: wt_svc::WorktreeCreateRequest =
            serde_json::from_value(prepare_worktree_create_payload(raw))
                .map_err(|e| js_err("INVALID_INPUT", format!("invalid worktree request: {e}")))?;
        let outcome = with_ctx(dirs, move |ctx| async move {
            wt_svc::create_worktree(&ctx.state, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&outcome)
    }

    /// Computes unified diff patch & stats for an agent worktree thread.
    pub async fn worktree_diff(repo_root: String, thread_id: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, move |ctx| async move {
            let diff = wt_svc::diff_worktree(&ctx.state, &repo_root, &thread_id)
                .await
                .map_err(ServiceError::into_code_message)?;
            Ok(normalize_worktree_diff(&to_json_val(&diff)?))
        })
        .await?;
        to_json_string(&val)
    }

    /// Cleans up and removes an isolated agent Git worktree.
    pub async fn worktree_cleanup(req_json: String) -> Result<(), JsError> {
        let dirs = capture_nsh_dirs();
        let req: wt_svc::WorktreeCleanupRequest = parse_json_arg(&req_json)?;
        with_ctx(dirs, move |ctx| async move {
            wt_svc::cleanup_worktree(&ctx.state, req)
                .await
                .map(|_| ())
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    // ── Compute Node & SSH Nodes ────────────────────────────────────────────

    /// Returns the compute node binding, connection, and capability status for `server_id`.
    pub async fn node_status(server_id: Option<String>) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, move |ctx| async move {
            Ok(build_compute_node_status(&ctx, server_id.as_deref()).await)
        })
        .await?;
        to_json_string(&val)
    }

    /// Enables or disables the outbound reverse-WS compute node daemon for `server_id`.
    pub async fn node_set_enabled(
        enabled: bool,
        server_id: Option<String>,
    ) -> Result<String, JsError> {
        let val = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            cs_svc::set_node_enabled(&ctx.state, server_id.clone(), enabled)
                .await
                .map_err(ServiceError::into_code_message)?;
            Ok(build_compute_node_status(&ctx, server_id.as_deref()).await)
        })
        .await?;
        to_json_string(&val)
    }

    /// Binds this device as a compute node for a server (`{ serverId, slug|nodeName, nodeToken,
    /// serverUrl?, pinnedCertSpkiSha256?, capabilities?, localCapabilities? }`).
    /// Rejects missing or empty `nodeToken` with `INVALID_INPUT` instead of injecting an empty string.
    pub async fn node_bind(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let mut raw: Value = parse_json_arg(&req_json)?;
        let sid = raw
            .get("serverId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .ok_or_else(|| {
                js_err(
                    "INVALID_INPUT",
                    "serverId is required to bind a compute node",
                )
            })?;
        let token = raw
            .get("nodeToken")
            .or_else(|| raw.get("token"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .ok_or_else(|| {
                js_err(
                    "INVALID_INPUT",
                    "nodeToken is required to bind a compute node",
                )
            })?;
        let cap_input = raw.clone();
        if let Some(obj) = raw.as_object_mut() {
            if !obj.contains_key("slug")
                && let Some(nn) = obj.get("nodeName").cloned()
            {
                obj.insert("slug".to_string(), nn);
            }
            obj.insert("serverId".to_string(), Value::String(sid.clone()));
            obj.insert("nodeToken".to_string(), Value::String(token));
        }
        let bind_req: BindNodeRequest = serde_json::from_value(raw)
            .map_err(|e| js_err("INVALID_INPUT", format!("invalid node bind request: {e}")))?;
        let val = with_ctx(dirs, move |ctx| async move {
            cs_svc::bind_node(&ctx.state, bind_req)
                .await
                .map_err(ServiceError::into_code_message)?;
            let existing_caps = ctx
                .state
                .server_policies
                .read()
                .await
                .get(&sid)
                .map(|p| p.local_capabilities)
                .unwrap_or_default();
            if let Some(caps) = parse_local_capabilities_from_json(&cap_input, existing_caps) {
                cs_svc::set_capabilities(
                    &ctx.state,
                    SetCapabilitiesRequest {
                        server_id: Some(sid.clone()),
                        local_capabilities: Some(caps),
                        ..SetCapabilitiesRequest::default()
                    },
                )
                .await
                .map_err(ServiceError::into_code_message)?;
            }
            Ok(build_compute_node_status(&ctx, Some(&sid)).await)
        })
        .await?;
        to_json_string(&val)
    }

    /// Updates and persists compute-node local capabilities for `serverId` (or global desktop
    /// capabilities when omitted) and returns the updated `ComputeNodeStatus` JSON.
    pub async fn node_set_capabilities(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let raw: Value = parse_json_arg(&req_json)?;
        let sid = raw
            .get("serverId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let val = with_ctx(dirs, move |ctx| async move {
            let base = if let Some(ref s) = sid {
                ctx.state
                    .server_policies
                    .read()
                    .await
                    .get(s)
                    .map(|p| p.local_capabilities)
                    .unwrap_or_default()
            } else {
                *ctx.state.local_capabilities.read().await
            };
            let caps = parse_local_capabilities_from_json(&raw, base).ok_or_else(|| {
                (
                    "INVALID_INPUT".to_string(),
                    "capabilities or localCapabilities is required".to_string(),
                )
            })?;
            cs_svc::set_capabilities(
                &ctx.state,
                SetCapabilitiesRequest {
                    server_id: sid.clone(),
                    local_capabilities: Some(caps),
                    ..SetCapabilitiesRequest::default()
                },
            )
            .await
            .map_err(ServiceError::into_code_message)?;
            Ok(build_compute_node_status(&ctx, sid.as_deref()).await)
        })
        .await?;
        to_json_string(&val)
    }

    /// Discovers local CLI agents, local LLM runtimes (Ollama/LM Studio), and local ASR engines.
    pub async fn node_discover(force_refresh: Option<bool>) -> Result<String, JsError> {
        let force = force_refresh.unwrap_or(false);
        let res = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            Ok(cs_svc::discover_node(&ctx.state, force).await)
        })
        .await?;
        to_json_string(&res)
    }

    /// Lists registered SSH remote compute nodes with consistent `id`/`label`/`name`/`host`/`port`/`user` metadata.
    pub async fn ssh_list() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, |ctx| async move {
            let nodes: Vec<Value> = ctx
                .state
                .ssh_nodes
                .list()
                .iter()
                .map(|target| normalize_ssh_node(target, None))
                .collect();
            Ok(Value::Array(nodes))
        })
        .await?;
        to_json_string(&val)
    }

    /// Creates or updates an SSH remote compute node target (accepting camelCase or snake_case
    /// fields) and returns the normalized `SshNodeInfo` JSON.
    pub async fn ssh_upsert(target_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let raw: Value = parse_json_arg(&target_json)?;
        let target: SshNodeTarget = serde_json::from_value(prepare_ssh_upsert_payload(raw))
            .map_err(|e| js_err("INVALID_INPUT", format!("invalid ssh target: {e}")))?;
        let val = with_ctx(dirs, move |ctx| async move {
            let saved = ssh_svc::upsert_ssh_node(&ctx.state, target)
                .await
                .map_err(ServiceError::into_code_message)?;
            Ok(normalize_ssh_node(&saved, None))
        })
        .await?;
        to_json_string(&val)
    }

    /// Removes a registered SSH remote compute node by ID.
    pub async fn ssh_delete(id: String) -> Result<bool, JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            ssh_svc::delete_ssh_node(&ctx.state, id)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Supervises hardened desktop OpenSSH `-L` tunnels (`list_config_hosts|start|stop|status`).
    pub async fn ssh_tunnel_invoke(
        action: String,
        payload_json: Option<String>,
    ) -> Result<String, JsError> {
        let val = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            ctx.ssh_tunnel
                .invoke(&action, payload_json.as_deref())
                .await
        })
        .await?;
        to_json_string(&val)
    }

    /// Probes SSH reachability, OS/arch, and latency for a registered SSH node by ID and merges
    /// the probe status into the full `SshNodeInfo` metadata so host details are never wiped.
    pub async fn ssh_probe(id: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, move |ctx| async move {
            let probe =
                ssh_svc::probe_ssh_node(&ctx.state, &id, ssh_svc::SshProbeRequest::default())
                    .await
                    .map_err(ServiceError::into_code_message)?;
            let probe_val = to_json_val(&probe)?;
            Ok(match ctx.state.ssh_nodes.get(&id) {
                Some(target) => normalize_ssh_node(&target, Some(&probe_val)),
                None => probe_val,
            })
        })
        .await?;
        to_json_string(&val)
    }

    // ── Voice Dictation (Native macOS Speech Helper + Legacy Dispatch) ─────

    /// Returns native on-device speech dictation availability and session state.
    pub async fn speech_dictation_status() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let st = with_ctx(dirs, |ctx| async move { Ok(ctx.speech.status().await) }).await?;
        to_json_string(&st)
    }

    /// Starts native on-device speech dictation (`{ locale? }`) via `fdbase-speech-macos` JSONL stream.
    pub async fn speech_dictation_start(req_json: Option<String>) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let input: crate::speech::SpeechStartInput = match req_json.as_deref() {
            Some(raw) if !raw.trim().is_empty() => parse_json_arg(raw)?,
            _ => crate::speech::SpeechStartInput::default(),
        };
        let st = with_ctx(
            dirs,
            move |ctx| async move { ctx.speech.start(input).await },
        )
        .await?;
        to_json_string(&st)
    }

    /// Stops active native on-device speech dictation and returns the final transcript snapshot.
    pub async fn speech_dictation_stop() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let st = with_ctx(dirs, |ctx| async move { ctx.speech.stop().await }).await?;
        to_json_string(&st)
    }

    /// Cancels active native on-device speech dictation and increments generation to drop late callbacks.
    pub async fn speech_dictation_cancel() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let st = with_ctx(dirs, |ctx| async move { ctx.speech.cancel().await }).await?;
        to_json_string(&st)
    }

    /// Returns zero-permission macOS double-tap `⌘` voice shortcut configuration and status.
    pub fn voice_shortcut_status() -> Result<String, JsError> {
        to_json_string(&crate::voice_shortcut::current_status())
    }

    /// Updates zero-permission macOS double-tap `⌘` voice shortcut configuration.
    pub fn voice_shortcut_configure(cfg_json: String) -> Result<String, JsError> {
        let cfg: crate::voice_shortcut::VoiceShortcutConfig = parse_json_arg(&cfg_json)?;
        to_json_string(&crate::voice_shortcut::update_config(cfg))
    }

    /// Returns local voice dictation engine availability (`{ available, engineId, models, readyForDispatch }`).
    pub async fn voice_dictation_status() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, |_| async move {
            Ok(desk_svc::voice_dictation_status().await)
        })
        .await?;
        to_json_string(&val)
    }

    /// Validates and dispatches a voice dictation transcript (`{ transcript, cwd, engine?, threadId?, model? }`)
    /// for a trusted workspace folder and emits a `voice_dictation_dispatched` EdgeEvent.
    pub async fn voice_dictation_dispatch(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let req: desk_svc::VoiceDictationDispatchRequest = parse_json_arg(&req_json)?;
        let val = with_ctx(dirs, move |ctx| async move {
            desk_svc::voice_dictation_dispatch(&ctx.state, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&val)
    }

    // ── Native Audio (`edge-audio`) & PIPL Compliance ───────────────────────

    /// Lists available native OS audio input and system loopback devices via `edge-audio` (`cpal`/Tap).
    pub async fn audio_list_devices() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let devices = with_ctx(dirs, |ctx| async move {
            crate::audio::list_devices(ctx.audio.clone())
                .await
                .map_err(|e| ("AUDIO_UNAVAILABLE".to_string(), e))
        })
        .await?;
        to_json_string(&devices)
    }

    /// Returns the live native audio recording status and PIPL lock state.
    pub async fn audio_status() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let st = with_ctx(dirs, |ctx| async move {
            Ok(crate::audio::status(&ctx.audio, &ctx.state).await)
        })
        .await?;
        to_json_string(&st)
    }

    /// Starts native dual-track or mic audio capture (hard-locks `enableCrossMeetingVoiceprint: false`).
    pub async fn audio_start(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let input: NshAudioStartInput = parse_json_arg(&req_json)?;
        let st = with_ctx(dirs, move |ctx| async move {
            crate::audio::start_capture(&ctx.audio, &ctx.state, &ctx.audio_capture_meta, input)
                .await
                .map_err(|(c, m)| (c.to_string(), m))
        })
        .await?;
        to_json_string(&st)
    }

    /// Stops active native audio recording, finalizes crash-safe WAV/FLAC, persists it to the
    /// offline audio spool, and returns updated status (with `spoolPendingCount` refreshed).
    pub async fn audio_stop() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let st = with_ctx(dirs, |ctx| async move {
            crate::audio::stop_capture(&ctx.audio, &ctx.state, &ctx.audio_capture_meta)
                .await
                .map_err(|(c, m)| (c.to_string(), m))
        })
        .await?;
        to_json_string(&st)
    }

    /// Pauses the active native audio recording session without closing the stream.
    pub async fn audio_pause() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let st = with_ctx(dirs, |ctx| async move {
            crate::audio::pause_capture(&ctx.audio, &ctx.state)
                .await
                .map_err(|(c, m)| (c.to_string(), m))
        })
        .await?;
        to_json_string(&st)
    }

    /// Resumes a paused native audio recording session.
    pub async fn audio_resume() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let st = with_ctx(dirs, |ctx| async move {
            crate::audio::resume_capture(&ctx.audio, &ctx.state)
                .await
                .map_err(|(c, m)| (c.to_string(), m))
        })
        .await?;
        to_json_string(&st)
    }

    /// Exports segmented offline meeting transcript JSON + Markdown (`{ sessionId?, serverId?, spoolId?, title?, consentMode?, segments? }`).
    pub async fn audio_export_transcript(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let req: crate::audio::ExportTranscriptRequest = parse_json_arg(&req_json)?;
        let exported = with_ctx(dirs, move |ctx| async move {
            crate::audio::export_transcript(&ctx.audio, req)
                .await
                .map_err(|(c, m)| (c.to_string(), m))
        })
        .await?;
        to_json_string(&exported)
    }

    /// Builds a structured meeting minutes JSON payload (`pagePayload`, `tableRows`, `memoryProposals`) with PIPL voiceprint hard-locked to `false`.
    pub fn audio_build_minutes_payload(req_json: String) -> Result<String, JsError> {
        let req: crate::audio::BuildMinutesRequest = parse_json_arg(&req_json)?;
        let payload = crate::audio::build_minutes(req).map_err(|(c, m)| js_err(c, m))?;
        to_json_string(&payload)
    }

    // ── Local AI Tool Config Probing & Controlled Vault Import (P2-1) ───────

    /// Read-only probe of local AI tools (Ollama, Claude Code, Codex, ZCode / OpenAI-compatible)
    /// returning a redacted candidate list (NEVER exposes plaintext API keys).
    pub async fn local_ai_probe(opts_json: Option<String>) -> Result<String, JsError> {
        let opts: edge_core::local_ai_import::LocalAiProbeOptions =
            match opts_json.as_deref().map(str::trim) {
                Some(s) if !s.is_empty() => parse_json_arg(s)?,
                _ => edge_core::local_ai_import::LocalAiProbeOptions::default(),
            };
        let dirs = capture_nsh_dirs();
        let candidates = with_ctx(dirs, move |_ctx| async move {
            edge_core::local_ai_import::probe_local_ai_providers(&opts)
                .await
                .map_err(|e| ("LOCAL_AI_PROBE_FAILED".to_string(), e.to_string()))
        })
        .await?;
        to_json_string(&candidates)
    }

    /// Imports a detected local AI provider directly into the target FDBase instance Vault over
    /// an authenticated channel without exposing plaintext keys to JS/TS or logs.
    pub async fn local_ai_import_provider(req_json: String) -> Result<String, JsError> {
        let raw: Value = parse_json_arg(&req_json)?;
        let server_id = raw
            .get("serverId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let server_url_override = raw
            .get("serverUrl")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let bearer_override = raw
            .get("bearerToken")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let import_req: edge_core::local_ai_import::ImportLocalProviderRequest =
            serde_json::from_value(raw)
                .map_err(|e| js_err("INVALID_INPUT", format!("invalid import request: {e}")))?;
        let dirs = capture_nsh_dirs();
        let result = with_ctx(dirs, move |ctx| async move {
            let (target_url, bearer, pin) = if let Some(u) = server_url_override {
                (u, bearer_override, None)
            } else {
                let sid = match server_id {
                    Some(s) => s,
                    None => resolve_default_server_id(&ctx).await,
                };
                let srv = ctx
                    .state
                    .servers
                    .read()
                    .await
                    .iter()
                    .find(|s| s.id == sid)
                    .cloned()
                    .ok_or_else(|| {
                        (
                            "SERVER_NOT_FOUND".to_string(),
                            format!("server '{sid}' not found"),
                        )
                    })?;
                let tok = match bearer_override {
                    Some(t) => Some(t),
                    None => {
                        edge_core::desktop_ops::lookup_server_bearer_async(
                            &ctx.state.credentials,
                            &srv.id,
                        )
                        .await
                    }
                };
                (srv.url, tok, srv.pinned_cert_spki_sha256)
            };
            edge_core::local_ai_import::import_local_ai_provider(
                &target_url,
                bearer.as_deref(),
                pin.as_deref(),
                &import_req,
            )
            .await
            .map_err(|e| ("LOCAL_AI_IMPORT_FAILED".to_string(), e.to_string()))
        })
        .await?;
        to_json_string(&result)
    }

    // ── Portable PG17 + Blobs Encrypted Backup, Restore & Remote Sync (P2-2) ─

    /// Creates an AES-256-GCM + Argon2id encrypted backup archive of local PG17 dump + `blobs/`.
    pub async fn backup_create(req_json: String) -> Result<String, JsError> {
        let raw: Value = parse_json_arg(&req_json)?;
        let output_path = raw
            .get("outputPath")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| js_err("INVALID_INPUT", "outputPath is required"))?;
        let passphrase = raw
            .get("passphrase")
            .and_then(|v| v.as_str())
            .map(|s| zeroize::Zeroizing::new(s.to_string()))
            .ok_or_else(|| js_err("INVALID_INPUT", "passphrase is required"))?;
        let data_dir_override = raw
            .get("dataDir")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let pg_dump_path = raw
            .get("pgDumpPath")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let pg_database_url = raw
            .get("pgDatabaseUrl")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let dirs = capture_nsh_dirs();
        let summary = with_ctx(dirs, move |ctx| async move {
            let local_status = ctx.local_server.status().await;
            let data_dir =
                data_dir_override.unwrap_or_else(|| PathBuf::from(&local_status.data_dir));
            let pg_bin_dir = local_status.pg_bin_dir.map(PathBuf::from);
            let req = edge_core::backup_vault::CreateBackupRequest {
                data_dir,
                output_path,
                passphrase,
                pg_dump_path,
                pg_bin_dir,
                pg_database_url,
            };
            tokio::task::spawn_blocking(move || {
                edge_core::backup_vault::create_encrypted_backup(&req)
            })
            .await
            .map_err(|e| ("BACKUP_CREATE_FAILED".to_string(), e.to_string()))?
            .map_err(|e| ("BACKUP_CREATE_FAILED".to_string(), e.to_string()))
        })
        .await?;
        to_json_string(&summary)
    }

    /// Decrypts and verifies AEAD authenticity and SHA-256 digests of an encrypted `.fdbbackup` archive.
    pub async fn backup_verify(req_json: String) -> Result<String, JsError> {
        let raw: Value = parse_json_arg(&req_json)?;
        let archive_path = raw
            .get("archivePath")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| js_err("INVALID_INPUT", "archivePath is required"))?;
        let passphrase = raw
            .get("passphrase")
            .and_then(|v| v.as_str())
            .map(|s| zeroize::Zeroizing::new(s.to_string()))
            .ok_or_else(|| js_err("INVALID_INPUT", "passphrase is required"))?;
        let dirs = capture_nsh_dirs();
        let verified = with_ctx(dirs, move |_ctx| async move {
            tokio::task::spawn_blocking(move || {
                edge_core::backup_vault::verify_encrypted_backup(&archive_path, passphrase.as_str())
            })
            .await
            .map_err(|e| ("BACKUP_VERIFY_FAILED".to_string(), e.to_string()))?
            .map_err(|e| ("BACKUP_VERIFY_FAILED".to_string(), e.to_string()))
        })
        .await?;
        to_json_string(&verified)
    }

    /// Restores an encrypted `.fdbbackup` archive into the target local PG17 + `blobs/` data directory.
    pub async fn backup_restore(req_json: String) -> Result<String, JsError> {
        let raw: Value = parse_json_arg(&req_json)?;
        let archive_path = raw
            .get("archivePath")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| js_err("INVALID_INPUT", "archivePath is required"))?;
        let passphrase = raw
            .get("passphrase")
            .and_then(|v| v.as_str())
            .map(|s| zeroize::Zeroizing::new(s.to_string()))
            .ok_or_else(|| js_err("INVALID_INPUT", "passphrase is required"))?;
        let target_override = raw
            .get("targetDataDir")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let pg_database_url = raw
            .get("pgDatabaseUrl")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let dirs = capture_nsh_dirs();
        let summary = with_ctx(dirs, move |ctx| async move {
            let local_status = ctx.local_server.status().await;
            let target_data_dir =
                target_override.unwrap_or_else(|| PathBuf::from(&local_status.data_dir));
            let pg_bin_dir = local_status.pg_bin_dir.map(PathBuf::from);
            let req = edge_core::backup_vault::RestoreBackupRequest {
                archive_path,
                target_data_dir,
                passphrase,
                pg_bin_dir,
                pg_database_url,
            };
            tokio::task::spawn_blocking(move || {
                edge_core::backup_vault::restore_encrypted_backup(&req)
            })
            .await
            .map_err(|e| ("BACKUP_RESTORE_FAILED".to_string(), e.to_string()))?
            .map_err(|e| ("BACKUP_RESTORE_FAILED".to_string(), e.to_string()))
        })
        .await?;
        to_json_string(&summary)
    }

    /// Pushes an encrypted `.fdbbackup` archive to a specified self-hosted `fdbased` instance.
    pub async fn backup_sync_remote(req_json: String) -> Result<String, JsError> {
        let raw: Value = parse_json_arg(&req_json)?;
        let archive_path = raw
            .get("archivePath")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| js_err("INVALID_INPUT", "archivePath is required"))?;
        let server_id = raw
            .get("serverId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let server_url_override = raw
            .get("serverUrl")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let bearer_override = raw
            .get("bearerToken")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            let (target_url, bearer, pin) = if let Some(u) = server_url_override {
                (u, bearer_override, None)
            } else {
                let sid = server_id.ok_or_else(|| {
                    (
                        "INVALID_INPUT".to_string(),
                        "serverId or serverUrl is required for remote backup sync".to_string(),
                    )
                })?;
                let srv = ctx
                    .state
                    .servers
                    .read()
                    .await
                    .iter()
                    .find(|s| s.id == sid)
                    .cloned()
                    .ok_or_else(|| {
                        (
                            "SERVER_NOT_FOUND".to_string(),
                            format!("server '{sid}' not found"),
                        )
                    })?;
                let tok = match bearer_override {
                    Some(t) => Some(t),
                    None => {
                        edge_core::desktop_ops::lookup_server_bearer_async(
                            &ctx.state.credentials,
                            &srv.id,
                        )
                        .await
                    }
                };
                (srv.url, tok, srv.pinned_cert_spki_sha256)
            };
            edge_core::backup_vault::push_backup_to_remote(
                &archive_path,
                &target_url,
                bearer.as_deref(),
                pin.as_deref(),
            )
            .await
            .map_err(|e| ("BACKUP_SYNC_FAILED".to_string(), e.to_string()))
        })
        .await?;
        to_json_string(&res)
    }

    // ── In-App Incremental Updater Bridge (P2-2 / ADR-0010) ────────────────

    /// Returns the current in-app incremental updater status snapshot JSON.
    pub async fn updater_status() -> Result<String, JsError> {
        let st = with_ctx(capture_nsh_dirs(), |ctx| async move {
            Ok(ctx.updater.status().await)
        })
        .await?;
        to_json_string(&st)
    }

    /// Updates or resets optional custom desktop update source URL and Ed25519 public key overrides.
    pub async fn updater_config_set(req_json: String) -> Result<String, JsError> {
        let st = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            crate::updater::bridge_config_set(&ctx, req_json).await
        })
        .await?;
        to_json_string(&st)
    }

    /// Checks for newer signed releases via desktop manifest or target FDBase server `/api/v1/updater/check`.
    pub async fn updater_check(req_json: Option<String>) -> Result<String, JsError> {
        let st = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            crate::updater::bridge_check(&ctx, req_json).await
        })
        .await?;
        to_json_string(&st)
    }

    /// Downloads an update artifact and verifies its SHA-256 checksum (fail-closed on mismatch).
    pub async fn updater_download_and_verify(req_json: String) -> Result<String, JsError> {
        let st = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            crate::updater::bridge_download_and_verify(&ctx, req_json).await
        })
        .await?;
        to_json_string(&st)
    }

    /// Re-verifies the staged update artifact, writes `pending-update.json`, and triggers restart handoff.
    pub async fn updater_trigger_restart(req_json: Option<String>) -> Result<String, JsError> {
        let res = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            crate::updater::bridge_trigger_restart(&ctx, req_json).await
        })
        .await?;
        to_json_string(&res)
    }

    /// Detects active Tencent Meeting audio sessions (read-only; NEVER auto-starts recording).
    pub async fn audio_meeting_sessions() -> Result<String, JsError> {
        let payload = with_ctx(capture_nsh_dirs(), |ctx| async move {
            crate::audio_export::detect_meeting_sessions_payload(ctx.audio.clone()).await
        })
        .await?;
        to_json_string(&payload)
    }

    /// Returns the localized PIPL meeting recording compliance notice string (`"zh"` or `"en"`).
    pub fn audio_compliance_notice(locale: Option<String>) -> String {
        crate::audio::pipl_notice(locale.as_deref().unwrap_or("zh")).to_string()
    }

    /// Lists offline spooled audio recordings waiting for upload for `server_id`.
    pub async fn audio_spool_list(server_id: String) -> Result<String, JsError> {
        let items = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            crate::audio::spool_list(ctx.audio.clone(), server_id)
                .await
                .map_err(|e| ("AUDIO_UNAVAILABLE".to_string(), e))
        })
        .await?;
        to_json_string(&items)
    }

    /// Retries uploading a spooled meeting audio file to `/api/v1/meetings` (or existing `meeting_id`).
    pub async fn audio_spool_retry(
        server_id: String,
        id: String,
        meeting_id: Option<String>,
    ) -> Result<(), JsError> {
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            crate::audio::spool_retry_for_meeting(
                ctx.audio.clone(),
                ctx.state.clone(),
                server_id,
                id,
                meeting_id,
            )
            .await
            .map_err(|(c, m)| (c.to_string(), m))
        })
        .await
    }

    /// Permanently deletes a spooled audio recording by `server_id` and `id`.
    pub async fn audio_spool_delete(server_id: String, id: String) -> Result<(), JsError> {
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            crate::audio::spool_delete(ctx.audio.clone(), server_id, id)
                .await
                .map(|_| ())
                .map_err(|e| ("AUDIO_UNAVAILABLE".to_string(), e))
        })
        .await
    }

    // ── Watch Folders, File Cache, QuickAsk & Diagnostics ───────────────────

    /// Lists all configured local watch folders as a normalized JSON array (`WatchFolderConfig[]`).
    pub async fn watch_list() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, |ctx| async move {
            let folders = watch_svc::list_watch_folders(&ctx.state).await;
            let list: Result<Vec<Value>, _> = folders
                .iter()
                .map(|f| to_json_val(f).map(|v| normalize_watch_folder(&v)))
                .collect();
            Ok(Value::Array(list?))
        })
        .await?;
        to_json_string(&val)
    }

    /// Adds a local watch folder (`all_files` or `audio_import`), accepting `localDir` (plus
    /// legacy `localPath`/`path` aliases) and `syncMode` (plus `mode` alias).
    pub async fn watch_add(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let raw: Value = parse_json_arg(&req_json)?;
        let val = with_ctx(dirs, move |ctx| async move {
            let default_sid = resolve_default_server_id(&ctx).await;
            let input: AddWatchFolderInput =
                serde_json::from_value(prepare_watch_add_payload(raw, &default_sid)).map_err(
                    |e| {
                        (
                            "INVALID_INPUT".to_string(),
                            format!("invalid watch folder: {e}"),
                        )
                    },
                )?;
            let created = watch_svc::add_watch_folder(&ctx.state, input)
                .await
                .map_err(ServiceError::into_code_message)?;
            Ok(normalize_watch_folder(&to_json_val(&created)?))
        })
        .await?;
        to_json_string(&val)
    }

    /// Toggles whether a watch folder is actively syncing and returns the normalized `WatchFolderConfig`.
    pub async fn watch_toggle(id: String, enabled: bool) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, move |ctx| async move {
            let updated = watch_svc::toggle_watch_folder(&ctx.state, &id, enabled)
                .await
                .map_err(ServiceError::into_code_message)?;
            Ok(normalize_watch_folder(&to_json_val(&updated)?))
        })
        .await?;
        to_json_string(&val)
    }

    /// Triggers an immediate incremental sync pass for a watch folder.
    pub async fn watch_sync(id: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let res = with_ctx(dirs, move |ctx| async move {
            watch_svc::sync_watch_folder(&ctx.state, &id)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&res)
    }

    /// Deletes a configured watch folder by ID.
    pub async fn watch_delete(id: String) -> Result<bool, JsError> {
        let dirs = capture_nsh_dirs();
        with_ctx(dirs, move |ctx| async move {
            watch_svc::delete_watch_folder(&ctx.state, &id)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Returns the Tencent Meeting local recording watch folder preset for this OS.
    pub async fn watch_tencent_preset() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let preset = with_ctx(dirs, |_ctx| async move {
            watch_svc::get_tencent_meeting_preset()
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&preset)
    }

    /// Streams dropped local files into the active space Knowledge Base VFS with secret-blacklist filtering.
    pub async fn drop_ingest(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let req: edge_core::desktop_ops::DesktopDropIngestRequest = parse_json_arg(&req_json)?;
        let val = with_ctx(dirs, move |ctx| async move {
            desk_svc::drop_ingest(&ctx.state, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&val)
    }

    /// Returns a consolidated desktop snapshot (compute, local models, watch folders, audio spool).
    pub async fn desktop_snapshot(server_id: Option<String>) -> Result<String, JsError> {
        let snap = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            Ok(desk_svc::desktop_snapshot(&ctx.state, server_id.as_deref()).await)
        })
        .await?;
        to_json_string(&snap)
    }

    /// Returns local file-cache usage statistics.
    pub async fn file_cache_stats() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, |ctx| async move {
            desk_svc::file_cache_stats(&ctx.state, None)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&val)
    }

    /// Clears the local downloaded file cache.
    pub async fn file_cache_clear() -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let val = with_ctx(dirs, |ctx| async move {
            desk_svc::file_cache_clear(&ctx.state)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&val)
    }

    /// Executes a Quick Ask operation (`context` | `stream` | `clarify` | `clear`) in-process.
    pub async fn quick_ask(op: String, req_json: Option<String>) -> Result<String, JsError> {
        let raw = req_json
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("{}");
        let dirs = capture_nsh_dirs();
        let val = match op.trim() {
            "context" => {
                let req: edge_core::quick_ask::QuickAskContextRequest = parse_json_arg(raw)?;
                with_ctx(dirs, move |ctx| async move {
                    to_json_val(&desk_svc::quick_ask_context(&ctx.state, req).await)
                })
                .await?
            }
            "stream" => {
                let req: edge_core::quick_ask::QuickAskStreamRequest = parse_json_arg(raw)?;
                with_ctx(dirs, move |ctx| async move {
                    to_json_val(&desk_svc::quick_ask_stream(&ctx.state, req).await)
                })
                .await?
            }
            "clarify" => {
                let req: edge_core::quick_ask::QuickAskClarifyRequest = parse_json_arg(raw)?;
                with_ctx(dirs, move |ctx| async move {
                    Ok(desk_svc::quick_ask_clarify(&ctx.state, req).await)
                })
                .await?
            }
            "clear" => {
                let req: edge_core::quick_ask::QuickAskClearRequest = parse_json_arg(raw)?;
                with_ctx(dirs, move |ctx| async move {
                    Ok(desk_svc::quick_ask_clear(&ctx.state, &req.server_id).await)
                })
                .await?
            }
            other => {
                return Err(js_err(
                    "INVALID_INPUT",
                    format!("unsupported quick_ask op '{other}'"),
                ));
            }
        };
        to_json_string(&val)
    }

    /// Returns diagnostics & telemetry preferences JSON.
    pub async fn diagnostics_preferences() -> Result<String, JsError> {
        let prefs = with_ctx(capture_nsh_dirs(), |ctx| async move {
            diag_svc::get_preferences(&ctx.state)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&prefs)
    }

    /// Patches diagnostics & telemetry preferences (`{ offlineMode?, telemetryEnabled?,
    /// crashReportingEnabled?, ingestUrl? }`) via direct `edge_core::services::diagnostics` (`ZC-22`).
    pub async fn diagnostics_preferences_patch(patch_json: String) -> Result<String, JsError> {
        let patch: edge_core::diagnostics::DiagnosticsPreferencesPatch =
            parse_json_arg(&patch_json)?;
        let prefs = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            diag_svc::patch_preferences(&ctx.state, patch)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&prefs)
    }

    /// Lists pending sanitized crash reports awaiting user review (`ZC-22`).
    pub async fn diagnostics_pending_crashes() -> Result<String, JsError> {
        let crashes = with_ctx(capture_nsh_dirs(), |ctx| async move {
            diag_svc::list_pending_crashes(&ctx.state)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&crashes)
    }

    /// Submits a pending sanitized crash report by ID (`reqJson?`: `{ userNote?, contact? }`) (`ZC-22`).
    pub async fn diagnostics_submit_crash(
        crash_id: String,
        req_json: Option<String>,
    ) -> Result<String, JsError> {
        let input: edge_core::diagnostics::SubmitCrashInput =
            match req_json.as_deref().map(str::trim) {
                Some(s) if !s.is_empty() => parse_json_arg(s)?,
                _ => edge_core::diagnostics::SubmitCrashInput::default(),
            };
        let res = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            diag_svc::submit_pending_crash(&ctx.state, &crash_id, input)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&res)
    }

    /// Dismisses and deletes a pending crash report by ID (`ZC-22`).
    pub async fn diagnostics_dismiss_crash(crash_id: String) -> Result<bool, JsError> {
        with_ctx(capture_nsh_dirs(), move |ctx| async move {
            diag_svc::dismiss_pending_crash(&ctx.state, &crash_id)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await
    }

    /// Rotates the anonymous diagnostics `installId` (`ZC-22`).
    pub async fn diagnostics_reset_install_id() -> Result<String, JsError> {
        let prefs = with_ctx(capture_nsh_dirs(), |ctx| async move {
            diag_svc::reset_install_id(&ctx.state)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&prefs)
    }

    /// Records a sanitized crash report into the local pending crash queue.
    pub async fn record_crash(req_json: String) -> Result<String, JsError> {
        let input: edge_core::diagnostics::RecordCrashInput = parse_json_arg(&req_json)?;
        let crash = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            diag_svc::record_crash(&ctx.state, input)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(
            &serde_json::json!({ "ok": true, "recorded": crash.is_some(), "crash": crash }),
        )
    }

    /// Submits user feedback (with optional redacted diagnostics summary).
    pub async fn submit_feedback(req_json: String) -> Result<String, JsError> {
        let req: edge_core::diagnostics::FeedbackRequest = parse_json_arg(&req_json)?;
        let res = with_ctx(capture_nsh_dirs(), move |ctx| async move {
            diag_svc::submit_feedback(&ctx.state, req)
                .await
                .map_err(ServiceError::into_code_message)
        })
        .await?;
        to_json_string(&res)
    }

    // ── External Memory Migration (M7 Read-Only Scanner & Batch Importer) ───

    /// Scans local `~/.claude/projects/*/memory/*.md` and user-selected workspace `CLAUDE.md` /
    /// `AGENTS.md` files in strictly read-only mode, running secret redaction and prompt-injection
    /// validation for NSH migration wizard preview (`{ includeClaudeHome?, homeDir?, workspaceDirs?,
    /// maxFileBytes? }`).
    pub async fn memory_import_scan(req_json: Option<String>) -> Result<String, JsError> {
        let options: edge_core::memory_import::MemoryImportScanOptions =
            match req_json.as_deref().map(str::trim) {
                Some(s) if !s.is_empty() => parse_json_arg(s)?,
                _ => edge_core::memory_import::MemoryImportScanOptions::default(),
            };
        let result = tokio::task::spawn_blocking(move || {
            edge_core::memory_import::scan_external_memories(&options)
        })
        .await
        .map_err(|e| js_err("MEMORY_IMPORT_SCAN_FAILED", e.to_string()))?;
        to_json_string(&result)
    }

    /// Executes a confirmed batch memory import into a target FDBase Space with normalized
    /// SHA-256 fingerprint deduplication and tombstone-skip accounting
    /// (`{ serverId?, serverUrl?, authToken?, spaceId, pinnedSpkiSha256?, timeoutMs?, items }`).
    pub async fn memory_import_execute(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let raw: Value = parse_json_arg(&req_json)?;
        let report = with_ctx(dirs, move |ctx| async move {
            let space_id = raw
                .get("spaceId")
                .or_else(|| raw.get("space_id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .ok_or_else(|| {
                    (
                        "INVALID_INPUT".to_string(),
                        "spaceId is required for memory import".to_string(),
                    )
                })?;

            let explicit_url = raw
                .get("serverUrl")
                .or_else(|| raw.get("server_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let explicit_token = raw
                .get("authToken")
                .or_else(|| raw.get("auth_token"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let explicit_pin = raw
                .get("pinnedSpkiSha256")
                .or_else(|| raw.get("pinned_spki_sha256"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let timeout_ms = raw
                .get("timeoutMs")
                .or_else(|| raw.get("timeout_ms"))
                .and_then(|v| v.as_u64());

            let items: Vec<edge_core::memory_import::CandidateMemoryItem> = raw
                .get("items")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| ("INVALID_INPUT".to_string(), format!("invalid items: {e}")))?
                .unwrap_or_default();

            let (server_url, auth_token, pinned_spki_sha256) = if let (Some(url), Some(tok)) =
                (explicit_url, explicit_token)
            {
                (url, tok, explicit_pin)
            } else {
                let sid = raw
                    .get("serverId")
                    .or_else(|| raw.get("server_id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| "local".to_string());
                let server = ctx
                    .state
                    .servers
                    .read()
                    .await
                    .iter()
                    .find(|s| s.id == sid)
                    .cloned()
                    .ok_or_else(|| {
                        (
                            "SERVER_NOT_FOUND".to_string(),
                            format!("server '{sid}' not found"),
                        )
                    })?;
                let tok = get_secret_async(&ctx.state.credentials, &format!("server:{sid}:token"))
                    .await
                    .map_err(|e| ("VAULT_ERROR".to_string(), e.to_string()))?
                    .map(|z| z.as_str().to_string())
                    .ok_or_else(|| {
                        (
                            "AUTH_REQUIRED".to_string(),
                            format!("no auth token stored for server '{sid}'"),
                        )
                    })?;
                (
                    server.url,
                    tok,
                    explicit_pin.or(server.pinned_cert_spki_sha256),
                )
            };

            let exec_req = edge_core::memory_import::MemoryImportExecuteRequest {
                server_url,
                auth_token,
                space_id,
                pinned_spki_sha256,
                timeout_ms,
                items,
            };
            edge_core::memory_import::execute_memory_import(&exec_req)
                .await
                .map_err(|e| ("MEMORY_IMPORT_FAILED".to_string(), e.to_string()))
        })
        .await?;
        to_json_string(&report)
    }

    // ── ZeroClaw Local MemoryHub Driver Status & Switching (M5) ─────────────

    /// Probes the active `zeroclaw_local` Space `MemoryHub` driver (`pg17_builtin` |
    /// `external_mcp`) and reports online or `offline_degraded` (`NoopMemoryProvider`) status
    /// (`{ serverId?, serverUrl?, authToken?, spaceId?, endpoint?, pinnedSpkiSha256?, timeoutMs? }`).
    pub async fn memory_driver_status(req_json: Option<String>) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let raw: Value = match req_json.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => parse_json_arg(s)?,
            _ => serde_json::json!({}),
        };
        let status = with_ctx(dirs, move |ctx| async move {
            let driver = *ctx.memory_driver.read().await;
            let cfg = resolve_memory_driver_probe_config(&ctx, &raw).await;
            Ok(
                edge_core::harness::zeroclaw_local::probe_local_memory_driver(driver, cfg.as_ref())
                    .await,
            )
        })
        .await?;
        to_json_string(&status)
    }

    /// Switches the active `zeroclaw_local` MemoryHub driver (`pg17_builtin` | `external_mcp`),
    /// probes its connectivity, and returns the updated `LocalMemoryDriverStatus` JSON.
    pub async fn memory_driver_switch(req_json: String) -> Result<String, JsError> {
        let dirs = capture_nsh_dirs();
        let raw: Value = parse_json_arg(&req_json)?;
        let driver_raw = raw.get("driver").and_then(|v| v.as_str()).ok_or_else(|| {
            js_err(
                "INVALID_INPUT",
                "driver is required (pg17_builtin | external_mcp)",
            )
        })?;
        let driver = edge_core::harness::zeroclaw_local::LocalMemoryDriverKind::parse(driver_raw)
            .ok_or_else(|| {
            js_err(
                "INVALID_INPUT",
                format!("unsupported memory driver '{driver_raw}'"),
            )
        })?;
        let status = with_ctx(dirs, move |ctx| async move {
            *ctx.memory_driver.write().await = driver;
            let cfg = resolve_memory_driver_probe_config(&ctx, &raw).await;
            Ok(
                edge_core::harness::zeroclaw_local::probe_local_memory_driver(driver, cfg.as_ref())
                    .await,
            )
        })
        .await?;
        to_json_string(&status)
    }

    /// Returns macOS EventKit calendar authorization status JSON (`not_determined` | `restricted` | `denied` | `authorized` | `write_only` | `unsupported`).
    pub async fn calendar_eventkit_status() -> Result<String, JsError> {
        crate::eventkit::status_json().await
    }

    /// Requests macOS EventKit full calendar access (macOS 14+ `requestFullAccessToEventsWithCompletion:` with legacy fallback).
    pub async fn calendar_eventkit_request_access() -> Result<String, JsError> {
        crate::eventkit::request_access_json().await
    }

    /// Lists local macOS EventKit event calendars (`calendarIdentifier`, `title`, `colorHex`, `sourceTitle`, `allowsModify`).
    pub async fn calendar_eventkit_list_calendars() -> Result<String, JsError> {
        crate::eventkit::list_calendars_json().await
    }

    /// Pulls EventKit events in `[start_rfc3339, end_rfc3339]` using `calendarItemExternalIdentifier` and `occurrenceDate`.
    pub async fn calendar_eventkit_pull_window(
        calendar_ids: Option<String>,
        start_rfc3339: String,
        end_rfc3339: String,
    ) -> Result<String, JsError> {
        crate::eventkit::pull_window_json(calendar_ids, start_rfc3339, end_rfc3339).await
    }

    // ── Unified Streaming Event Bus (`Callback<String>` + `Stop`) ───────────

    /// Subscribes synchronously to real-time `EdgeEventEnvelope` JSON strings (audio levels,
    /// recording state, Tencent Meeting detection, local harness run deltas, PTY output,
    /// shim HITL prompts, local server state, OIDC results). Returns an unsubscribe function
    /// that cleanly terminates the subscription task on component unmount or test teardown.
    pub fn on_event(
        #[args(event)] listener: Callback<String>,
        cx: CallCx<'_>,
    ) -> Result<Stop, JsError> {
        let rt = NshEdgeRuntime::global().map_err(|e| js_err("RUNTIME_INIT_FAILED", e))?;
        let dirs = capture_nsh_dirs();
        let stopped = Rc::new(Cell::new(false));
        let stop_flag = stopped.clone();
        let pump_handle = Rc::new(std::cell::RefCell::new(
            None::<crate::events::EventPumpHandle>,
        ));
        let pump_handle_task = pump_handle.clone();
        let cancel_before_ready = tokio_util::sync::CancellationToken::new();
        let cancel_token_task = cancel_before_ready.clone();
        let rt_handle = rt.handle();

        cx.start(async move {
            let ctx = if let Some(existing) = rt.try_context_sync() {
                existing
            } else {
                let (tx, rx) = tokio::sync::oneshot::channel();
                rt_handle.spawn(async move {
                    if let Ok(global) = NshEdgeRuntime::global() {
                        let _ = tx.send(global.ensure_context(dirs.0, dirs.1).await);
                    }
                });
                match await_ready_or_cancel(rx, cancel_token_task).await {
                    Some(Ok(c)) => c,
                    _ => return,
                }
            };
            if stop_flag.get() {
                return;
            }
            let (mut ev_rx, handle) = spawn_event_pump(
                &rt_handle,
                &ctx.state.events_tx,
                ctx.state.event_replay.clone(),
                0,
            );
            *pump_handle_task.borrow_mut() = Some(handle);
            while let Some(json_ev) = ev_rx.recv().await {
                if stop_flag.get() {
                    break;
                }
                listener.post(json_ev);
            }
        });

        Ok(Stop::new(move || {
            stopped.set(true);
            cancel_before_ready.cancel();
            if let Some(handle) = pump_handle.borrow_mut().take() {
                handle.stop();
            }
        }))
    }
}

/// Awaits `rx` unless `cancel` is already cancelled or fires first (zero lost-wakeup window
/// even when `cancel.cancel()` runs before this future is first polled).
pub async fn await_ready_or_cancel<T>(
    rx: tokio::sync::oneshot::Receiver<T>,
    cancel: tokio_util::sync::CancellationToken,
) -> Option<T> {
    if cancel.is_cancelled() {
        return None;
    }
    tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        res = rx => res.ok(),
    }
}

fn json_non_empty_str(raw: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| {
        raw.get(*k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    })
}

async fn resolve_memory_driver_probe_config(
    ctx: &LiveEdgeContext,
    raw: &Value,
) -> Option<edge_core::harness::zeroclaw_local::SpaceMemoryConfig> {
    let space_id = json_non_empty_str(raw, &["spaceId", "space_id"]).or_else(|| {
        ctx.app_state
            .get()
            .active_space_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    })?;
    let explicit_url = json_non_empty_str(raw, &["serverUrl", "server_url", "endpoint"]);
    let explicit_token = json_non_empty_str(raw, &["authToken", "auth_token"]);
    let explicit_pin = json_non_empty_str(raw, &["pinnedSpkiSha256", "pinned_spki_sha256"]);
    let timeout_ms = raw
        .get("timeoutMs")
        .or_else(|| raw.get("timeout_ms"))
        .and_then(|v| v.as_u64());

    let (server_url, auth_token, pinned_spki) =
        if let (Some(url), Some(tok)) = (explicit_url.clone(), explicit_token.clone()) {
            (url, tok, explicit_pin)
        } else {
            let sid = json_non_empty_str(raw, &["serverId", "server_id"])
                .unwrap_or_else(|| "local".to_string());
            let server = ctx
                .state
                .servers
                .read()
                .await
                .iter()
                .find(|s| s.id == sid)
                .cloned();
            let url = explicit_url.or_else(|| server.as_ref().map(|s| s.url.clone()))?;
            let tok = if let Some(t) = explicit_token {
                t
            } else {
                get_secret_async(&ctx.state.credentials, &format!("server:{sid}:token"))
                    .await
                    .ok()
                    .flatten()
                    .map(|z| z.as_str().to_string())?
            };
            let pin = explicit_pin.or_else(|| server.and_then(|s| s.pinned_cert_spki_sha256));
            (url, tok, pin)
        };

    let mut cfg = edge_core::harness::zeroclaw_local::SpaceMemoryConfig::new(
        server_url, auth_token, space_id,
    )
    .ok()?;
    cfg.pinned_spki_sha256 = pinned_spki;
    if let Some(ms) = timeout_ms {
        cfg.timeout_ms = ms;
    }
    Some(cfg)
}

/// Returns true iff `raw_url` uses `http://` or `https://` with an exact loopback host
/// (`localhost`, `127.0.0.1`, or `::1`).
pub fn is_strict_loopback_url(raw_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw_url.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    match parsed.host() {
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
        Some(url::Host::Ipv6(ip)) => ip == std::net::Ipv6Addr::LOCALHOST,
        None => false,
    }
}

async fn resolve_default_server_id(ctx: &LiveEdgeContext) -> String {
    if let Some(active) = ctx
        .app_state
        .get()
        .active_server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let exists = ctx
            .state
            .servers
            .read()
            .await
            .iter()
            .any(|s| s.id == active);
        if exists || active == "local" {
            return active.to_string();
        }
    }
    "local".to_string()
}

fn prepare_run_start_payload(mut raw: Value, default_server_id: &str) -> Value {
    if let Some(obj) = raw.as_object_mut() {
        if !obj.contains_key("runId") {
            obj.insert(
                "runId".to_string(),
                Value::String(format!("run-{}", uuid::Uuid::new_v4().simple())),
            );
        }
        if !obj.contains_key("engine")
            && let Some(aid) = obj.get("agentId").cloned()
        {
            obj.insert("engine".to_string(), aid);
        }
        if !obj.contains_key("conversationId")
            && let Some(tid) = obj.get("threadId").cloned()
        {
            obj.insert("conversationId".to_string(), tid);
        }
        let explicit_sid = obj
            .get("serverId")
            .or_else(|| obj.get("server_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let final_sid = explicit_sid.unwrap_or_else(|| default_server_id.to_string());
        obj.insert("serverId".to_string(), Value::String(final_sid));
    }
    raw
}

fn prepare_worktree_create_payload(mut raw: Value) -> Value {
    if let Some(obj) = raw.as_object_mut()
        && !obj.contains_key("baseRef")
        && let Some(branch) = obj
            .get("baseBranch")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    {
        obj.insert("baseRef".to_string(), Value::String(branch));
    }
    raw
}

fn normalize_worktree_diff(res: &Value) -> Value {
    let direct_patch = res
        .get("patch")
        .or_else(|| res.get("diff"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let files = res
        .get("files")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let patch = match direct_patch {
        Some(p) if !p.is_empty() => p,
        _ => files
            .iter()
            .filter_map(|f| f.get("diff").and_then(|v| v.as_str()))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
    };
    let added = res
        .get("totalInsertions")
        .or_else(|| res.get("insertions"))
        .or_else(|| res.get("added"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let deleted = res
        .get("totalDeletions")
        .or_else(|| res.get("deletions"))
        .or_else(|| res.get("deleted"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let files_changed = res
        .get("totalFiles")
        .and_then(|v| v.as_u64())
        .unwrap_or(files.len() as u64);
    serde_json::json!({
        "patch": patch,
        "stats": {
            "filesChanged": files_changed,
            "added": added,
            "deleted": deleted,
        },
        "files": files,
        "truncated": res.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false),
        "branch": res.get("branch").cloned().unwrap_or(Value::Null),
        "baseRef": res.get("baseRef").cloned().unwrap_or(Value::Null),
        "raw": res,
    })
}

fn normalize_oidc_providers_value(raw: &Value) -> Vec<Value> {
    let arr_opt = raw
        .as_array()
        .or_else(|| raw.get("oidcProviders").and_then(|v| v.as_array()))
        .or_else(|| raw.get("oidc_providers").and_then(|v| v.as_array()))
        .or_else(|| raw.get("providers").and_then(|v| v.as_array()));
    let Some(arr) = arr_opt else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let slug = item
                .get("slug")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let name = item
                .get("name")
                .or_else(|| item.get("displayName"))
                .or_else(|| item.get("display_name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(slug);
            Some(serde_json::json!({
                "slug": slug,
                "name": name,
            }))
        })
        .collect()
}

async fn fetch_public_oidc_providers(origin: &str, pinned_spki: Option<&str>) -> Vec<Value> {
    let trimmed = origin.trim().trim_end_matches('/');
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Vec::new();
    }
    let Ok(client) = build_http_client(pinned_spki, std::time::Duration::from_secs(3), true) else {
        return Vec::new();
    };
    let url = format!("{trimmed}/api/v1/auth/oidc/providers");
    let Ok(resp) = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
    else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(bytes) = read_reqwest_body_bounded(resp, 128 * 1024).await else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else {
        return Vec::new();
    };
    normalize_oidc_providers_value(&parsed)
}

fn build_probe_response_json(
    res: &Value,
    effective_origin: &str,
    oidc_providers: Vec<Value>,
) -> Value {
    serde_json::json!({
        "reachable": res.get("reachable").and_then(|v| v.as_bool()).unwrap_or(false),
        "healthy": res.get("healthy").and_then(|v| v.as_bool()).unwrap_or(false),
        "origin": effective_origin,
        "version": res.get("serverVersion").or_else(|| res.get("version")).cloned().unwrap_or(Value::Null),
        "skew": res.get("versionSkew").or_else(|| res.get("skew")).cloned().unwrap_or(Value::Null),
        "brandName": res.get("brandName").cloned().unwrap_or(Value::Null),
        "minDesktopVersion": res.get("minDesktopVersion").cloned().unwrap_or(Value::Null),
        "hardBlockBelow": res.get("hardBlockBelow").cloned().unwrap_or(Value::Null),
        "oidcProviders": oidc_providers,
        "latencyMs": res.get("latencyMs").cloned().unwrap_or(Value::Null),
        "errorCode": res.get("errorCode").cloned().unwrap_or(Value::Null),
        "error": res.get("rawDetail").or_else(|| res.get("error")).cloned().unwrap_or(Value::Null),
    })
}

fn prepare_watch_add_payload(mut raw: Value, default_server_id: &str) -> Value {
    if let Some(obj) = raw.as_object_mut() {
        if !obj.contains_key("localDir") {
            let candidate = obj
                .remove("localPath")
                .or_else(|| obj.remove("path"))
                .or_else(|| obj.remove("local_dir"));
            if let Some(dir) = candidate {
                obj.insert("localDir".to_string(), dir);
            }
        } else {
            obj.remove("localPath");
            obj.remove("path");
        }
        if !obj.contains_key("syncMode") {
            if let Some(mode) = obj.remove("mode").or_else(|| obj.remove("sync_mode")) {
                obj.insert("syncMode".to_string(), mode);
            }
        } else {
            obj.remove("mode");
        }
        let has_sid = obj
            .get("serverId")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty());
        if !has_sid {
            obj.insert(
                "serverId".to_string(),
                Value::String(default_server_id.to_string()),
            );
        }
        let has_slug = obj
            .get("spaceSlug")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty());
        if !has_slug {
            obj.insert(
                "spaceSlug".to_string(),
                Value::String("default".to_string()),
            );
        }
    }
    raw
}

fn normalize_watch_folder(raw: &Value) -> Value {
    serde_json::json!({
        "id": raw.get("id").cloned().unwrap_or(Value::Null),
        "serverId": raw.get("serverId").or_else(|| raw.get("server_id")).cloned().unwrap_or(Value::Null),
        "localDir": raw.get("localDir").or_else(|| raw.get("local_dir")).or_else(|| raw.get("localPath")).or_else(|| raw.get("path")).cloned().unwrap_or(Value::Null),
        "spaceSlug": raw.get("spaceSlug").or_else(|| raw.get("space_slug")).cloned().unwrap_or(Value::Null),
        "remotePrefix": raw.get("remotePrefix").or_else(|| raw.get("remote_prefix")).cloned().unwrap_or_else(|| Value::String(String::new())),
        "syncMode": raw.get("syncMode").or_else(|| raw.get("sync_mode")).or_else(|| raw.get("mode")).cloned().unwrap_or_else(|| Value::String("all_files".to_string())),
        "enabled": raw.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
        "createdAt": raw.get("createdAt").or_else(|| raw.get("created_at")).cloned().unwrap_or(Value::Null),
        "lastSyncedAt": raw.get("lastSyncedAt").or_else(|| raw.get("last_synced_at")).cloned().unwrap_or(Value::Null),
        "syncedCount": raw.get("syncedCount").or_else(|| raw.get("synced_count")).and_then(|v| v.as_u64()).unwrap_or(0),
        "conflictCount": raw.get("conflictCount").or_else(|| raw.get("conflict_count")).and_then(|v| v.as_u64()).unwrap_or(0),
        "lastError": raw.get("lastError").or_else(|| raw.get("last_error")).cloned().unwrap_or(Value::Null),
        "watching": raw.get("watching").and_then(|v| v.as_bool()).unwrap_or(false),
    })
}

fn capabilities_to_ids(caps: LocalCapabilities) -> Vec<Value> {
    let mut out = Vec::new();
    if caps.local_cli_agents {
        out.push(Value::String("local_cli".to_string()));
    }
    if caps.local_model_bridge {
        out.push(Value::String("local_llm".to_string()));
    }
    if caps.local_files {
        out.push(Value::String("local_files".to_string()));
    }
    if caps.browser_automation {
        out.push(Value::String("browser_automation".to_string()));
    }
    out
}

fn parse_local_capabilities_from_json(
    raw: &Value,
    base: LocalCapabilities,
) -> Option<LocalCapabilities> {
    let has_array = raw.get("capabilities").and_then(|v| v.as_array()).is_some();
    let lc_obj = raw.get("localCapabilities").and_then(|v| v.as_object());
    let has_direct_flags = raw.get("localFiles").is_some()
        || raw.get("browserAutomation").is_some()
        || raw.get("localCliAgents").is_some()
        || raw.get("localModelBridge").is_some()
        || raw.get("allowLocalCli").is_some()
        || raw.get("allowLocalLlm").is_some();
    if !has_array && lc_obj.is_none() && !has_direct_flags {
        return None;
    }

    let mut caps = if let Some(arr) = raw.get("capabilities").and_then(|v| v.as_array()) {
        let mut parsed = LocalCapabilities::default();
        for item in arr {
            if let Some(s) = item.as_str() {
                match s.trim().to_ascii_lowercase().as_str() {
                    "local_cli" | "localcli" | "local_cli_agents" | "localcliagents" => {
                        parsed.local_cli_agents = true;
                    }
                    "local_llm" | "localllm" | "local_model_bridge" | "localmodelbridge" => {
                        parsed.local_model_bridge = true;
                    }
                    "local_files" | "localfiles" | "worktree_exec" | "worktreeexec" => {
                        parsed.local_files = true;
                    }
                    "browser_automation" | "browserautomation" => {
                        parsed.browser_automation = true;
                    }
                    _ => {}
                }
            }
        }
        parsed
    } else {
        base
    };

    if let Some(lc) = lc_obj {
        if let Some(v) = lc.get("localFiles").and_then(|v| v.as_bool()) {
            caps.local_files = v;
        }
        if let Some(v) = lc.get("browserAutomation").and_then(|v| v.as_bool()) {
            caps.browser_automation = v;
        }
        if let Some(v) = lc.get("localCliAgents").and_then(|v| v.as_bool()) {
            caps.local_cli_agents = v;
        }
        if let Some(v) = lc.get("localModelBridge").and_then(|v| v.as_bool()) {
            caps.local_model_bridge = v;
        }
    }
    if let Some(v) = raw.get("localFiles").and_then(|v| v.as_bool()) {
        caps.local_files = v;
    }
    if let Some(v) = raw.get("browserAutomation").and_then(|v| v.as_bool()) {
        caps.browser_automation = v;
    }
    if let Some(v) = raw
        .get("localCliAgents")
        .or_else(|| raw.get("allowLocalCli"))
        .and_then(|v| v.as_bool())
    {
        caps.local_cli_agents = v;
    }
    if let Some(v) = raw
        .get("localModelBridge")
        .or_else(|| raw.get("allowLocalLlm"))
        .and_then(|v| v.as_bool())
    {
        caps.local_model_bridge = v;
    }
    Some(caps)
}

async fn build_compute_node_status(ctx: &LiveEdgeContext, server_id: Option<&str>) -> Value {
    let clean_sid = server_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let resolved_sid = match clean_sid {
        Some(sid) => Some(sid),
        None => {
            let bindings = ctx.state.node_bindings.read().await;
            bindings.keys().next().cloned()
        }
    };

    let binding = if let Some(ref sid) = resolved_sid {
        ctx.state.node_bindings.read().await.get(sid).cloned()
    } else {
        None
    };

    let has_token = if let Some(ref sid) = resolved_sid {
        get_secret_async(&ctx.state.credentials, &format!("node:{sid}:token"))
            .await
            .ok()
            .flatten()
            .is_some()
    } else {
        false
    };

    let policy = if let Some(ref sid) = resolved_sid {
        ctx.state.server_policies.read().await.get(sid).cloned()
    } else {
        None
    };

    let active_client = if let Some(ref sid) = resolved_sid {
        ctx.state
            .server_compute_nodes
            .read()
            .await
            .get(sid)
            .map(|a| a.client.clone())
    } else {
        ctx.state.compute_node.read().await.clone()
    };

    let active_snap = match active_client {
        Some(client) => Some(client.status_snapshot().await),
        None => None,
    };

    let caps = if let Some(ref pol) = policy {
        pol.local_capabilities
    } else {
        *ctx.state.local_capabilities.read().await
    };

    let ws_state = active_snap
        .as_ref()
        .map(|s| s.ws_state.clone())
        .unwrap_or_else(|| "disconnected".to_string());
    let bound = binding.is_some() && has_token;
    let enabled = policy
        .as_ref()
        .map(|p| p.compute_enabled)
        .unwrap_or(active_snap.is_some());
    let connected = ws_state == "connected";
    let node_slug = binding
        .as_ref()
        .map(|b| b.node_slug.clone())
        .or_else(|| active_snap.as_ref().map(|s| s.slug.clone()));
    let active_jobs = active_snap.as_ref().map(|s| s.active_slots).unwrap_or(0);

    serde_json::json!({
        "bound": bound,
        "enabled": enabled,
        "connected": connected,
        "wsState": ws_state,
        "nodeSlug": node_slug,
        "serverId": resolved_sid,
        "capabilities": capabilities_to_ids(caps),
        "localCapabilities": caps,
        "activeJobs": active_jobs,
    })
}

fn prepare_ssh_upsert_payload(raw: Value) -> Value {
    let obj = raw.as_object();
    let id = obj
        .and_then(|m| m.get("id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| {
            let short: String = uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .chars()
                .take(12)
                .collect();
            format!("ssh-{short}")
        });
    let host = obj
        .and_then(|m| m.get("host"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let label = obj
        .and_then(|m| m.get("label").or_else(|| m.get("name")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| host.clone());
    let port = obj
        .and_then(|m| m.get("port"))
        .and_then(|v| v.as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(22);
    let user = obj
        .and_then(|m| m.get("user"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let identity_file = obj
        .and_then(|m| m.get("identity_file").or_else(|| m.get("identityFile")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let remote_socket_path = obj
        .and_then(|m| {
            m.get("remote_socket_path")
                .or_else(|| m.get("remoteSocketPath"))
        })
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| "/run/fdbase/edge.sock".to_string());
    let strict_host_key = obj
        .and_then(|m| m.get("strict_host_key").or_else(|| m.get("strictHostKey")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("strict");
    let tags = obj
        .and_then(|m| m.get("tags"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut out = serde_json::json!({
        "id": id,
        "label": label,
        "host": host,
        "port": port,
        "remote_socket_path": remote_socket_path,
        "strict_host_key": strict_host_key,
        "tags": tags,
    });
    if let Some(map) = out.as_object_mut() {
        if let Some(u) = user {
            map.insert("user".to_string(), Value::String(u));
        }
        if let Some(idf) = identity_file {
            map.insert("identity_file".to_string(), Value::String(idf));
        }
    }
    out
}

fn normalize_ssh_node(target: &SshNodeTarget, probe: Option<&Value>) -> Value {
    let mut out = serde_json::json!({
        "id": target.id,
        "label": target.label,
        "name": target.label,
        "host": target.host,
        "port": target.port,
        "user": target.user.clone().unwrap_or_default(),
        "identityFile": target.identity_file.as_ref().map(|p| p.to_string_lossy().to_string()),
        "remoteSocketPath": target.remote_socket_path,
        "strictHostKey": target.strict_host_key,
        "tags": target.tags,
    });
    if let Some(p) = probe
        && let Some(map) = out.as_object_mut()
    {
        map.insert(
            "reachable".to_string(),
            Value::Bool(
                p.get("reachable")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
            ),
        );
        map.insert(
            "remoteOs".to_string(),
            p.get("remote_os")
                .or_else(|| p.get("remoteOs"))
                .cloned()
                .unwrap_or(Value::Null),
        );
        map.insert(
            "remoteArch".to_string(),
            p.get("remote_arch")
                .or_else(|| p.get("remoteArch"))
                .cloned()
                .unwrap_or(Value::Null),
        );
        map.insert(
            "nodeInstalled".to_string(),
            Value::Bool(
                p.get("node_installed")
                    .or_else(|| p.get("nodeInstalled"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
            ),
        );
        map.insert(
            "nodeVersion".to_string(),
            p.get("node_version")
                .or_else(|| p.get("nodeVersion"))
                .cloned()
                .unwrap_or(Value::Null),
        );
        map.insert(
            "latencyMs".to_string(),
            p.get("latency_ms")
                .or_else(|| p.get("latencyMs"))
                .cloned()
                .unwrap_or(Value::Null),
        );
        map.insert(
            "error".to_string(),
            p.get("error").cloned().unwrap_or(Value::Null),
        );
    }
    out
}

fn normalize_fallback_profile(snapshot: &Value) -> Value {
    let profile = snapshot.get("profile").unwrap_or(snapshot);
    let health = snapshot.get("health");
    let health_state = health
        .and_then(|h| h.get("state"))
        .and_then(|v| v.as_str())
        .unwrap_or("healthy");
    let cooldown_until = health
        .and_then(|h| h.get("cooldown_until").or_else(|| h.get("cooldownUntil")))
        .cloned()
        .unwrap_or(Value::Null);
    let health_reason = health
        .and_then(|h| h.get("reason").or_else(|| h.get("remediation")))
        .cloned()
        .unwrap_or(Value::Null);
    let is_available = snapshot
        .get("is_available")
        .or_else(|| snapshot.get("isAvailable"))
        .or_else(|| snapshot.get("healthy"))
        .and_then(|v| v.as_bool())
        .unwrap_or(health_state == "healthy");
    let label = profile
        .get("label")
        .or_else(|| profile.get("name"))
        .cloned()
        .unwrap_or(Value::Null);
    let engine = profile
        .get("engine")
        .or_else(|| profile.get("provider"))
        .cloned()
        .unwrap_or(Value::Null);
    serde_json::json!({
        "id": profile.get("id").cloned().unwrap_or(Value::Null),
        "name": label.clone(),
        "label": label,
        "provider": engine.clone(),
        "engine": engine,
        "model": profile.get("model").cloned().unwrap_or(Value::Null),
        "billingMode": profile.get("billing_mode").or_else(|| profile.get("billingMode")).cloned().unwrap_or(Value::Null),
        "priority": profile.get("priority").and_then(|v| v.as_u64()).unwrap_or(0),
        "enabled": profile.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
        "healthy": is_available,
        "isAvailable": is_available,
        "healthState": health_state,
        "cooldownUntil": cooldown_until,
        "cooldownRemainingSecs": snapshot.get("cooldown_remaining_secs").or_else(|| snapshot.get("cooldownRemainingSecs")).cloned().unwrap_or(Value::Null),
        "healthReason": health_reason,
    })
}

fn json_first_str<'a>(val: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| val.get(*k).and_then(Value::as_str))
}

fn json_u64(val: &Value, key: &str) -> u64 {
    val.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn prepare_fallback_profiles_input(raw: Value) -> Value {
    let items = match raw {
        Value::Array(arr) => arr,
        Value::Object(mut obj) => obj
            .remove("profiles")
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    let mapped: Vec<Value> = items
        .into_iter()
        .enumerate()
        .map(|(idx, item)| {
            let id = json_first_str(&item, &["id"]).unwrap_or("").to_string();
            let engine = json_first_str(&item, &["engine", "provider"])
                .unwrap_or("")
                .to_string();
            let label = json_first_str(&item, &["label", "name"])
                .unwrap_or(&id)
                .to_string();
            let priority = item
                .get("priority")
                .and_then(Value::as_u64)
                .unwrap_or(idx as u64);
            let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            let mut out = serde_json::json!({
                "id": id, "engine": engine, "label": label, "priority": priority, "enabled": enabled,
            });
            if let Some(map) = out.as_object_mut() {
                if let Some(m) = item.get("model").filter(|v| !v.is_null()) {
                    map.insert("model".to_string(), m.clone());
                }
                if let Some(bm) = item
                    .get("billing_mode")
                    .or_else(|| item.get("billingMode"))
                    .filter(|v| !v.is_null())
                {
                    map.insert("billing_mode".to_string(), bm.clone());
                }
            }
            out
        })
        .collect();
    Value::Array(mapped)
}

fn normalize_usage_limit(snap: &Value) -> Value {
    let windows = snap
        .get("windows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let total_input = json_u64(snap, "totalInputTokens");
    let total_output = json_u64(snap, "totalOutputTokens");
    let total_cache = json_u64(snap, "totalCacheReadTokens");
    let fallback_used = total_input
        .saturating_add(total_output)
        .saturating_add(total_cache);
    let primary = windows.first();
    let used_tokens = primary
        .and_then(|w| w.get("usedTokens").and_then(Value::as_u64))
        .or_else(|| snap.get("usedTokens").and_then(Value::as_u64))
        .unwrap_or(fallback_used);
    let pick = |pk: &str, sk: &str| {
        primary
            .and_then(|w| w.get(pk))
            .or_else(|| snap.get(sk))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let window_label = primary
        .and_then(|w| w.get("windowName").and_then(Value::as_str))
        .or_else(|| snap.get("windowLabel").and_then(Value::as_str))
        .unwrap_or("total");

    serde_json::json!({
        "provider": snap.get("provider").cloned().unwrap_or(Value::Null),
        "profileId": snap.get("profileId").cloned().unwrap_or(Value::Null),
        "available": snap.get("available").and_then(Value::as_bool).unwrap_or(false),
        "source": snap.get("source").cloned().unwrap_or(Value::Null),
        "usedTokens": used_tokens,
        "limitTokens": pick("limitTokens", "limitTokens"),
        "windowLabel": window_label,
        "utilizationPct": primary.and_then(|w| w.get("utilizationPct")).cloned().unwrap_or(Value::Null),
        "resetAt": pick("resetAt", "resetAt"),
        "totalInputTokens": total_input,
        "totalOutputTokens": total_output,
        "totalCacheReadTokens": total_cache,
        "totalCostUsd": snap.get("totalCostUsd").cloned().unwrap_or(Value::Null),
        "collectedAt": snap.get("collectedAt").cloned().unwrap_or(Value::Null),
        "stale": snap.get("stale").and_then(|v| v.as_bool()).unwrap_or(false),
        "windows": windows,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Method;
    use tempfile::tempdir;

    #[test]
    fn vault_key_scope_blocks_internal_namespaces() {
        assert!(is_allowed_vault_key("server:local:token"));
        assert!(is_allowed_vault_key("app:theme"));
        assert!(is_allowed_vault_key("session:jwt"));
        assert!(!is_allowed_vault_key("ipc:token"));
        assert!(!is_allowed_vault_key("node:default:token"));
        assert!(!is_allowed_vault_key(""));
    }

    #[test]
    fn validate_deep_link_returns_structured_json() {
        let ok: Value = serde_json::from_str(
            &Edge::validate_deep_link("fdb://eng/pages/doc/hello".to_string()).expect("ok"),
        )
        .expect("json");
        assert_eq!(ok["valid"], true);
        assert_eq!(ok["kind"], "resource");
        assert_eq!(ok["route"], "/spaces/eng/resources/pages/doc/hello");

        let bad: Value = serde_json::from_str(
            &Edge::validate_deep_link("fdb://pair?origin=https://ok.test&token=leak".to_string())
                .expect("bad"),
        )
        .expect("json");
        assert_eq!(bad["valid"], false);
        assert_eq!(bad["errorCode"], "FORBIDDEN_CREDENTIAL_PARAM");
    }

    #[tokio::test]
    async fn live_edge_context_in_memory_servers_vault_and_trust_roundtrip() {
        let dir = tempdir().expect("tempdir");
        let ws = tempdir().expect("ws tempdir");
        std::fs::write(ws.path().join("readme.md"), "in-process nshm").expect("write");

        let ctx = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("1.0.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("start context");

        // Zero-socket in-memory health check.
        let health = ctx
            .dispatch_in_memory(Method::GET, "/health", None)
            .await
            .expect("health");
        assert_eq!(health["status"], "ok");
        assert_eq!(health["tls_provider"], "ring");

        // Add server with secret token stored in encrypted keystore.
        let added = ctx
            .dispatch_in_memory(
                Method::POST,
                "/v1/servers",
                Some(serde_json::json!({
                    "id": "srv-1",
                    "name": "Local Dev",
                    "url": "http://127.0.0.1:8080",
                    "apiToken": "tok_secret_123456"
                })),
            )
            .await
            .expect("add server");
        assert_eq!(added["id"], "srv-1");
        assert_eq!(added["hasToken"], true);

        let secret = get_secret_async(&ctx.state.credentials, "server:srv-1:token")
            .await
            .expect("get secret")
            .expect("some");
        assert_eq!(secret.as_str(), "tok_secret_123456");

        // Trust folder + cap-std read.
        ctx.state
            .folder_trust
            .grant(ws.path(), FolderTrustLevel::ReadOnly, None, "test")
            .expect("grant");
        let handle = ctx
            .workspace_caps
            .resolve_handle(&ctx.state.folder_trust, &ws.path().to_string_lossy())
            .expect("resolve handle");
        let read = ctx
            .workspace_caps
            .read_file(&ctx.state.folder_trust, &handle, "readme.md", None)
            .expect("read");
        assert_eq!(read.content, "in-process nshm");

        // PIPL redline: voiceprint MUST be hard-rejected.
        let pipl_err = crate::audio::start_capture(
            &ctx.audio,
            &ctx.state,
            &ctx.audio_capture_meta,
            NshAudioStartInput {
                enable_cross_meeting_voiceprint: true,
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
        assert_eq!(pipl_err.0, "PERMISSION_DENIED");

        // Real interactive PTY edge-case verification: CJK UTF-8 output, SIGWINCH resize,
        // Ctrl-C interrupt, burst output, and zero-zombie process-group cleanup.
        #[cfg(unix)]
        {
            ctx.state
                .folder_trust
                .grant(ws.path(), FolderTrustLevel::Standard, None, "test")
                .expect("grant standard for pty");
            let info = ctx
                .state
                .pty_manager
                .spawn(
                    PtySpawnConfig {
                        session_id: None,
                        cwd: ws.path().to_path_buf(),
                        command: Some("/bin/sh".to_string()),
                        args: Vec::new(),
                        cols: 80,
                        rows: 24,
                        env: HashMap::new(),
                        worktree_id: None,
                    },
                    &ctx.state.folder_trust,
                )
                .expect("spawn pty");
            let mut rx = ctx
                .state
                .pty_manager
                .subscribe(&info.session_id)
                .expect("subscribe pty");

            // Resize (SIGWINCH) + CJK UTF-8 echo + Ctrl-C interrupt + burst lines.
            ctx.state
                .pty_manager
                .resize(&info.session_id, 120, 40)
                .expect("resize pty");
            ctx.state
                .pty_manager
                .write_input(
                    &info.session_id,
                    "echo 你好世界_PTY_CJK\nfor i in 1 2 3 4 5; do echo BURST_$i; done\nsleep 30\n"
                        .as_bytes(),
                )
                .expect("write commands");

            let mut collected = String::new();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
            while std::time::Instant::now() < deadline {
                match tokio::time::timeout(std::time::Duration::from_millis(300), rx.recv()).await {
                    Ok(Ok(PtyEvent::Output { data_b64, .. })) => {
                        if let Ok(bytes) = BASE64.decode(&data_b64) {
                            collected.push_str(&String::from_utf8_lossy(&bytes));
                            if collected.contains("你好世界_PTY_CJK")
                                && collected.contains("BURST_5")
                            {
                                break;
                            }
                        }
                    }
                    Ok(Ok(PtyEvent::Exited { .. })) | Err(_) => break,
                    Ok(Err(_)) => continue,
                }
            }
            assert!(
                collected.contains("你好世界_PTY_CJK") && collected.contains("BURST_5"),
                "expected CJK + burst PTY output, got: {collected:?}"
            );

            // Send Ctrl-C (\x03) to interrupt `sleep 30`, then close & verify zero zombies.
            let _ = ctx.state.pty_manager.write_input(&info.session_id, b"\x03");
            let closed = ctx
                .state
                .pty_manager
                .close(&info.session_id)
                .expect("close pty");
            assert!(closed);
            // Verify process group is completely reaped (kill(pid, 0) == -1).
            let alive_after_close = unsafe { libc::kill(info.pid as libc::pid_t, 0) == 0 };
            assert!(!alive_after_close, "PTY pid {} leaked as zombie", info.pid);
        }

        ctx.shutdown().await;
    }

    #[tokio::test]
    async fn watch_add_local_dir_worktree_base_ref_node_bind_ssh_probe_run_start_and_voice_dictation()
     {
        let dir = tempdir().expect("tempdir");
        let watch_dir = tempdir().expect("watch dir");
        let repo_dir = tempdir().expect("git repo dir");

        // Initialize a real git repo for worktree creation + diff tests.
        let git_ok = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(repo_dir.path())
                .env("GIT_AUTHOR_NAME", "FDBase Test")
                .env("GIT_AUTHOR_EMAIL", "test@fdbase.local")
                .env("GIT_COMMITTER_NAME", "FDBase Test")
                .env("GIT_COMMITTER_EMAIL", "test@fdbase.local")
                .status()
                .expect("run git");
            assert!(status.success(), "git {args:?} failed");
        };
        git_ok(&["init", "-b", "main"]);
        std::fs::write(repo_dir.path().join("README.md"), "hello worktree\n").expect("write");
        git_ok(&["add", "README.md"]);
        git_ok(&["commit", "-m", "initial"]);

        let ctx = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("1.2.3".to_string()),
            file_keystore: true,
        })
        .await
        .expect("start context");

        // 1. Grant trust + sync allowed_roots -> worktree_create succeeds with baseBranch -> baseRef!
        ctx.state
            .folder_trust
            .grant(repo_dir.path(), FolderTrustLevel::Standard, None, "test")
            .expect("grant repo");
        ctx.sync_allowed_roots_from_trust()
            .await
            .expect("sync allowed_roots");

        let wt_payload = prepare_worktree_create_payload(serde_json::json!({
            "repoRoot": repo_dir.path().to_string_lossy(),
            "threadId": "thr-smoke-1",
            "baseBranch": "main",
        }));
        assert_eq!(wt_payload["baseRef"], "main");
        let wt_created = ctx
            .dispatch_in_memory(Method::POST, "/v1/worktrees/create", Some(wt_payload))
            .await
            .expect("worktree create must not fail with ALLOWED_ROOTS_EMPTY");
        assert_eq!(wt_created["threadId"], "thr-smoke-1");
        assert_eq!(wt_created["baseRef"], "main");

        // Modify a file inside the worktree and verify normalize_worktree_diff builds non-empty patch.
        let wt_path = PathBuf::from(wt_created["worktreePath"].as_str().expect("wt path"));
        std::fs::write(wt_path.join("README.md"), "hello worktree\nline 2\n").expect("edit wt");
        let raw_diff = ctx
            .dispatch_in_memory(
                Method::POST,
                "/v1/worktrees/diff",
                Some(serde_json::json!({
                    "repoRoot": repo_dir.path().to_string_lossy(),
                    "threadId": "thr-smoke-1",
                })),
            )
            .await
            .expect("worktree diff");
        let norm_diff = normalize_worktree_diff(&raw_diff);
        assert!(
            norm_diff["patch"]
                .as_str()
                .expect("patch str")
                .contains("+line 2"),
            "expected unified diff patch, got: {norm_diff}"
        );
        assert!(norm_diff["stats"]["added"].as_u64().unwrap_or(0) >= 1);

        // 2. watch_add: accepts localDir AND legacy localPath/path aliases, normalizes cleanly.
        let watch_payload = prepare_watch_add_payload(
            serde_json::json!({
                "path": watch_dir.path().to_string_lossy(),
                "mode": "audio_import",
            }),
            "local",
        );
        assert!(watch_payload.get("localDir").is_some());
        assert!(watch_payload.get("localPath").is_none());
        assert_eq!(watch_payload["syncMode"], "audio_import");
        let added_watch = ctx
            .dispatch_in_memory(Method::POST, "/v1/watch/folders", Some(watch_payload))
            .await
            .expect("add watch folder");
        let norm_watch = normalize_watch_folder(&added_watch);
        assert_eq!(norm_watch["syncMode"], "audio_import");
        assert!(
            norm_watch["localDir"]
                .as_str()
                .expect("localDir")
                .ends_with(
                    watch_dir
                        .path()
                        .file_name()
                        .expect("fname")
                        .to_str()
                        .expect("utf8")
                )
        );

        // 3. run_start: serverId defaults safely to "local" (not 403 TOOL_GROUP_DISABLED),
        //    AND non-loopback http:// server is strictly blocked with INSECURE_ORIGIN!
        let run_local = prepare_run_start_payload(
            serde_json::json!({
                "agentId": "nonexistent-engine-check-authz",
                "prompt": "hi",
                "cwd": repo_dir.path().to_string_lossy(),
                "threadId": "conv-1",
            }),
            &resolve_default_server_id(&ctx).await,
        );
        assert_eq!(run_local["serverId"], "local");
        assert_eq!(run_local["engine"], "nonexistent-engine-check-authz");
        assert_eq!(run_local["conversationId"], "conv-1");
        let local_err = ctx
            .dispatch_in_memory(Method::POST, "/v1/runs/start", Some(run_local))
            .await
            .expect_err("unknown engine fails after passing capability check");
        assert_ne!(
            local_err.0, "TOOL_GROUP_DISABLED",
            "local serverId must not fail closed with TOOL_GROUP_DISABLED"
        );

        // Register a non-loopback http:// server -> MUST still be rejected with INSECURE_ORIGIN.
        ctx.dispatch_in_memory(
            Method::POST,
            "/v1/servers",
            Some(serde_json::json!({
                "id": "insecure-http",
                "name": "Insecure Remote",
                "url": "http://192.0.2.10:8080",
            })),
        )
        .await
        .expect("add insecure server");
        let run_insec = prepare_run_start_payload(
            serde_json::json!({
                "agentId": "claude",
                "prompt": "hi",
                "cwd": repo_dir.path().to_string_lossy(),
                "serverId": "insecure-http",
            }),
            "local",
        );
        let insec_err = ctx
            .dispatch_in_memory(Method::POST, "/v1/runs/start", Some(run_insec))
            .await
            .expect_err("insecure remote http:// must be blocked");
        assert_eq!(insec_err.0, "INSECURE_ORIGIN");

        // 4. node_bind + capabilities persistence -> build_compute_node_status reflects bound & caps.
        ctx.dispatch_in_memory(
            Method::POST,
            "/v1/servers",
            Some(serde_json::json!({
                "id": "srv-https",
                "name": "Secure Remote",
                "url": "https://team.fdbase.test",
            })),
        )
        .await
        .expect("add https server");
        ctx.dispatch_in_memory(
            Method::POST,
            "/v1/node/bind",
            Some(serde_json::json!({
                "serverId": "srv-https",
                "slug": "mac-studio",
                "nodeToken": "ntok_valid_secret_987",
            })),
        )
        .await
        .expect("bind node");
        let caps = parse_local_capabilities_from_json(
            &serde_json::json!({ "capabilities": ["local_cli", "local_llm", "worktree_exec"] }),
            LocalCapabilities::default(),
        )
        .expect("parse caps");
        ctx.dispatch_in_memory(
            Method::POST,
            "/v1/node/capabilities",
            Some(serde_json::json!({
                "serverId": "srv-https",
                "localCapabilities": caps,
            })),
        )
        .await
        .expect("set caps");
        let node_st = build_compute_node_status(&ctx, Some("srv-https")).await;
        assert_eq!(node_st["bound"], true);
        assert_eq!(node_st["nodeSlug"], "mac-studio");
        assert_eq!(node_st["localCapabilities"]["localCliAgents"], true);
        assert_eq!(node_st["localCapabilities"]["localModelBridge"], true);
        assert_eq!(node_st["localCapabilities"]["localFiles"], true);

        // 5. ssh_upsert + normalize_ssh_node preserves metadata when merged with probe result.
        let ssh_body = prepare_ssh_upsert_payload(serde_json::json!({
            "id": "gpu-box",
            "name": "Office GPU",
            "host": "10.0.0.15",
            "port": 2222,
            "user": "dev",
        }));
        let saved_ssh = ctx
            .dispatch_in_memory(Method::POST, "/v1/ssh/nodes", Some(ssh_body))
            .await
            .expect("upsert ssh");
        let target: SshNodeTarget = serde_json::from_value(saved_ssh).expect("ssh target");
        let merged = normalize_ssh_node(
            &target,
            Some(&serde_json::json!({
                "reachable": true,
                "remote_os": "Linux",
                "remote_arch": "x86_64",
                "node_installed": true,
                "node_version": "0.1.0",
                "latency_ms": 14,
            })),
        );
        assert_eq!(merged["id"], "gpu-box");
        assert_eq!(merged["label"], "Office GPU");
        assert_eq!(merged["name"], "Office GPU");
        assert_eq!(merged["host"], "10.0.0.15");
        assert_eq!(merged["port"], 2222);
        assert_eq!(merged["user"], "dev");
        assert_eq!(merged["reachable"], true);
        assert_eq!(merged["remoteOs"], "Linux");
        assert_eq!(merged["latencyMs"], 14);

        // 6. Voice dictation status & dispatch + event shape.
        let mut ev_rx = ctx.state.events_tx.subscribe();
        let vd_status = ctx
            .dispatch_in_memory(Method::GET, "/v1/voice/dictation/status", None)
            .await
            .expect("voice status");
        assert_eq!(vd_status["readyForDispatch"], true);
        let vd_disp = ctx
            .dispatch_in_memory(
                Method::POST,
                "/v1/voice/dictation/dispatch",
                Some(serde_json::json!({
                    "transcript": "Refactor the auth middleware",
                    "cwd": repo_dir.path().to_string_lossy(),
                    "threadId": "thr-smoke-1",
                })),
            )
            .await
            .expect("voice dispatch");
        assert_eq!(vd_disp["accepted"], true);
        assert_eq!(vd_disp["prompt"], "Refactor the auth middleware");
        let ev = tokio::time::timeout(std::time::Duration::from_secs(1), ev_rx.recv())
            .await
            .expect("event timeout")
            .expect("event recv");
        assert_eq!(ev.kind, "voice_dictation_dispatched");
        assert_eq!(ev.payload["prompt"], "Refactor the auth middleware");

        // 7. Fallback profile & usage limit normalizers produce flat non-undefined shapes.
        let fb_norm = normalize_fallback_profile(&serde_json::json!({
            "profile": {
                "id": "p1",
                "engine": "claude",
                "label": "Claude Primary",
                "model": "claude-sonnet-4",
                "priority": 0,
                "enabled": true
            },
            "health": {
                "state": "quota_cooldown",
                "cooldown_until": "2027-01-01T01:00:00Z",
                "reason": "429",
                "recorded_at": "2027-01-01T00:00:00Z"
            },
            "is_available": false,
            "cooldown_remaining_secs": 1800
        }));
        assert_eq!(fb_norm["id"], "p1");
        assert_eq!(fb_norm["name"], "Claude Primary");
        assert_eq!(fb_norm["provider"], "claude");
        assert_eq!(fb_norm["healthy"], false);
        assert_eq!(fb_norm["healthState"], "quota_cooldown");
        assert_eq!(fb_norm["cooldownUntil"], "2027-01-01T01:00:00Z");

        let ul_norm = normalize_usage_limit(&serde_json::json!({
            "provider": "claude",
            "available": true,
            "source": "claudeStatsCache",
            "windows": [{
                "windowName": "5h",
                "windowSeconds": 18000,
                "usedTokens": 4500,
                "limitTokens": 100000,
                "usedRequests": 3,
                "utilizationPct": 4.5,
                "resetAt": "2027-01-01T05:00:00Z"
            }],
            "totalInputTokens": 3000,
            "totalOutputTokens": 1500,
            "totalCacheReadTokens": 0,
            "collectedAt": "2027-01-01T00:00:00Z",
            "stale": false
        }));
        assert_eq!(ul_norm["provider"], "claude");
        assert_eq!(ul_norm["usedTokens"], 4500);
        assert_eq!(ul_norm["limitTokens"], 100000);
        assert_eq!(ul_norm["windowLabel"], "5h");
        assert_eq!(ul_norm["resetAt"], "2027-01-01T05:00:00Z");

        // 8. servers_probe OIDC providers forwarding via local mock HTTP server.
        let mock_app = axum::Router::new()
            .route(
                "/api/v1/capabilities",
                axum::routing::get(|| async {
                    axum::Json(serde_json::json!({
                        "status": "ok",
                        "server_version": "0.9.0",
                        "brand_name": "FDBase Test"
                    }))
                }),
            )
            .route(
                "/api/v1/auth/oidc/providers",
                axum::routing::get(|| async {
                    axum::Json(serde_json::json!([
                        { "id": "00000000-0000-0000-0000-000000000001", "slug": "okta", "display_name": "Okta SSO" }
                    ]))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock oidc server");
        let port = listener.local_addr().expect("addr").port();
        let srv_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });
        let origin = format!("http://127.0.0.1:{port}");
        let probe_raw = ctx
            .dispatch_in_memory(
                Method::POST,
                "/v1/servers/probe",
                Some(serde_json::json!({ "url": origin })),
            )
            .await
            .expect("probe mock server");
        let oidc_providers = fetch_public_oidc_providers(&origin, None).await;
        let probe_norm = build_probe_response_json(&probe_raw, &origin, oidc_providers);
        assert_eq!(probe_norm["reachable"], true);
        assert_eq!(probe_norm["version"], "0.9.0");
        assert_eq!(probe_norm["oidcProviders"][0]["slug"], "okta");
        assert_eq!(probe_norm["oidcProviders"][0]["name"], "Okta SSO");
        srv_handle.abort();

        ctx.shutdown().await;
    }
}
