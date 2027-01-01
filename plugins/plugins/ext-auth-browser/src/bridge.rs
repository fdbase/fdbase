//! Local authenticated browser bridge adapters (CDP proxy, ego-browser, and dry-run mock).

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::RwLock;

/// Maximum extracted text length returned by `extract_text`.
pub const MAX_EXTRACT_CHARS: usize = 32_768;

/// Errors returned by a browser bridge adapter.
#[derive(Debug, Error)]
pub enum BridgeError {
    #[error("invalid bridge configuration: {0}")]
    InvalidConfig(String),

    #[error("bridge HTTP transport failed: {0}")]
    Transport(String),

    #[error("bridge returned error status {status}: {body}")]
    RemoteStatus { status: u16, body: String },

    #[error("bridge returned malformed response: {0}")]
    MalformedResponse(String),
}

/// Supported local authenticated browser bridge modes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgeMode {
    /// Local `ego-browser` HTTP action proxy (`POST /v1/actions/{action}`).
    EgoBrowser,
    /// Local Chrome DevTools Protocol (CDP) HTTP bridge (`POST /cdp/action`).
    CdpProxy,
    /// Deterministic in-memory dry-run bridge for offline verification and tests.
    DryRun,
}

impl BridgeMode {
    /// Parses a bridge mode string from environment or configuration.
    pub fn parse(raw: &str) -> Result<Self, BridgeError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "ego_browser" | "ego-browser" => Ok(Self::EgoBrowser),
            "cdp_proxy" | "cdp-proxy" | "cdp" => Ok(Self::CdpProxy),
            "dry_run" | "dry-run" | "mock" => Ok(Self::DryRun),
            other => Err(BridgeError::InvalidConfig(format!(
                "unsupported AUTH_BROWSER_BRIDGE_MODE '{other}' (expected ego_browser, cdp_proxy, or dry_run)"
            ))),
        }
    }
}

/// Connection settings for the local authenticated browser bridge.
#[derive(Debug, Clone)]
pub struct BridgeConfig {
    pub mode: BridgeMode,
    pub endpoint: String,
    pub bearer_token: Option<String>,
    pub timeout: Duration,
}

impl BridgeConfig {
    /// Builds a validated [`BridgeConfig`].
    pub fn new(
        mode: BridgeMode,
        endpoint: impl Into<String>,
        bearer_token: Option<String>,
        timeout_secs: u64,
    ) -> Result<Self, BridgeError> {
        let endpoint = endpoint.into().trim().trim_end_matches('/').to_string();
        if mode != BridgeMode::DryRun
            && !endpoint.starts_with("http://")
            && !endpoint.starts_with("https://")
        {
            return Err(BridgeError::InvalidConfig(format!(
                "bridge endpoint '{endpoint}' must start with http:// or https://"
            )));
        }
        let clamped_timeout = timeout_secs.clamp(1, 120);
        Ok(Self {
            mode,
            endpoint,
            bearer_token: bearer_token.filter(|t| !t.trim().is_empty()),
            timeout: Duration::from_secs(clamped_timeout),
        })
    }
}

/// Boxed async result returned by [`BrowserBridge`] operations.
pub type BridgeFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, BridgeError>> + Send + 'a>>;

/// Abstract adapter communicating with a local authenticated browser bridge.
pub trait BrowserBridge: Send + Sync {
    fn open_url<'a>(&'a self, url: &'a str, tab_id: Option<&'a str>) -> BridgeFuture<'a, Value>;
    fn snapshot_page<'a>(
        &'a self,
        tab_id: Option<&'a str>,
        include_hidden: bool,
    ) -> BridgeFuture<'a, Value>;
    fn click_element<'a>(
        &'a self,
        selector: &'a str,
        tab_id: Option<&'a str>,
    ) -> BridgeFuture<'a, Value>;
    fn fill_input<'a>(
        &'a self,
        selector: &'a str,
        value: &'a str,
        clear_first: bool,
        tab_id: Option<&'a str>,
    ) -> BridgeFuture<'a, Value>;
    fn extract_text<'a>(
        &'a self,
        selector: Option<&'a str>,
        max_chars: usize,
        tab_id: Option<&'a str>,
    ) -> BridgeFuture<'a, Value>;
}

/// HTTP client bridge targeting a local `ego-browser` or CDP proxy endpoint.
pub struct HttpBrowserBridge {
    config: BridgeConfig,
    http: reqwest::Client,
}

impl HttpBrowserBridge {
    /// Creates a new [`HttpBrowserBridge`] from a validated [`BridgeConfig`].
    pub fn new(config: BridgeConfig) -> Result<Self, BridgeError> {
        let http = reqwest::Client::builder()
            .timeout(config.timeout)
            .build()
            .map_err(|err| BridgeError::Transport(format!("build reqwest client: {err}")))?;
        Ok(Self { config, http })
    }

    async fn post_action(&self, action: &str, payload: Value) -> Result<Value, BridgeError> {
        let (url, body) = match self.config.mode {
            BridgeMode::EgoBrowser => (
                format!("{}/v1/actions/{action}", self.config.endpoint),
                payload,
            ),
            BridgeMode::CdpProxy => (
                format!("{}/cdp/action", self.config.endpoint),
                json!({
                    "action": action,
                    "params": payload,
                }),
            ),
            BridgeMode::DryRun => {
                return Err(BridgeError::InvalidConfig(
                    "HttpBrowserBridge cannot be used in dry_run mode".into(),
                ));
            }
        };

        let mut req = self.http.post(&url).json(&body);
        if let Some(ref token) = self.config.bearer_token {
            req = req.bearer_auth(token);
        }

        let resp = req
            .send()
            .await
            .map_err(|err| BridgeError::Transport(format!("POST {url} failed: {err}")))?;
        let status = resp.status().as_u16();
        let text = resp
            .text()
            .await
            .map_err(|err| BridgeError::Transport(format!("read bridge body: {err}")))?;
        if !(200..300).contains(&status) {
            return Err(BridgeError::RemoteStatus { status, body: text });
        }
        serde_json::from_str(&text)
            .map_err(|err| BridgeError::MalformedResponse(format!("invalid JSON body: {err}")))
    }
}

impl BrowserBridge for HttpBrowserBridge {
    fn open_url<'a>(&'a self, url: &'a str, tab_id: Option<&'a str>) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            self.post_action("open_url", json!({ "url": url, "tab_id": tab_id }))
                .await
        })
    }

    fn snapshot_page<'a>(
        &'a self,
        tab_id: Option<&'a str>,
        include_hidden: bool,
    ) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            self.post_action(
                "snapshot_page",
                json!({ "tab_id": tab_id, "include_hidden": include_hidden }),
            )
            .await
        })
    }

    fn click_element<'a>(
        &'a self,
        selector: &'a str,
        tab_id: Option<&'a str>,
    ) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            self.post_action(
                "click_element",
                json!({ "selector": selector, "tab_id": tab_id }),
            )
            .await
        })
    }

    fn fill_input<'a>(
        &'a self,
        selector: &'a str,
        value: &'a str,
        clear_first: bool,
        tab_id: Option<&'a str>,
    ) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            self.post_action(
                "fill_input",
                json!({
                    "selector": selector,
                    "value": value,
                    "clear_first": clear_first,
                    "tab_id": tab_id,
                }),
            )
            .await
        })
    }

    fn extract_text<'a>(
        &'a self,
        selector: Option<&'a str>,
        max_chars: usize,
        tab_id: Option<&'a str>,
    ) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            let capped = max_chars.clamp(1, MAX_EXTRACT_CHARS);
            self.post_action(
                "extract_text",
                json!({
                    "selector": selector,
                    "max_chars": capped,
                    "tab_id": tab_id,
                }),
            )
            .await
        })
    }
}

#[derive(Debug, Default)]
struct DryRunState {
    current_url: String,
    tab_id: String,
    inputs: Vec<(String, String)>,
    clicks: Vec<String>,
}

/// Deterministic in-memory bridge used in `dry_run` mode and unit tests.
pub struct DryRunBrowserBridge {
    state: RwLock<DryRunState>,
}

impl DryRunBrowserBridge {
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: RwLock::new(DryRunState {
                current_url: "about:blank".to_string(),
                tab_id: "tab-dryrun-1".to_string(),
                inputs: Vec::new(),
                clicks: Vec::new(),
            }),
        }
    }
}

impl Default for DryRunBrowserBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserBridge for DryRunBrowserBridge {
    fn open_url<'a>(&'a self, url: &'a str, tab_id: Option<&'a str>) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            let mut st = self.state.write().await;
            st.current_url = url.to_string();
            if let Some(tid) = tab_id {
                st.tab_id = tid.to_string();
            }
            Ok(json!({
                "mode": "dry_run",
                "tab_id": st.tab_id,
                "url": st.current_url,
                "status": "navigated",
            }))
        })
    }

    fn snapshot_page<'a>(
        &'a self,
        tab_id: Option<&'a str>,
        include_hidden: bool,
    ) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            let st = self.state.read().await;
            Ok(json!({
                "mode": "dry_run",
                "tab_id": tab_id.unwrap_or(&st.tab_id),
                "url": st.current_url,
                "include_hidden": include_hidden,
                "elements": [
                    { "ref": "@e1", "role": "textbox", "name": "Search" },
                    { "ref": "@e2", "role": "button", "name": "Submit" }
                ],
                "filled_inputs": st.inputs.len(),
                "clicks": st.clicks.len(),
            }))
        })
    }

    fn click_element<'a>(
        &'a self,
        selector: &'a str,
        tab_id: Option<&'a str>,
    ) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            let mut st = self.state.write().await;
            st.clicks.push(selector.to_string());
            Ok(json!({
                "mode": "dry_run",
                "tab_id": tab_id.unwrap_or(&st.tab_id),
                "url": st.current_url,
                "clicked": selector,
            }))
        })
    }

    fn fill_input<'a>(
        &'a self,
        selector: &'a str,
        value: &'a str,
        clear_first: bool,
        tab_id: Option<&'a str>,
    ) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            let mut st = self.state.write().await;
            st.inputs.push((selector.to_string(), value.to_string()));
            Ok(json!({
                "mode": "dry_run",
                "tab_id": tab_id.unwrap_or(&st.tab_id),
                "url": st.current_url,
                "selector": selector,
                "clear_first": clear_first,
                "chars_written": value.chars().count(),
            }))
        })
    }

    fn extract_text<'a>(
        &'a self,
        selector: Option<&'a str>,
        max_chars: usize,
        tab_id: Option<&'a str>,
    ) -> BridgeFuture<'a, Value> {
        Box::pin(async move {
            let st = self.state.read().await;
            let raw = format!(
                "Dry-run page content for {} (selector={})",
                st.current_url,
                selector.unwrap_or("body")
            );
            let capped = max_chars.clamp(1, MAX_EXTRACT_CHARS);
            let text: String = raw.chars().take(capped).collect();
            Ok(json!({
                "mode": "dry_run",
                "tab_id": tab_id.unwrap_or(&st.tab_id),
                "url": st.current_url,
                "text": text,
            }))
        })
    }
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use super::*;

    #[test]
    fn bridge_config_parses_modes_and_validates_endpoints() -> Result<(), BridgeError> {
        assert_eq!(BridgeMode::parse("ego_browser")?, BridgeMode::EgoBrowser);
        assert_eq!(BridgeMode::parse("cdp")?, BridgeMode::CdpProxy);
        assert_eq!(BridgeMode::parse("dry_run")?, BridgeMode::DryRun);
        assert!(BridgeMode::parse("unknown").is_err());

        let ws_endpoint = format!("ws://{}:9222", Ipv4Addr::LOCALHOST);
        assert!(BridgeConfig::new(BridgeMode::EgoBrowser, ws_endpoint, None, 10).is_err());

        let http_endpoint = format!("{}://{}:9222/", "http", Ipv4Addr::LOCALHOST);
        let cfg = BridgeConfig::new(
            BridgeMode::CdpProxy,
            http_endpoint,
            Some("tok".to_string()),
            15,
        )?;
        assert_eq!(
            cfg.endpoint,
            format!("{}://{}:9222", "http", Ipv4Addr::LOCALHOST)
        );
        assert_eq!(cfg.timeout, Duration::from_secs(15));
        Ok(())
    }

    #[tokio::test]
    async fn dry_run_bridge_tracks_navigation_and_interactions() -> Result<(), BridgeError> {
        let bridge = DryRunBrowserBridge::new();
        let nav = bridge.open_url("https://github.com/org/repo", None).await?;
        assert_eq!(nav["url"], json!("https://github.com/org/repo"));

        let filled = bridge.fill_input("@e1", "fdbase", true, None).await?;
        assert_eq!(filled["chars_written"], json!(6));

        let clicked = bridge.click_element("@e2", None).await?;
        assert_eq!(clicked["clicked"], json!("@e2"));

        let snap = bridge.snapshot_page(None, false).await?;
        assert_eq!(snap["filled_inputs"], json!(1));
        assert_eq!(snap["clicks"], json!(1));

        let text = bridge.extract_text(Some("main"), 16, None).await?;
        let extracted = text["text"].as_str().unwrap_or_default();
        assert!(extracted.chars().count() <= 16);
        Ok(())
    }
}
