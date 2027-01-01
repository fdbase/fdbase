//! Security guard for external authenticated Browser MCP servers (C14).
//! Enforces `docs/contracts/browser-mcp-contract.md`: 20 `@eN` tools (10 RO / 10 RW),
//! blocks `file://` / unauthenticated loopback / `--no-sandbox`, bridges `ask_user` to L1 HITL.

use crate::compute_node::WsPermissionRequestParams;
use crate::error::{EdgeError, EdgeResult};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use url::Url;

pub const BROWSER_MCP_CONTRACT_VERSION: &str = "1.0";
pub const DEFAULT_HANDOVER_TIMEOUT_SECS: u64 = 300;
pub const MAX_HANDOVER_TIMEOUT_SECS: u64 = 300;
pub const MIN_LOOPBACK_AUTH_TOKEN_LEN: usize = 16;

/// Canonical 10 read-only semantic `@eN` tools (retained in Plan read-only mode).
pub const BROWSER_READ_ONLY_TOOLS: &[&str] = &[
    "browser_navigate",
    "browser_history",
    "browser_snapshot",
    "browser_read",
    "browser_scroll",
    "browser_wait",
    "browser_screenshot",
    "browser_tabs",
    "browser_downloads_list",
    "browser_ask_user",
];

/// Canonical 10 write/side-effect semantic `@eN` tools (stripped in Plan read-only mode).
pub const BROWSER_WRITE_TOOLS: &[&str] = &[
    "browser_click",
    "browser_fill",
    "browser_select",
    "browser_type_text",
    "browser_evaluate",
    "browser_upload",
    "browser_downloads_save",
    "browser_dialog",
    "browser_tab_manage",
    "browser_close",
];

const FORBIDDEN_LAUNCH_FLAGS: &[&str] = &[
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-sandbox",
    "--disable-web-security",
    "--allow-file-access-from-files",
    "--allow-universal-access-from-files",
    "--remote-allow-origins=*",
    "--remote-debugging-port",
    "--remote-debugging-pipe",
    "--remote-debugging-address=0.0.0.0",
    "--remote-debugging-address=::",
];

const FORBIDDEN_CDP_PORTS: &[u16] = &[9222, 9223, 9229];
const PASSWORD_INDICATORS: &[&str] = &[
    "password", "passwd", "pwd", "passcode", "secret", "otp", "totp", "cvv", "pin", "token",
    "api_key", "apikey",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserToolClass {
    ReadOnly,
    Write,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserSessionMode {
    ReadOnlyPlan,
    ReadWrite,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserMcpEndpointConfig {
    pub endpoint_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_token: Option<String>,
    #[serde(default)]
    pub launch_args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserHandoverRequest {
    pub reason: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    pub timeout_secs: u64,
}

impl BrowserHandoverRequest {
    /// Bridges `browser_ask_user` onto the existing L1 HITL permission request frame.
    #[must_use]
    pub fn to_ws_permission_request(
        &self,
        run_id: impl Into<String>,
        request_id: impl Into<String>,
        conversation_id: Option<String>,
        space_id: Option<String>,
    ) -> WsPermissionRequestParams {
        WsPermissionRequestParams {
            run_id: run_id.into(),
            request_id: request_id.into(),
            conversation_id,
            space_id,
            tool_name: Some("browser_ask_user".to_string()),
            summary: format!(
                "Browser human takeover ({}s timeout): {}",
                self.timeout_secs, self.reason
            ),
            payload: Some(serde_json::json!({
                "reason": self.reason, "prompt": self.prompt, "origin": self.origin,
                "timeout_secs": self.timeout_secs, "risk_level": "high",
                "require_password_cleanup_on_return": true, "require_history_reset_on_return": true,
            })),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BrowserGuardDecision {
    Allow { tool_class: BrowserToolClass },
    RequiresHitlHandover(BrowserHandoverRequest),
    Deny { code: &'static str, reason: String },
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordFieldDescriptor {
    pub input_type: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub autocomplete: String,
    #[serde(default)]
    pub aria_label: String,
    #[serde(default)]
    pub placeholder: String,
    #[serde(default)]
    pub in_open_shadow_root: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoverCleanupReport {
    pub script_succeeded: bool,
    pub cleared_password_fields: usize,
    pub cleared_shadow_fields: usize,
    pub remaining_sensitive_fields: usize,
    pub history_reset: bool,
    pub timed_out_reclaim: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandoverReturnAction {
    ResumeAgentControl,
    CloseTabAndRejectHandover { code: &'static str, reason: String },
}

#[must_use]
pub fn classify_browser_tool(tool_name: &str) -> Option<BrowserToolClass> {
    let t = tool_name.trim();
    if BROWSER_READ_ONLY_TOOLS.contains(&t) {
        Some(BrowserToolClass::ReadOnly)
    } else if BROWSER_WRITE_TOOLS.contains(&t) {
        Some(BrowserToolClass::Write)
    } else {
        None
    }
}

#[must_use]
pub fn allowed_browser_tools_for_mode(mode: BrowserSessionMode) -> Vec<&'static str> {
    match mode {
        BrowserSessionMode::ReadOnlyPlan => BROWSER_READ_ONLY_TOOLS.to_vec(),
        BrowserSessionMode::ReadWrite => BROWSER_READ_ONLY_TOOLS
            .iter()
            .chain(BROWSER_WRITE_TOOLS)
            .copied()
            .collect(),
    }
}

#[must_use]
pub fn is_loopback_host(host: &str) -> bool {
    let c = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    matches!(c.as_str(), "localhost" | "::1" | "0:0:0:0:0:0:0:1")
        || c.parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn sandbox_err(code: &'static str, msg: impl Into<String>) -> EdgeError {
    EdgeError::Sandbox {
        code,
        message: msg.into(),
    }
}

fn opt_str_arg<'a>(v: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    v.get(key)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn parse_clean_url(raw: &str, code: &'static str) -> EdgeResult<Url> {
    let t = raw.trim();
    if t.is_empty() || t.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(sandbox_err(code, "URL must be clean and non-empty"));
    }
    let parsed = Url::parse(t).map_err(|e| sandbox_err(code, format!("invalid URL: {e}")))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(sandbox_err(code, "URL must not contain embedded userinfo"));
    }
    Ok(parsed)
}

/// Hard-blocks `--no-sandbox` and other sandbox-weakening browser launch flags.
pub fn validate_browser_launch_args(args: &[String]) -> EdgeResult<()> {
    for raw in args {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        if t.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(sandbox_err(
                "UNSAFE_BROWSER_LAUNCH_ARG",
                "control chars in launch arg",
            ));
        }
        let low = t.to_ascii_lowercase();
        if FORBIDDEN_LAUNCH_FLAGS
            .iter()
            .any(|f| low == *f || low.starts_with(&format!("{f}=")))
        {
            return Err(sandbox_err(
                "UNSAFE_BROWSER_LAUNCH_ARG",
                format!("forbidden flag '{t}'"),
            ));
        }
    }
    Ok(())
}

fn validate_http_target(
    parsed: &Url,
    allow_loopback: bool,
    insecure_code: &'static str,
) -> EdgeResult<()> {
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme == "file" {
        return Err(sandbox_err(
            "FORBIDDEN_FILE_SCHEME",
            "file:// navigation is strictly forbidden",
        ));
    }
    if scheme != "https" && scheme != "http" {
        return Err(sandbox_err(
            "FORBIDDEN_URL_SCHEME",
            format!("scheme '{scheme}:' is forbidden"),
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| sandbox_err(insecure_code, "URL missing host"))?;
    if is_loopback_host(host) {
        if parsed
            .port()
            .is_some_and(|p| FORBIDDEN_CDP_PORTS.contains(&p))
            || !allow_loopback
        {
            return Err(sandbox_err(
                "UNAUTHENTICATED_LOOPBACK_PORT",
                "unauthenticated loopback or direct CDP port is forbidden",
            ));
        }
    } else if scheme != "https" {
        return Err(sandbox_err(
            insecure_code,
            format!("cleartext http:// to '{host}' is blocked"),
        ));
    }
    Ok(())
}

/// Validates an external Browser MCP endpoint (blocks `file://`, unauthenticated loopback/CDP,
/// cleartext remote HTTP, and `--no-sandbox`).
pub fn validate_browser_mcp_endpoint(config: &BrowserMcpEndpointConfig) -> EdgeResult<Url> {
    validate_browser_launch_args(&config.launch_args)?;
    let parsed = parse_clean_url(&config.endpoint_url, "INVALID_BROWSER_ENDPOINT")?;
    let token = config
        .auth_token
        .as_deref()
        .map(str::trim)
        .unwrap_or_default();
    let strong_auth =
        token.len() >= MIN_LOOPBACK_AUTH_TOKEN_LEN && !token.bytes().any(|b| b < 0x20 || b == 0x7f);
    validate_http_target(&parsed, strong_auth, "INSECURE_BROWSER_ENDPOINT")?;
    Ok(parsed)
}

/// Validates a navigation URL (blocks `file://`, unsafe schemes, userinfo, unauthenticated loopback).
pub fn validate_navigation_url(
    raw_url: &str,
    allow_authenticated_loopback: bool,
    endpoint_auth_present: bool,
) -> EdgeResult<String> {
    let parsed = parse_clean_url(raw_url, "INVALID_NAVIGATION_URL")?;
    validate_http_target(
        &parsed,
        allow_authenticated_loopback && endpoint_auth_present,
        "INSECURE_NAVIGATION_SCHEME",
    )?;
    Ok(parsed.to_string())
}

/// Evaluates a single Browser MCP tool call against mode, URL, and L1 HITL handover guardrails.
#[must_use]
pub fn evaluate_browser_tool_call(
    mode: BrowserSessionMode,
    tool_name: &str,
    args: &serde_json::Value,
    endpoint_auth_present: bool,
) -> BrowserGuardDecision {
    let Some(tool_class) = classify_browser_tool(tool_name) else {
        return BrowserGuardDecision::Deny {
            code: "UNKNOWN_BROWSER_TOOL",
            reason: format!("tool '{tool_name}' is not in the 20-tool contract"),
        };
    };
    if mode == BrowserSessionMode::ReadOnlyPlan && tool_class == BrowserToolClass::Write {
        return BrowserGuardDecision::Deny {
            code: "READ_ONLY_MODE_WRITE_BLOCKED",
            reason: format!("write tool '{tool_name}' is blocked in ReadOnlyPlan mode"),
        };
    }
    if tool_name == "browser_navigate"
        || (tool_name == "browser_tab_manage" && opt_str_arg(args, "url").is_some())
    {
        let raw_url = opt_str_arg(args, "url").unwrap_or_default();
        if let Err(EdgeError::Sandbox { code, message }) =
            validate_navigation_url(raw_url, false, endpoint_auth_present)
        {
            return BrowserGuardDecision::Deny {
                code,
                reason: message,
            };
        }
    }
    if tool_name == "browser_ask_user" {
        let origin = opt_str_arg(args, "origin").map(ToString::to_string);
        if let Some(ref o) = origin
            && let Err(EdgeError::Sandbox { code, message }) =
                validate_navigation_url(o, false, endpoint_auth_present)
        {
            return BrowserGuardDecision::Deny {
                code,
                reason: message,
            };
        }
        let timeout_secs = args
            .get("timeout_secs")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(DEFAULT_HANDOVER_TIMEOUT_SECS)
            .clamp(15, MAX_HANDOVER_TIMEOUT_SECS);
        return BrowserGuardDecision::RequiresHitlHandover(BrowserHandoverRequest {
            reason: opt_str_arg(args, "reason")
                .unwrap_or("Human takeover required for authentication")
                .to_string(),
            prompt: opt_str_arg(args, "prompt")
                .unwrap_or("Complete the step and hand back control.")
                .to_string(),
            origin,
            timeout_secs,
        });
    }
    BrowserGuardDecision::Allow { tool_class }
}

/// Detects `type="password"` and revealed-text password-like inputs (including Open Shadow Roots).
#[must_use]
pub fn is_sensitive_password_field(field: &PasswordFieldDescriptor) -> bool {
    let t = field.input_type.trim().to_ascii_lowercase();
    if t == "password" {
        return true;
    }
    if matches!(t.as_str(), "hidden" | "submit" | "button") {
        return false;
    }
    let meta = format!(
        "{} {} {} {} {}",
        field.name, field.id, field.autocomplete, field.aria_label, field.placeholder
    )
    .to_ascii_lowercase();
    PASSWORD_INDICATORS.iter().any(|k| meta.contains(k))
}

/// JS cleanup snippet recursively clearing password inputs (including Open Shadow Roots & revealed text).
#[must_use]
pub const fn handover_password_cleanup_script() -> &'static str {
    r#"(() => {
  const rx = /(password|passwd|pwd|passcode|secret|otp|totp|cvv|pin|token|api_key|apikey)/i;
  let clearedPassword = 0, clearedShadow = 0, remaining = 0;
  const clearEl = (el, inShadow) => {
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    const meta = [el.name, el.id, el.autocomplete, el.getAttribute('aria-label'), el.placeholder].filter(Boolean).join(' ');
    if (t === 'password' || (t !== 'hidden' && t !== 'submit' && t !== 'button' && rx.test(meta))) {
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (el.value !== '') remaining += 1;
      else if (inShadow) clearedShadow += 1;
      else clearedPassword += 1;
    }
  };
  const walk = (root, inShadow) => {
    for (const el of root.querySelectorAll('input, textarea')) clearEl(el, inShadow);
    for (const host of root.querySelectorAll('*')) if (host.shadowRoot) walk(host.shadowRoot, true);
  };
  walk(document, false);
  return { clearedPassword, clearedShadow, remaining };
})()"#
}

/// Fail-closed verification of pre-handover cleanup: closes tab and rejects return on any failure.
#[must_use]
pub fn verify_handover_cleanup(report: &HandoverCleanupReport) -> HandoverReturnAction {
    if !report.script_succeeded {
        return HandoverReturnAction::CloseTabAndRejectHandover {
            code: "HANDOVER_CLEANUP_FAILED",
            reason: report
                .error
                .clone()
                .unwrap_or_else(|| "cleanup failed; closing tab".to_string()),
        };
    }
    if report.remaining_sensitive_fields > 0 {
        return HandoverReturnAction::CloseTabAndRejectHandover {
            code: "HANDOVER_PASSWORD_REMAINING",
            reason: format!(
                "{} sensitive field(s) remained; closing tab",
                report.remaining_sensitive_fields
            ),
        };
    }
    if !report.history_reset {
        return HandoverReturnAction::CloseTabAndRejectHandover {
            code: "HANDOVER_HISTORY_NOT_RESET",
            reason: "tab history reset incomplete; closing tab".to_string(),
        };
    }
    HandoverReturnAction::ResumeAgentControl
}

#[must_use]
pub fn is_handover_timed_out(elapsed: Duration, timeout_secs: u64) -> bool {
    elapsed >= Duration::from_secs(timeout_secs.clamp(15, MAX_HANDOVER_TIMEOUT_SECS))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contract_20_tools_and_security_guards() {
        assert_eq!(BROWSER_READ_ONLY_TOOLS.len(), 10);
        assert_eq!(BROWSER_WRITE_TOOLS.len(), 10);
        assert_eq!(
            allowed_browser_tools_for_mode(BrowserSessionMode::ReadOnlyPlan).len(),
            10
        );
        assert_eq!(
            allowed_browser_tools_for_mode(BrowserSessionMode::ReadWrite).len(),
            20
        );

        let nav = evaluate_browser_tool_call(
            BrowserSessionMode::ReadWrite,
            "browser_navigate",
            &serde_json::json!({ "url": "file:///etc/passwd" }),
            true,
        );
        assert!(matches!(
            nav,
            BrowserGuardDecision::Deny {
                code: "FORBIDDEN_FILE_SCHEME",
                ..
            }
        ));

        let tok = Some("0123456789abcdef0123456789abcdef".to_string());
        for (url, auth, args, expected) in [
            (
                "http://127.0.0.1:9444/mcp",
                None,
                vec![],
                "UNAUTHENTICATED_LOOPBACK_PORT",
            ),
            (
                "http://127.0.0.1:9222/json",
                tok.clone(),
                vec![],
                "UNAUTHENTICATED_LOOPBACK_PORT",
            ),
            (
                "http://127.0.0.1:9444/mcp",
                tok.clone(),
                vec!["--no-sandbox".into()],
                "UNSAFE_BROWSER_LAUNCH_ARG",
            ),
        ] {
            let cfg = BrowserMcpEndpointConfig {
                endpoint_url: url.into(),
                auth_token: auth,
                launch_args: args,
            };
            assert!(
                matches!(validate_browser_mcp_endpoint(&cfg), Err(EdgeError::Sandbox { code, .. }) if code == expected)
            );
        }

        for tool in BROWSER_WRITE_TOOLS {
            assert!(matches!(
                evaluate_browser_tool_call(
                    BrowserSessionMode::ReadOnlyPlan,
                    tool,
                    &serde_json::json!({ "ref": "@e1" }),
                    true
                ),
                BrowserGuardDecision::Deny {
                    code: "READ_ONLY_MODE_WRITE_BLOCKED",
                    ..
                }
            ));
        }
    }

    #[test]
    fn ask_user_hitl_mapping_and_fail_closed_cleanup() {
        let decision = evaluate_browser_tool_call(
            BrowserSessionMode::ReadOnlyPlan,
            "browser_ask_user",
            &serde_json::json!({ "reason": "SSO MFA", "origin": "https://sso.example.com", "timeout_secs": 999 }),
            true,
        );
        let BrowserGuardDecision::RequiresHitlHandover(req) = decision else {
            panic!("expected RequiresHitlHandover");
        };
        assert_eq!(req.timeout_secs, MAX_HANDOVER_TIMEOUT_SECS);
        let hitl = req.to_ws_permission_request("run-42", "perm-7", None, None);
        assert_eq!(hitl.tool_name.as_deref(), Some("browser_ask_user"));
        let cleanup_flag = hitl
            .payload
            .as_ref()
            .and_then(|p| p.get("require_password_cleanup_on_return"));
        assert_eq!(cleanup_flag, Some(&serde_json::json!(true)));

        let revealed = PasswordFieldDescriptor {
            input_type: "text".into(),
            name: "user_passwd".into(),
            in_open_shadow_root: true,
            ..Default::default()
        };
        assert!(is_sensitive_password_field(&revealed));
        assert!(handover_password_cleanup_script().contains("shadowRoot"));

        let fail_rep = HandoverCleanupReport {
            script_succeeded: true,
            remaining_sensitive_fields: 1,
            history_reset: true,
            ..Default::default()
        };
        assert!(matches!(
            verify_handover_cleanup(&fail_rep),
            HandoverReturnAction::CloseTabAndRejectHandover {
                code: "HANDOVER_PASSWORD_REMAINING",
                ..
            }
        ));
        assert!(is_handover_timed_out(Duration::from_secs(300), 300));
    }
}
