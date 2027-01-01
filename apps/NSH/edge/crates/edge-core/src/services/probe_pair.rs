//! Workspace server reachability probe & `fdb://pair` pairing-code preview service.

use std::time::Duration;

use crate::compute_node::read_reqwest_body_bounded;
use crate::ipc::{
    IpcAppState, PreviewPairRequest, ProbeServerRequest, classify_reqwest_probe_error,
    normalize_probe_origin, resolve_effective_server_pin,
};
use crate::tls::build_http_client;

pub async fn probe_server(state: &IpcAppState, req: ProbeServerRequest) -> serde_json::Value {
    let t0 = std::time::Instant::now();
    let origin = match normalize_probe_origin(&req.url) {
        Ok(u) => u,
        Err(detail) => {
            return serde_json::json!({
                "ok": false,
                "reachable": false,
                "healthy": false,
                "url": req.url.trim(),
                "latencyMs": 0,
                "errorCode": "INVALID_URL",
                "rawDetail": detail,
            });
        }
    };
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(5_000).clamp(300, 30_000));
    let pinned = resolve_effective_server_pin(
        state,
        req.pinned_cert_spki_sha256.as_deref(),
        req.server_id.as_deref(),
        &origin,
    )
    .await;
    let client = match build_http_client(pinned.as_deref(), timeout, true) {
        Ok(c) => c,
        Err(err) => {
            return serde_json::json!({
                "ok": false,
                "reachable": false,
                "healthy": false,
                "url": origin,
                "latencyMs": t0.elapsed().as_millis() as u64,
                "errorCode": "CERT_INVALID",
                "certError": true,
                "rawDetail": err.to_string(),
            });
        }
    };

    let cap_url = format!("{origin}/api/v1/capabilities");
    let mut resp = match client
        .get(&cap_url)
        .header("Accept", "application/json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let (code, cert_err, detail) = classify_reqwest_probe_error(&err, pinned.is_some());
            let mut out = serde_json::json!({
                "ok": false,
                "reachable": false,
                "healthy": false,
                "url": origin,
                "latencyMs": t0.elapsed().as_millis() as u64,
                "errorCode": code,
                "rawDetail": detail,
            });
            if cert_err && let Some(obj) = out.as_object_mut() {
                obj.insert("certError".to_string(), serde_json::Value::Bool(true));
            }
            return out;
        }
    };

    if resp.status().is_redirection() {
        return serde_json::json!({
            "ok": false,
            "reachable": false,
            "healthy": false,
            "url": origin,
            "status": resp.status().as_u16(),
            "latencyMs": t0.elapsed().as_millis() as u64,
            "errorCode": "ORIGIN_MISMATCH",
            "rawDetail": "redirect_origin_mismatch",
        });
    }

    if !resp.status().is_success() {
        let health_url = format!("{origin}/api/v1/health");
        if let Ok(fallback) = client
            .get(&health_url)
            .header("Accept", "application/json")
            .send()
            .await
        {
            if fallback.status().is_redirection() {
                return serde_json::json!({
                    "ok": false,
                    "reachable": false,
                    "healthy": false,
                    "url": origin,
                    "status": fallback.status().as_u16(),
                    "latencyMs": t0.elapsed().as_millis() as u64,
                    "errorCode": "ORIGIN_MISMATCH",
                    "rawDetail": "redirect_origin_mismatch",
                });
            }
            resp = fallback;
        }
    }

    let status_code = resp.status().as_u16();
    let is_ok = resp.status().is_success();
    let raw_body = read_reqwest_body_bounded(resp, 256 * 1024)
        .await
        .unwrap_or_default();
    let parsed_opt = serde_json::from_slice::<serde_json::Value>(&raw_body).ok();
    if is_ok {
        let is_valid_fdbase = parsed_opt
            .as_ref()
            .and_then(|v| v.as_object())
            .is_some_and(|obj| {
                const FDBASE_PROBE_KEYS: &[&str] = &[
                    "status",
                    "ok",
                    "healthy",
                    "version",
                    "server_version",
                    "serverVersion",
                    "api_version",
                    "apiVersion",
                    "min_desktop_version",
                    "minDesktopVersion",
                    "protocol_version",
                    "protocolVersion",
                    "service",
                    "brand_name",
                    "brandName",
                ];
                FDBASE_PROBE_KEYS.iter().any(|k| obj.contains_key(*k))
            });
        if !is_valid_fdbase {
            return serde_json::json!({
                "ok": false,
                "reachable": true,
                "healthy": false,
                "url": origin,
                "status": status_code,
                "latencyMs": t0.elapsed().as_millis() as u64,
                "code": "NOT_FDBASE",
                "errorCode": "NOT_FDBASE",
                "message": "Server responded with HTTP 200 but did not return a valid FDBase JSON capabilities/health payload",
                "rawDetail": "not_fdbase_json",
            });
        }
    }
    let parsed = parsed_opt.unwrap_or_default();

    let str_field = |snake: &str, camel: &str| -> Option<String> {
        parsed
            .get(snake)
            .or_else(|| parsed.get(camel))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    };

    let server_version =
        str_field("server_version", "serverVersion").or_else(|| str_field("version", "version"));
    let brand_name = str_field("brand_name", "brandName");
    let min_desktop_version = str_field("min_desktop_version", "minDesktopVersion");
    let hard_block_below = str_field("hard_block_below", "hardBlockBelow");
    let desktop_update_feed_url = str_field("desktop_update_feed_url", "desktopUpdateFeedUrl");

    let mut out = serde_json::json!({
        "ok": is_ok,
        "reachable": true,
        "healthy": is_ok,
        "url": origin,
        "status": status_code,
        "latencyMs": t0.elapsed().as_millis() as u64,
    });
    if let Some(obj) = out.as_object_mut() {
        if let Some(b) = brand_name {
            obj.insert("brandName".to_string(), serde_json::Value::String(b));
        }
        if let Some(v) = server_version {
            obj.insert("version".to_string(), serde_json::Value::String(v.clone()));
            obj.insert("serverVersion".to_string(), serde_json::Value::String(v));
        }
        if let Some(m) = min_desktop_version {
            obj.insert(
                "minDesktopVersion".to_string(),
                serde_json::Value::String(m),
            );
        }
        if let Some(h) = hard_block_below {
            obj.insert("hardBlockBelow".to_string(), serde_json::Value::String(h));
        }
        if let Some(f) = desktop_update_feed_url {
            obj.insert(
                "desktopUpdateFeedUrl".to_string(),
                serde_json::Value::String(f),
            );
        }
        if !is_ok {
            obj.insert(
                "errorCode".to_string(),
                serde_json::Value::String(format!("HTTP_{status_code}")),
            );
            obj.insert(
                "rawDetail".to_string(),
                serde_json::Value::String(format!("HTTP {status_code}")),
            );
        }
    }
    out
}

pub async fn preview_pair(state: &IpcAppState, req: PreviewPairRequest) -> serde_json::Value {
    let origin = match normalize_probe_origin(&req.url) {
        Ok(u) => u,
        Err(detail) => {
            return serde_json::json!({
                "ok": false,
                "previewError": "INVALID_URL",
                "rawDetail": detail,
            });
        }
    };
    let code = req.code.trim();
    if code.is_empty() {
        return serde_json::json!({
            "ok": false,
            "previewError": "INVALID_INPUT",
            "rawDetail": "pair code is required",
        });
    }
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(5_000).clamp(300, 30_000));
    let pinned = resolve_effective_server_pin(
        state,
        req.pinned_cert_spki_sha256.as_deref(),
        req.server_id.as_deref(),
        &origin,
    )
    .await;
    let client = match build_http_client(pinned.as_deref(), timeout, true) {
        Ok(c) => c,
        Err(err) => {
            return serde_json::json!({
                "ok": false,
                "previewError": "CERT_INVALID",
                "rawDetail": err.to_string(),
            });
        }
    };

    let preview_url = format!("{origin}/api/v1/auth/pair-codes/preview");
    let resp = match client
        .post(&preview_url)
        .header("Accept", "application/json")
        .header("Origin", &origin)
        .json(&serde_json::json!({ "code": code }))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let (err_code, _cert_err, detail) =
                classify_reqwest_probe_error(&err, pinned.is_some());
            return serde_json::json!({
                "ok": false,
                "previewError": err_code,
                "rawDetail": detail,
            });
        }
    };

    if resp.status().is_redirection() {
        return serde_json::json!({
            "ok": false,
            "previewError": "ORIGIN_MISMATCH",
            "rawDetail": "redirect_origin_mismatch",
        });
    }
    if !resp.status().is_success() {
        let sc = resp.status().as_u16();
        return serde_json::json!({
            "ok": false,
            "previewError": format!("HTTP_{sc}"),
            "rawDetail": format!("HTTP {sc}"),
        });
    }

    let raw_body = read_reqwest_body_bounded(resp, 128 * 1024)
        .await
        .unwrap_or_default();
    let parsed: serde_json::Value = serde_json::from_slice(&raw_body).unwrap_or_default();
    let str_field = |snake: &str, camel: &str| -> Option<String> {
        parsed
            .get(snake)
            .or_else(|| parsed.get(camel))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    };

    let mut preview = serde_json::Map::new();
    if let Some(v) = str_field("org_name", "orgName") {
        preview.insert("orgName".to_string(), serde_json::Value::String(v));
    }
    if let Some(v) = str_field("username", "username") {
        preview.insert("username".to_string(), serde_json::Value::String(v));
    }
    if let Some(v) = str_field("display_name", "displayName") {
        preview.insert("displayName".to_string(), serde_json::Value::String(v));
    }
    if let Some(v) = str_field("origin", "origin") {
        preview.insert("origin".to_string(), serde_json::Value::String(v));
    }
    if let Some(v) = str_field("expires_at", "expiresAt") {
        preview.insert("expiresAt".to_string(), serde_json::Value::String(v));
    }

    serde_json::json!({
        "ok": true,
        "preview": serde_json::Value::Object(preview),
    })
}
