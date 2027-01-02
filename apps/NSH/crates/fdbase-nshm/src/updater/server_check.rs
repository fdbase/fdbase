//! Connected FDBase server `/api/v1/updater/check` & `/api/v1/updater/releases` check flow.

use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use serde_json::Value;

use edge_core::compute_node::read_reqwest_body_bounded;
use edge_core::desktop_ops::{
    attach_server_auth_and_origin, build_same_origin_http_client, is_same_server_origin,
};
use edge_core::ipc::IpcAppState;

use super::crypto::{extract_release_artifact, resolve_updater_server};
use super::{
    DesktopUpdaterManager, DesktopUpdaterPhase, DesktopUpdaterStatus, MAX_UPDATER_JSON_BYTES,
    UpdaterCheckRequest,
};

impl DesktopUpdaterManager {
    pub(super) async fn check_server_updater_endpoint(
        &self,
        state: &Arc<IpcAppState>,
        req: &UpdaterCheckRequest,
    ) -> Result<DesktopUpdaterStatus, (&'static str, String)> {
        let resolved = resolve_updater_server(
            state,
            req.server_id.as_deref(),
            req.server_url.as_deref(),
            req.bearer_token.as_deref(),
        )
        .await;

        let (server_url, bearer, pinned_spki) = match resolved {
            Ok(v) => v,
            Err(_) => {
                let snap = {
                    let mut st = self.status.write().await;
                    st.phase = DesktopUpdaterPhase::Unconfigured;
                    st.latest_version = None;
                    st.update_available = false;
                    st.artifact_url = None;
                    st.expected_sha256 = None;
                    st.notes_md.clear();
                    st.published_at = None;
                    st.source_url = None;
                    st.server_version = None;
                    st.server_update_available = false;
                    st.message = Some("No desktop update manifest URL configured".to_string());
                    st.last_checked_at = Some(Utc::now().to_rfc3339());
                    st.error = None;
                    st.clone()
                };
                self.persist_status(&snap);
                self.emit_status(&snap);
                return Ok(snap);
            }
        };

        let client = build_same_origin_http_client(
            &server_url,
            pinned_spki.as_deref(),
            Duration::from_secs(15),
        )
        .map_err(|e| ("UPDATER_HTTP_ERROR", e.to_string()))?;

        let check_url = format!("{server_url}/api/v1/updater/check");
        let resp = match attach_server_auth_and_origin(
            client
                .get(&check_url)
                .header(reqwest::header::ACCEPT, "application/json"),
            &server_url,
            bearer.as_deref(),
            None,
            true,
        )
        .send()
        .await
        {
            Ok(r) => r,
            Err(err) => {
                return self
                    .fail_check(Some(check_url), "UPDATER_CHECK_FAILED", err.to_string())
                    .await;
            }
        };

        if !is_same_server_origin(resp.url().as_str(), &server_url) {
            return Err((
                "ORIGIN_MISMATCH",
                "updater redirect escaped server origin".into(),
            ));
        }
        if !resp.status().is_success() {
            return self
                .fail_check(
                    Some(check_url),
                    "UPDATER_CHECK_FAILED",
                    format!("updater check HTTP {}", resp.status().as_u16()),
                )
                .await;
        }

        let bytes = read_reqwest_body_bounded(resp, MAX_UPDATER_JSON_BYTES)
            .await
            .map_err(|e| ("UPDATER_CHECK_FAILED", e.to_string()))?;
        let body: Value = serde_json::from_slice(&bytes)
            .map_err(|e| ("UPDATER_INVALID_RESPONSE", e.to_string()))?;

        let server_status = body
            .get("status")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let server_current_version = body
            .get("current_version")
            .or_else(|| body.get("currentVersion"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let update_available = body
            .get("update_available")
            .or_else(|| body.get("updateAvailable"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let latest_version = body
            .get("latest_version")
            .or_else(|| body.get("latestVersion"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let notes_md = body
            .get("notes_md")
            .or_else(|| body.get("notesMd"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let channel = body
            .get("channel")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let published_at = body
            .get("published_at")
            .or_else(|| body.get("publishedAt"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let source_url = body
            .get("source_url")
            .or_else(|| body.get("sourceUrl"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let checked_at = body
            .get("checked_at")
            .or_else(|| body.get("checkedAt"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| Utc::now().to_rfc3339());
        let server_message = body
            .get("message")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        if server_status == Some("check_failed") {
            let msg = server_message.unwrap_or_else(|| "Update check failed on server".to_string());
            let snap = {
                let mut st = self.status.write().await;
                st.phase = DesktopUpdaterPhase::Error;
                st.update_available = false;
                st.source_url = source_url;
                st.server_version = server_current_version;
                st.server_update_available = false;
                st.message = Some(msg.clone());
                st.error = Some(msg.clone());
                st.last_checked_at = Some(checked_at);
                st.clone()
            };
            self.persist_status(&snap);
            self.emit_status(&snap);
            self.emit_failed_event(
                None,
                DesktopUpdaterPhase::Checking,
                "UPDATER_CHECK_FAILED",
                &msg,
            );
            return Err(("UPDATER_CHECK_FAILED", msg));
        }

        // CRITICAL: Never mark UpToDate when no manifest was verified (unconfigured or missing latest_version).
        let is_unconfigured = server_status == Some("unconfigured")
            || (!update_available && latest_version.is_none());
        if is_unconfigured {
            let snap = {
                let mut st = self.status.write().await;
                st.phase = DesktopUpdaterPhase::Unconfigured;
                st.latest_version = None;
                st.update_available = false;
                st.channel = channel;
                st.notes_md.clear();
                st.published_at = None;
                st.artifact_url = None;
                st.expected_sha256 = None;
                st.source_url = source_url;
                st.server_version = server_current_version;
                st.server_update_available = false;
                st.message = Some(
                    server_message
                        .unwrap_or_else(|| "No update manifest URL configured".to_string()),
                );
                st.last_checked_at = Some(checked_at);
                st.error = None;
                st.clone()
            };
            self.persist_status(&snap);
            self.emit_status(&snap);
            return Ok(snap);
        }

        let (mut artifact_url, mut expected_sha256) = (None, None);
        if update_available {
            let rel_url = format!("{server_url}/api/v1/updater/releases?limit=1");
            if let Ok(rel_resp) = attach_server_auth_and_origin(
                client
                    .get(&rel_url)
                    .header(reqwest::header::ACCEPT, "application/json"),
                &server_url,
                bearer.as_deref(),
                None,
                true,
            )
            .send()
            .await
                && rel_resp.status().is_success()
                && let Ok(rel_bytes) =
                    read_reqwest_body_bounded(rel_resp, MAX_UPDATER_JSON_BYTES).await
                && let Ok(Value::Array(releases)) = serde_json::from_slice::<Value>(&rel_bytes)
                && let Some(first) = releases.first()
            {
                let (u, s) = extract_release_artifact(first, &server_url);
                artifact_url = u;
                expected_sha256 = s;
            }
        }

        let snap = {
            let mut st = self.status.write().await;
            st.phase = if update_available {
                DesktopUpdaterPhase::Available
            } else {
                DesktopUpdaterPhase::UpToDate
            };
            st.latest_version = latest_version;
            st.update_available = update_available;
            st.channel = channel;
            st.notes_md = notes_md;
            st.published_at = published_at;
            st.artifact_url = artifact_url;
            st.expected_sha256 = expected_sha256;
            st.source_url = source_url.or(Some(check_url));
            st.server_version = server_current_version;
            st.server_update_available = update_available;
            st.message = server_message;
            st.last_checked_at = Some(checked_at);
            st.error = None;
            st.clone()
        };
        self.persist_status(&snap);
        self.emit_status(&snap);
        if snap.update_available {
            self.emit_available_event(&snap);
        }
        Ok(snap)
    }
}
