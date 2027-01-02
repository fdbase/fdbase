//! ADR-0010 10% desktop updater configuration layer (`set_config`) and thin `lib.rs` bridge
//! dispatch helpers so `fdbase-nshm/src/lib.rs` stays strictly thin.

use crate::runtime::LiveEdgeContext;

use super::crypto::{
    compute_effective_source_url, compute_has_public_key, parse_ed25519_public_key,
    validate_artifact_download_url,
};
use super::{
    DEFAULT_DESKTOP_UPDATE_MANIFEST_URL, DesktopUpdaterManager, DesktopUpdaterPhase,
    DesktopUpdaterStatus, UpdaterCheckRequest, UpdaterConfigRequest, UpdaterDownloadRequest,
    UpdaterRestartRequest, UpdaterRestartResult,
};

impl DesktopUpdaterManager {
    /// Persists or resets optional custom desktop update manifest URL and Ed25519 public key
    /// overrides in `<data_dir>/updater-state.json` (`0600`) (ADR-0010 10% configuration layer).
    pub async fn set_config(
        &self,
        req: UpdaterConfigRequest,
    ) -> Result<DesktopUpdaterStatus, (&'static str, String)> {
        let (next_url, next_key) = if req.reset_to_default {
            (None, None)
        } else {
            let url = req
                .manifest_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if let Some(ref u) = url {
                validate_artifact_download_url(u)?;
            }
            let key = req
                .manifest_public_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if let Some(ref k) = key {
                parse_ed25519_public_key(k).map_err(|e| ("INVALID_INPUT", e))?;
            }
            (url, key)
        };

        let snap = {
            let mut st = self.status.write().await;
            st.custom_manifest_url = next_url;
            st.custom_manifest_public_key = next_key;
            st.default_source_url = DEFAULT_DESKTOP_UPDATE_MANIFEST_URL.to_string();
            st.effective_source_url =
                compute_effective_source_url(st.custom_manifest_url.as_deref());
            st.has_public_key = compute_has_public_key(st.custom_manifest_public_key.as_deref());
            st.phase = DesktopUpdaterPhase::Idle;
            st.latest_version = None;
            st.update_available = false;
            st.artifact_url = None;
            st.expected_sha256 = None;
            st.downloaded_path = None;
            st.verified_sha256 = None;
            st.error = None;
            st.message = None;
            st.clone()
        };
        self.persist_status(&snap);
        self.emit_status(&snap);
        Ok(snap)
    }
}

fn parse_optional_json<T: Default + serde::de::DeserializeOwned>(
    raw: Option<String>,
) -> Result<T, (String, String)> {
    match raw.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() => serde_json::from_str(s)
            .map_err(|e| ("INVALID_INPUT".to_string(), format!("invalid JSON: {e}"))),
        _ => Ok(T::default()),
    }
}

fn parse_required_json<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, (String, String)> {
    serde_json::from_str(raw)
        .map_err(|e| ("INVALID_INPUT".to_string(), format!("invalid JSON: {e}")))
}

pub(crate) async fn bridge_config_set(
    ctx: &LiveEdgeContext,
    req_json: String,
) -> Result<DesktopUpdaterStatus, (String, String)> {
    let req: UpdaterConfigRequest = parse_required_json(&req_json)?;
    ctx.updater
        .set_config(req)
        .await
        .map_err(|(c, m)| (c.to_string(), m))
}

pub(crate) async fn bridge_check(
    ctx: &LiveEdgeContext,
    req_json: Option<String>,
) -> Result<DesktopUpdaterStatus, (String, String)> {
    let req: UpdaterCheckRequest = parse_optional_json(req_json)?;
    ctx.updater
        .check_updates(&ctx.state, req)
        .await
        .map_err(|(c, m)| (c.to_string(), m))
}

pub(crate) async fn bridge_download_and_verify(
    ctx: &LiveEdgeContext,
    req_json: String,
) -> Result<DesktopUpdaterStatus, (String, String)> {
    let req: UpdaterDownloadRequest = parse_required_json(&req_json)?;
    ctx.updater
        .download_and_verify(&ctx.state, req)
        .await
        .map_err(|(c, m)| (c.to_string(), m))
}

pub(crate) async fn bridge_trigger_restart(
    ctx: &LiveEdgeContext,
    req_json: Option<String>,
) -> Result<UpdaterRestartResult, (String, String)> {
    let req: UpdaterRestartRequest = parse_optional_json(req_json)?;
    let dry_run = req.dry_run;
    let out = ctx
        .updater
        .trigger_restart(req)
        .await
        .map_err(|(c, m)| (c.to_string(), m))?;
    if !dry_run {
        ctx.shutdown().await;
    }
    Ok(out)
}
