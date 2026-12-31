//! Native Rust OIDC Loopback PKCE (S256) login manager.
//!
//! Replaces legacy Electron `oidc-loopback.ts`:
//! - Binds an ephemeral `127.0.0.1:0` HTTP/1.1 listener via `tokio::net::TcpListener`.
//! - Generates S256 PKCE (`Zeroizing<String>` verifier + SHA-256 base64url challenge).
//! - Serves `GET /cb?code=...&origin=...` with strict Host check, origin match, CSP headers,
//!   and Tone UI bilingual HTML completion page.
//! - Exchanges code via `POST {origin}/api/v1/auth/desktop/exchange` (respecting pinned TLS SPKI),
//!   stores the bearer token directly in `IpcAppState.credentials`, and emits `oidc_auth_result`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use url::Url;
use zeroize::Zeroizing;

use edge_core::credentials::set_secret_async;
use edge_core::ipc::IpcAppState;
use edge_core::tls::build_http_client;

use crate::deep_link::normalize_server_origin;

const DEFAULT_OIDC_TIMEOUT_MS: u64 = 5 * 60_000;
const MAX_HTTP_REQ_BYTES: usize = 8192;
const LOOPBACK_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OidcStartResult {
    pub server_id: String,
    pub origin: String,
    pub login_url: String,
    pub loopback_port: u16,
    pub code_challenge: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OidcLoginResult {
    pub ok: bool,
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_detail: Option<String>,
}

struct PendingOidcFlow {
    server_id: String,
    origin: String,
    pinned_spki: Option<String>,
    code_verifier: Zeroizing<String>,
    port: u16,
    expires_at: Instant,
    cancel: CancellationToken,
    exchanging: bool,
}

pub struct OidcLoopbackManager {
    pending: Arc<Mutex<Option<PendingOidcFlow>>>,
}

impl Default for OidcLoopbackManager {
    fn default() -> Self {
        Self::new()
    }
}

impl OidcLoopbackManager {
    pub fn new() -> Self {
        Self {
            pending: Arc::new(Mutex::new(None)),
        }
    }

    /// Generates an S256 PKCE `(verifier, challenge)` pair.
    pub fn generate_pkce_pair() -> (Zeroizing<String>, String) {
        let mut raw = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut raw);
        let verifier = Zeroizing::new(URL_SAFE_NO_PAD.encode(raw));
        let digest = Sha256::digest(verifier.as_bytes());
        let challenge = URL_SAFE_NO_PAD.encode(digest);
        (verifier, challenge)
    }

    /// Starts a new OIDC PKCE loopback listener and returns the external browser login URL.
    pub async fn start_login(
        &self,
        state: Arc<IpcAppState>,
        server_id: String,
        provider_slug: String,
        timeout_ms: Option<u64>,
    ) -> Result<OidcStartResult, (&'static str, String)> {
        let slug = provider_slug.trim();
        if !is_valid_provider_slug(slug) {
            return Err(("INVALID_INPUT", "invalid OIDC provider slug".to_string()));
        }

        let (origin, pinned_spki) = {
            let servers = state.servers.read().await;
            let srv = servers.iter().find(|s| s.id == server_id).ok_or_else(|| {
                (
                    "SERVER_NOT_FOUND",
                    format!("server '{server_id}' not found"),
                )
            })?;
            let norm = normalize_server_origin(&srv.url).map_err(|e| ("INVALID_URL", e.message))?;
            (norm, srv.pinned_cert_spki_sha256.clone())
        };

        self.cancel_all().await;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| ("OIDC_FAILED", format!("loopback bind failed: {e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| ("OIDC_FAILED", format!("local_addr failed: {e}")))?
            .port();

        let (code_verifier, code_challenge) = Self::generate_pkce_pair();
        let timeout = Duration::from_millis(timeout_ms.unwrap_or(DEFAULT_OIDC_TIMEOUT_MS).max(500));
        let cancel = CancellationToken::new();

        {
            let mut guard = self.pending.lock().await;
            *guard = Some(PendingOidcFlow {
                server_id: server_id.clone(),
                origin: origin.clone(),
                pinned_spki,
                code_verifier,
                port,
                expires_at: Instant::now() + timeout,
                cancel: cancel.clone(),
                exchanging: false,
            });
        }

        let pending_ref = self.pending.clone();
        let state_ref = state.clone();
        let cancel_bg = cancel.clone();
        let sid_bg = server_id.clone();

        tokio::spawn(async move {
            let accept_loop = async {
                loop {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        break;
                    };
                    let done =
                        handle_loopback_conn(&mut stream, port, &pending_ref, &state_ref).await;
                    if done {
                        break;
                    }
                }
            };
            tokio::select! {
                _ = cancel_bg.cancelled() => {}
                _ = tokio::time::sleep(timeout) => {
                    let mut guard = pending_ref.lock().await;
                    if guard.as_ref().is_some_and(|f| f.port == port) {
                        *guard = None;
                        emit_oidc_result(&state_ref, OidcLoginResult {
                            ok: false,
                            server_id: sid_bg,
                            error_code: Some("OIDC_TIMEOUT".to_string()),
                            raw_detail: None,
                        });
                    }
                }
                _ = accept_loop => {}
            }
        });

        let encoded_slug: String = url::form_urlencoded::byte_serialize(slug.as_bytes()).collect();
        let encoded_chal: String =
            url::form_urlencoded::byte_serialize(code_challenge.as_bytes()).collect();
        let login_url = format!(
            "{origin}/api/v1/auth/oidc/{encoded_slug}/login?client=desktop&code_challenge={encoded_chal}&loopback_port={port}"
        );

        Ok(OidcStartResult {
            server_id,
            origin,
            login_url,
            loopback_port: port,
            code_challenge,
        })
    }

    /// Completes the active OIDC flow from a `fdb://auth-callback` deep link.
    pub async fn handle_deep_link_callback(
        &self,
        state: Arc<IpcAppState>,
        raw_origin: &str,
        raw_code: &str,
    ) -> OidcLoginResult {
        let cb_origin = match normalize_server_origin(raw_origin) {
            Ok(o) => o,
            Err(_) => {
                return OidcLoginResult {
                    ok: false,
                    server_id: String::new(),
                    error_code: Some("INVALID_URL".to_string()),
                    raw_detail: None,
                };
            }
        };
        let code = raw_code.trim();
        if !is_valid_oidc_code(code) {
            return OidcLoginResult {
                ok: false,
                server_id: String::new(),
                error_code: Some("INVALID_INPUT".to_string()),
                raw_detail: None,
            };
        }
        execute_pending_exchange(&self.pending, &state, Some(&cb_origin), None, code).await
    }

    /// Redeems a manually pasted OIDC authorization code for `server_id`.
    pub async fn redeem_manual_code(
        &self,
        state: Arc<IpcAppState>,
        server_id: &str,
        raw_code: &str,
    ) -> OidcLoginResult {
        let code = raw_code.trim();
        if !is_valid_oidc_code(code) {
            return OidcLoginResult {
                ok: false,
                server_id: server_id.to_string(),
                error_code: Some("INVALID_INPUT".to_string()),
                raw_detail: None,
            };
        }
        execute_pending_exchange(&self.pending, &state, None, Some(server_id), code).await
    }

    /// Cancels any active OIDC loopback flow (optionally filtered by `server_id`).
    pub async fn cancel(&self, server_id: Option<&str>) -> bool {
        let mut guard = self.pending.lock().await;
        let matches = match (guard.as_ref(), server_id) {
            (Some(f), Some(sid)) => f.server_id == sid,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if matches && let Some(flow) = guard.take() {
            flow.cancel.cancel();
            return true;
        }
        false
    }

    pub async fn cancel_all(&self) {
        let _ = self.cancel(None).await;
    }
}

async fn handle_loopback_conn(
    stream: &mut tokio::net::TcpStream,
    expected_port: u16,
    pending: &Arc<Mutex<Option<PendingOidcFlow>>>,
    state: &Arc<IpcAppState>,
) -> bool {
    let mut buf = vec![0u8; MAX_HTTP_REQ_BYTES];
    let n = match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf)).await {
        Ok(Ok(n)) if n > 0 => n,
        _ => return false,
    };
    let req_text = String::from_utf8_lossy(&buf[..n]);
    let mut lines = req_text.lines();
    let first_line = lines.next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");

    let mut host_hdr = String::new();
    let mut accept_lang = String::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("host") {
                host_hdr = v.trim().to_ascii_lowercase();
            } else if k.eq_ignore_ascii_case("accept-language") {
                accept_lang = v.trim().to_string();
            }
        }
    }

    if method != "GET" {
        let _ = write_http_response(
            stream,
            405,
            "Method Not Allowed",
            "text/plain; charset=utf-8",
            "Method Not Allowed",
        )
        .await;
        return false;
    }

    let zh = accept_lang.to_ascii_lowercase().contains("zh");
    if host_hdr != format!("127.0.0.1:{expected_port}") {
        let html = render_loopback_html(false, zh, Some("invalid_origin"));
        let _ = write_http_response(
            stream,
            400,
            "Bad Request",
            "text/html; charset=utf-8",
            &html,
        )
        .await;
        return false;
    }

    let Ok(parsed_url) = Url::parse(&format!("http://127.0.0.1:{expected_port}{raw_target}"))
    else {
        let html = render_loopback_html(false, zh, Some("missing_params"));
        let _ = write_http_response(
            stream,
            400,
            "Bad Request",
            "text/html; charset=utf-8",
            &html,
        )
        .await;
        return false;
    };
    if parsed_url.path() != "/cb" {
        let _ = write_http_response(
            stream,
            404,
            "Not Found",
            "text/plain; charset=utf-8",
            "Not Found",
        )
        .await;
        return false;
    }

    let code = parsed_url
        .query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.trim().to_string())
        .unwrap_or_default();
    let raw_origin = parsed_url
        .query_pairs()
        .find(|(k, _)| k == "origin")
        .map(|(_, v)| v.trim().to_string())
        .unwrap_or_default();
    if !is_valid_oidc_code(&code) || raw_origin.is_empty() {
        let html = render_loopback_html(false, zh, Some("missing_params"));
        let _ = write_http_response(
            stream,
            400,
            "Bad Request",
            "text/html; charset=utf-8",
            &html,
        )
        .await;
        return false;
    }
    let Ok(parsed_origin) = normalize_server_origin(&raw_origin) else {
        let html = render_loopback_html(false, zh, Some("invalid_origin"));
        let _ = write_http_response(
            stream,
            400,
            "Bad Request",
            "text/html; charset=utf-8",
            &html,
        )
        .await;
        return false;
    };

    let result = execute_pending_exchange(pending, state, Some(&parsed_origin), None, &code).await;
    if result.ok {
        let html = render_loopback_html(true, zh, None);
        let _ = write_http_response(stream, 200, "OK", "text/html; charset=utf-8", &html).await;
        true
    } else {
        let kind = match result.error_code.as_deref() {
            Some("ORIGIN_MISMATCH") => Some("origin_mismatch"),
            Some("OIDC_TIMEOUT") => Some("expired"),
            _ => Some("exchange_failed"),
        };
        let status = if kind == Some("origin_mismatch") {
            (403, "Forbidden")
        } else if kind == Some("expired") {
            (410, "Gone")
        } else {
            (400, "Bad Request")
        };
        let html = render_loopback_html(false, zh, kind);
        let _ = write_http_response(
            stream,
            status.0,
            status.1,
            "text/html; charset=utf-8",
            &html,
        )
        .await;
        false
    }
}

async fn execute_pending_exchange(
    pending: &Arc<Mutex<Option<PendingOidcFlow>>>,
    state: &Arc<IpcAppState>,
    expected_origin: Option<&str>,
    expected_server_id: Option<&str>,
    code: &str,
) -> OidcLoginResult {
    let (server_id, origin, pinned_spki, verifier) = {
        let mut guard = pending.lock().await;
        let Some(flow) = guard.as_mut() else {
            return OidcLoginResult {
                ok: false,
                server_id: expected_server_id.unwrap_or_default().to_string(),
                error_code: Some("OIDC_TIMEOUT".to_string()),
                raw_detail: None,
            };
        };
        if Instant::now() > flow.expires_at {
            let sid = flow.server_id.clone();
            flow.cancel.cancel();
            *guard = None;
            return OidcLoginResult {
                ok: false,
                server_id: sid,
                error_code: Some("OIDC_TIMEOUT".to_string()),
                raw_detail: None,
            };
        }
        if let Some(eo) = expected_origin
            && flow.origin != eo
        {
            return OidcLoginResult {
                ok: false,
                server_id: flow.server_id.clone(),
                error_code: Some("ORIGIN_MISMATCH".to_string()),
                raw_detail: None,
            };
        }
        if let Some(esid) = expected_server_id
            && flow.server_id != esid
        {
            return OidcLoginResult {
                ok: false,
                server_id: esid.to_string(),
                error_code: Some("ORIGIN_MISMATCH".to_string()),
                raw_detail: None,
            };
        }
        if flow.exchanging {
            return OidcLoginResult {
                ok: false,
                server_id: flow.server_id.clone(),
                error_code: Some("OIDC_FAILED".to_string()),
                raw_detail: Some("already_completed".to_string()),
            };
        }
        flow.exchanging = true;
        (
            flow.server_id.clone(),
            flow.origin.clone(),
            flow.pinned_spki.clone(),
            flow.code_verifier.clone(),
        )
    };

    let exchange_res = exchange_code_with_server(
        state,
        &server_id,
        &origin,
        pinned_spki.as_deref(),
        code,
        verifier.as_str(),
    )
    .await;

    let result = match exchange_res {
        Ok(()) => {
            let mut guard = pending.lock().await;
            if let Some(flow) = guard.take() {
                flow.cancel.cancel();
            }
            OidcLoginResult {
                ok: true,
                server_id,
                error_code: None,
                raw_detail: None,
            }
        }
        Err((err_code, detail)) => {
            let mut guard = pending.lock().await;
            if let Some(flow) = guard.as_mut() {
                flow.exchanging = false;
            }
            OidcLoginResult {
                ok: false,
                server_id,
                error_code: Some(err_code.to_string()),
                raw_detail: Some(detail),
            }
        }
    };
    emit_oidc_result(state, result.clone());
    result
}

async fn exchange_code_with_server(
    state: &Arc<IpcAppState>,
    server_id: &str,
    origin: &str,
    pinned_spki: Option<&str>,
    code: &str,
    code_verifier: &str,
) -> Result<(), (&'static str, String)> {
    let client = build_http_client(pinned_spki, Duration::from_secs(15), false)
        .map_err(|e| ("OIDC_FAILED", e.to_string()))?;
    let url = format!("{origin}/api/v1/auth/desktop/exchange");
    let resp = client
        .post(&url)
        .header("Accept", "application/json")
        .json(&serde_json::json!({
            "code": code,
            "code_verifier": code_verifier,
        }))
        .send()
        .await
        .map_err(|e| ("OIDC_FAILED", e.to_string()))?;
    if !resp.status().is_success() {
        return Err(("OIDC_FAILED", format!("HTTP {}", resp.status().as_u16())));
    }
    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| ("OIDC_FAILED", format!("invalid JSON: {e}")))?;
    let token = body
        .get("token")
        .or_else(|| body.get("access_token"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                "OIDC_FAILED",
                "missing token in exchange response".to_string(),
            )
        })?;

    set_secret_async(
        &state.credentials,
        &format!("server:{server_id}:token"),
        token,
    )
    .await
    .map_err(|e| ("OIDC_FAILED", e.to_string()))?;

    let snapshot = {
        let mut servers = state.servers.write().await;
        if let Some(srv) = servers.iter_mut().find(|s| s.id == server_id) {
            srv.has_token = true;
        }
        servers.clone()
    };
    state.persist_servers_async(snapshot).await;
    Ok(())
}

fn emit_oidc_result(state: &Arc<IpcAppState>, result: OidcLoginResult) {
    if let Ok(val) = serde_json::to_value(result) {
        state.emit_event("oidc_auth_result", val);
    }
}

async fn write_http_response(
    stream: &mut tokio::net::TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &str,
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         X-Frame-Options: DENY\r\n\
         Referrer-Policy: no-referrer\r\n\
         Content-Security-Policy: {LOOPBACK_CSP}\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.flush().await
}

fn render_loopback_html(ok: bool, zh: bool, error_kind: Option<&str>) -> String {
    let (title, heading, body) = if ok {
        if zh {
            (
                "FDBase 登录成功",
                "已登录到 FDBase",
                "验证已完成，可关闭此标签页并返回 FDBase 桌面端。",
            )
        } else {
            (
                "FDBase Sign-In",
                "Signed in to FDBase",
                "Sign-in complete. Close this tab and return to FDBase Desktop.",
            )
        }
    } else if matches!(error_kind, Some("origin_mismatch" | "invalid_origin")) {
        if zh {
            (
                "FDBase 登录失败",
                "无法完成登录",
                "登录验证信息不一致，请返回 FDBase 桌面端重试。",
            )
        } else {
            (
                "FDBase Sign-In Failed",
                "Sign-in failed",
                "Sign-in verification did not match. Return to FDBase Desktop to try again.",
            )
        }
    } else if error_kind == Some("expired") {
        if zh {
            (
                "FDBase 登录失败",
                "无法完成登录",
                "本次登录链接已过期，请返回 FDBase 桌面端重新登录。",
            )
        } else {
            (
                "FDBase Sign-In Failed",
                "Sign-in failed",
                "This sign-in link has expired. Return to FDBase Desktop to sign in again.",
            )
        }
    } else if zh {
        (
            "FDBase 登录失败",
            "无法完成登录",
            "登录未能完成，请返回 FDBase 桌面端重试。",
        )
    } else {
        (
            "FDBase Sign-In Failed",
            "Sign-in failed",
            "Sign-in could not be completed. Return to FDBase Desktop to try again.",
        )
    };
    let lang = if zh { "zh-CN" } else { "en" };
    format!(
        "<!doctype html><html lang=\"{lang}\"><head><meta charset=\"utf-8\"><title>{title}</title>\
         <style>:root{{color-scheme:light dark;font-family:system-ui,sans-serif;}}\
         body{{display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#ffffff;color:#111113;}}\
         @media(prefers-color-scheme:dark){{body{{background:#141416;color:#f4f4f5;}}.card{{background:#1c1c1f;border-color:#2a2a2f;}}}}\
         .card{{max-width:380px;padding:24px;border:1px solid #e4e4e7;border-radius:16px;background:#f8f8f9;text-align:center;}}\
         h1{{margin:0 0 8px;font-size:18px;}}p{{margin:0;font-size:13px;opacity:.78;}}</style></head>\
         <body><main class=\"card\"><h1>{heading}</h1><p>{body}</p></main></body></html>"
    )
}

fn is_valid_provider_slug(slug: &str) -> bool {
    let b = slug.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
}

fn is_valid_oidc_code(code: &str) -> bool {
    !code.is_empty() && code.len() <= 512 && !code.bytes().any(|b| b < 0x20 || b == 0x7f)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_pair_is_s256_url_safe() {
        let (verifier, challenge) = OidcLoopbackManager::generate_pkce_pair();
        assert_eq!(verifier.len(), 43);
        assert_eq!(challenge.len(), 43);
        let recomputed = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        assert_eq!(challenge, recomputed);
    }
}
