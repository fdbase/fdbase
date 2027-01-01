//! LOCAL_ONLY 60s onboarding provider probe, AES-256-GCM Vault importer,
//! instant connectivity check, and 2 ready-to-use duty bot templates (C17).

use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use std::{fmt, fs};

use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use tracing::{info, warn};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::credentials::CredentialStore;
use crate::discovery::build_loopback_http_client;
use crate::error::{EdgeError, EdgeResult};
use crate::tls::build_http_client;

pub const LOCAL_ONLY_BOUNDARY: &str = "LOCAL_ONLY";
const DEFAULT_OLLAMA_URL: &str = "http://127.0.0.1:11434";
const DEFAULT_LM_STUDIO_URL: &str = "http://127.0.0.1:1234";
const PROBE_TIMEOUT: Duration = Duration::from_millis(1200);
const CONNECTIVITY_TIMEOUT: Duration = Duration::from_secs(3);

/// Sensitive key wrapper whose `Debug`/`Display` always prints `[REDACTED]`.
#[derive(Clone)]
pub struct RedactedSecret(Zeroizing<String>);
impl RedactedSecret {
    pub fn new(raw: impl Into<String>) -> Self {
        Self(Zeroizing::new(raw.into()))
    }
    pub fn expose(&self) -> &str {
        self.0.as_str()
    }
}
impl fmt::Debug for RedactedSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}
impl fmt::Display for RedactedSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

#[must_use]
pub fn mask_secret_preview(raw: &str) -> String {
    let chars: Vec<char> = raw.trim().chars().collect();
    if chars.len() <= 10 {
        return "••••".into();
    }
    let pre: String = chars[..4].iter().collect();
    let suf: String = chars[chars.len() - 2..].iter().collect();
    format!("{pre}••••{suf}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportedProviderKind {
    Ollama,
    OpenaiCompatible,
    Anthropic,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AuthorizedToolSource {
    ClaudeCode,
    CodexCli,
    Cursor,
    OpenAiEnv,
    AnthropicEnv,
    CustomJsonFile { path: PathBuf },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ProviderProbeRequest {
    #[serde(default = "default_true")]
    pub probe_local_runtimes: bool,
    pub authorized_sources: Vec<AuthorizedToolSource>,
    pub home_dir_override: Option<PathBuf>,
    pub ollama_url: Option<String>,
    pub lm_studio_url: Option<String>,
    pub env_overrides: Option<BTreeMap<String, String>>,
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderCandidatePreview {
    pub candidate_id: String,
    pub source: String,
    pub name: String,
    pub kind: ImportedProviderKind,
    pub base_url: String,
    pub default_model: String,
    pub models: Vec<String>,
    pub has_api_key: bool,
    pub masked_api_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderProbeResponse {
    pub boundary: String,
    pub candidates: Vec<ProviderCandidatePreview>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultImportRequest {
    pub candidate_id: Option<String>,
    pub provider_slug: String,
    pub kind: ImportedProviderKind,
    pub base_url: String,
    pub default_model: String,
    #[serde(default)]
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultImportResult {
    pub provider_slug: String,
    pub vault_key: String,
    pub vault_backend: String,
    pub base_url: String,
    pub default_model: String,
    pub masked_api_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectivityTestRequest {
    pub kind: ImportedProviderKind,
    pub base_url: String,
    pub vault_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectivityTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub status_code: Option<u16>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DutyBotPresetTemplate {
    pub slug: String,
    pub display_name: String,
    pub description: String,
    pub harness_engine: String,
    pub schedule_cron: String,
    pub quiet_pass_enabled: bool,
    pub require_hitl_for_writes: bool,
    pub system_prompt: String,
}

#[must_use]
pub fn builtin_duty_bot_templates() -> Vec<DutyBotPresetTemplate> {
    let mk = |slug: &str, name: &str, desc: &str, cron: &str, prompt: &str| DutyBotPresetTemplate {
        slug: slug.into(),
        display_name: name.into(),
        description: desc.into(),
        harness_engine: "zeroclaw".into(),
        schedule_cron: cron.into(),
        quiet_pass_enabled: true,
        require_hitl_for_writes: true,
        system_prompt: prompt.into(),
    };
    vec![
        mk(
            "oncall-triage",
            "值班排障官",
            "只读优先排查告警、日志与变更线索，写操作强制人工审批。",
            "*/15 * * * *",
            "你是 FDBase 值班排障官。优先只读排查告警与变更，无异常仅回复 (pass)。",
        ),
        mk(
            "daily-briefing",
            "每日晨报官",
            "每日定时汇总待审批项与项目风险，无变更自动 (pass) 静默。",
            "0 9 * * 1-5",
            "你是 FDBase 每日晨报官。按「需拍板 / 今日风险 / 已推进」汇总，无变更回复 (pass)。",
        ),
    ]
}

#[derive(Debug)]
pub struct ProviderImportHttpError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}
impl IntoResponse for ProviderImportHttpError {
    fn into_response(self) -> Response {
        let body = serde_json::json!({ "code": self.code, "message": self.message });
        (self.status, Json(body)).into_response()
    }
}
impl From<EdgeError> for ProviderImportHttpError {
    fn from(e: EdgeError) -> Self {
        let status = match e {
            EdgeError::InvalidConfig(_) => StatusCode::BAD_REQUEST,
            EdgeError::Auth(_) => StatusCode::FORBIDDEN,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self {
            status,
            code: "provider_import_error",
            message: e.to_string(),
        }
    }
}

/// Enforces `LOCAL_ONLY`: non-loopback peers or remote proxy headers return `403 Forbidden`.
pub fn enforce_loopback_request(
    peer: SocketAddr,
    headers: &HeaderMap,
) -> Result<(), ProviderImportHttpError> {
    let deny = |code: &'static str, msg: &str| ProviderImportHttpError {
        status: StatusCode::FORBIDDEN,
        code,
        message: msg.into(),
    };
    if !peer.ip().is_loopback() {
        warn!(peer_ip = %peer.ip(), "rejected non-loopback provider_import request");
        return Err(deny(
            "local_only_forbidden",
            "LOCAL_ONLY endpoint requires loopback",
        ));
    }
    for name in ["x-forwarded-for", "x-real-ip", "forwarded"] {
        if let Some(raw) = headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            && !raw.is_empty()
            && !raw
                .split([',', ';'])
                .filter(|p| !p.trim().is_empty())
                .all(|p| {
                    let t = p
                        .trim()
                        .strip_prefix("for=")
                        .unwrap_or(p.trim())
                        .trim_matches('"');
                    let h = t.trim_matches('[').split(']').next().unwrap_or("");
                    h.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
                        || h.parse::<SocketAddr>().is_ok_and(|s| s.ip().is_loopback())
                })
        {
            warn!(header = name, "rejected proxied non-loopback request");
            return Err(deny(
                "local_only_proxy_forbidden",
                "proxied remote requests forbidden",
            ));
        }
    }
    Ok(())
}

/// Stateful `LOCAL_ONLY` service holding ephemeral redacted probe secrets in memory.
pub struct ProviderImportService {
    store: Arc<dyn CredentialStore>,
    staged: RwLock<HashMap<String, RedactedSecret>>,
}

impl ProviderImportService {
    pub fn new(store: Arc<dyn CredentialStore>) -> Self {
        Self {
            store,
            staged: RwLock::new(HashMap::new()),
        }
    }

    pub async fn probe(&self, req: &ProviderProbeRequest) -> EdgeResult<ProviderProbeResponse> {
        let mut candidates = Vec::new();
        let mut staged = Vec::new();
        if req.probe_local_runtimes {
            let ollama = req.ollama_url.as_deref().unwrap_or(DEFAULT_OLLAMA_URL);
            let lm = req
                .lm_studio_url
                .as_deref()
                .unwrap_or(DEFAULT_LM_STUDIO_URL);
            if let Some(c) = probe_runtime(ollama.trim_end_matches('/'), true).await {
                candidates.push(c);
            }
            if let Some(c) = probe_runtime(lm.trim_end_matches('/'), false).await {
                candidates.push(c);
            }
        }
        let home = req
            .home_dir_override
            .clone()
            .or_else(crate::discovery::home_dir_fallback);
        for src in &req.authorized_sources {
            if let Some((c, sec)) = probe_source(src, home.as_deref(), req.env_overrides.as_ref()) {
                if let Some(s) = sec {
                    staged.push((c.candidate_id.clone(), s));
                }
                info!(id = %c.candidate_id, src = %c.source, masked = ?c.masked_api_key, "probed");
                candidates.push(c);
            }
        }
        if !staged.is_empty() {
            self.staged.write().await.extend(staged);
        }
        Ok(ProviderProbeResponse {
            boundary: LOCAL_ONLY_BOUNDARY.into(),
            candidates,
        })
    }

    pub async fn import_to_vault(&self, req: &VaultImportRequest) -> EdgeResult<VaultImportResult> {
        let slug: String = req
            .provider_slug
            .trim()
            .to_ascii_lowercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .take(48)
            .collect();
        if slug.is_empty() {
            return Err(EdgeError::InvalidConfig(
                "provider_slug cannot be empty".into(),
            ));
        }
        let vault_key = format!("provider:{slug}:api_key");
        let resolved = match (&req.api_key, &req.candidate_id) {
            (Some(raw), _) if !raw.trim().is_empty() => Some(RedactedSecret::new(raw.trim())),
            (_, Some(cid)) => self.staged.write().await.remove(cid),
            _ => None,
        };
        let masked = match resolved {
            Some(sec) => {
                let p = mask_secret_preview(sec.expose());
                self.store.set_secret(&vault_key, sec.expose())?;
                Some(p)
            }
            None => None,
        };
        info!(slug = %slug, key = %vault_key, masked = ?masked, "imported provider into vault");
        Ok(VaultImportResult {
            provider_slug: slug,
            vault_key,
            vault_backend: self.store.backend_name().into(),
            base_url: req.base_url.trim().into(),
            default_model: req.default_model.trim().into(),
            masked_api_key: masked,
        })
    }

    pub async fn test_connectivity(
        &self,
        req: &ConnectivityTestRequest,
    ) -> EdgeResult<ConnectivityTestResult> {
        let parsed = Url::parse(req.base_url.trim())
            .map_err(|e| EdgeError::InvalidConfig(format!("invalid base_url: {e}")))?;
        let local = parsed.host_str().is_some_and(|h| {
            h == "localhost" || h.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
        });
        let client = if local {
            build_loopback_http_client(CONNECTIVITY_TIMEOUT)?
        } else {
            build_http_client(None, CONNECTIVITY_TIMEOUT, true)?
        };
        let secret = match req.vault_key.as_deref() {
            Some(k) => self
                .store
                .get_secret(k)?
                .map(|z| RedactedSecret::new(z.as_str())),
            None => None,
        };
        let base = req.base_url.trim().trim_end_matches('/');
        let target = match req.kind {
            ImportedProviderKind::Ollama => format!("{base}/api/tags"),
            _ if base.ends_with("/v1") => format!("{base}/models"),
            _ => format!("{base}/v1/models"),
        };
        let mut rb = client.get(&target);
        if let Some(ref sec) = secret {
            rb = match req.kind {
                ImportedProviderKind::Anthropic => rb
                    .header("x-api-key", sec.expose())
                    .header("anthropic-version", "2023-06-01"),
                _ => rb.bearer_auth(sec.expose()),
            };
        }
        let started = Instant::now();
        Ok(match rb.send().await {
            Ok(resp) => {
                let (code, ok) = (resp.status().as_u16(), resp.status().is_success());
                let latency_ms = started.elapsed().as_millis() as u64;
                info!(target = %target, status = code, latency_ms, ok, "connectivity checked");
                ConnectivityTestResult {
                    ok,
                    latency_ms,
                    status_code: Some(code),
                    message: if ok {
                        "连接成功".into()
                    } else {
                        format!("状态码 {code}")
                    },
                }
            }
            Err(err) => ConnectivityTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                status_code: None,
                message: format!("无法连接：{}", err.without_url()),
            },
        })
    }
}

pub fn local_provider_import_router(service: Arc<ProviderImportService>) -> Router {
    type Svc = Arc<ProviderImportService>;
    type Err = ProviderImportHttpError;
    macro_rules! post_local {
        ($req:ty, $resp:ty, $m:ident) => {
            post(
                |State(s): State<Svc>,
                 ConnectInfo(p): ConnectInfo<SocketAddr>,
                 h: HeaderMap,
                 Json(r): Json<$req>| async move {
                    enforce_loopback_request(p, &h)?;
                    Ok::<Json<$resp>, Err>(Json(s.$m(&r).await?))
                },
            )
        };
    }
    Router::new()
        .route(
            "/local/providers/probe",
            post_local!(ProviderProbeRequest, ProviderProbeResponse, probe),
        )
        .route(
            "/local/providers/import",
            post_local!(VaultImportRequest, VaultImportResult, import_to_vault),
        )
        .route(
            "/local/providers/test",
            post_local!(
                ConnectivityTestRequest,
                ConnectivityTestResult,
                test_connectivity
            ),
        )
        .route(
            "/local/onboarding/templates",
            get(
                |ConnectInfo(p): ConnectInfo<SocketAddr>, h: HeaderMap| async move {
                    enforce_loopback_request(p, &h)?;
                    Ok::<_, Err>(Json(builtin_duty_bot_templates()))
                },
            ),
        )
        .with_state(service)
}

async fn probe_runtime(base: &str, is_ollama: bool) -> Option<ProviderCandidatePreview> {
    let (path, arr, key, src, name, kind, fb) = if is_ollama {
        (
            "/api/tags",
            "models",
            "name",
            "ollama_local",
            "Ollama 本地模型",
            ImportedProviderKind::Ollama,
            "qwen2.5:7b",
        )
    } else {
        (
            "/v1/models",
            "data",
            "id",
            "lm_studio_local",
            "LM Studio 本地服务",
            ImportedProviderKind::OpenaiCompatible,
            "local-model",
        )
    };
    let resp = build_loopback_http_client(PROBE_TIMEOUT)
        .ok()?
        .get(format!("{base}{path}"))
        .send()
        .await
        .ok()?;
    let body: serde_json::Value = resp
        .status()
        .is_success()
        .then_some(resp)?
        .json()
        .await
        .ok()?;
    let models: Vec<String> = body
        .get(arr)?
        .as_array()?
        .iter()
        .filter_map(|m| m.get(key)?.as_str().map(str::to_string))
        .collect();
    let default_model = models.first().cloned().unwrap_or_else(|| fb.into());
    let base_url = if is_ollama {
        base.into()
    } else {
        format!("{base}/v1")
    };
    Some(ProviderCandidatePreview {
        candidate_id: format!("cand-{}", Uuid::new_v4().simple()),
        source: src.into(),
        name: name.into(),
        kind,
        base_url,
        default_model,
        models,
        has_api_key: false,
        masked_api_key: None,
    })
}

fn probe_source(
    source: &AuthorizedToolSource,
    home: Option<&Path>,
    env: Option<&BTreeMap<String, String>>,
) -> Option<(ProviderCandidatePreview, Option<RedactedSecret>)> {
    use AuthorizedToolSource as S;
    use ImportedProviderKind::{Anthropic, OpenaiCompatible};
    let ro =
        |p: PathBuf| serde_json::from_str::<serde_json::Value>(&fs::read_to_string(p).ok()?).ok();
    let jp = |v: &serde_json::Value, ptr: &str| {
        v.pointer(ptr).and_then(|x| x.as_str()).map(str::to_string)
    };
    let ev = |k: &str| {
        env.and_then(|m| m.get(k).cloned())
            .or_else(|| std::env::var(k).ok())
            .filter(|v| !v.trim().is_empty())
    };
    let (oa, an) = ("https://api.openai.com/v1", "https://api.anthropic.com");
    let (src, name, kind, base, model, key) = match source {
        S::ClaudeCode => {
            let v = ro(home?.join(".claude/settings.json"))?;
            (
                "claude_code",
                "Anthropic (Claude Code)",
                Anthropic,
                jp(&v, "/env/ANTHROPIC_BASE_URL").unwrap_or_else(|| an.into()),
                jp(&v, "/model").unwrap_or_else(|| "claude-sonnet-4-5".into()),
                jp(&v, "/env/ANTHROPIC_API_KEY")?,
            )
        }
        S::CodexCli => (
            "codex_cli",
            "OpenAI (Codex CLI)",
            OpenaiCompatible,
            oa.into(),
            "gpt-4.1".into(),
            jp(&ro(home?.join(".codex/auth.json"))?, "/OPENAI_API_KEY")?,
        ),
        S::Cursor => (
            "cursor",
            "OpenAI (Cursor)",
            OpenaiCompatible,
            oa.into(),
            "gpt-4o-mini".into(),
            jp(&ro(home?.join(".cursor/settings.json"))?, "/openaiApiKey")?,
        ),
        S::OpenAiEnv => (
            "openai_env",
            "OpenAI (环境变量)",
            OpenaiCompatible,
            ev("OPENAI_BASE_URL").unwrap_or_else(|| oa.into()),
            "gpt-4o-mini".into(),
            ev("OPENAI_API_KEY")?,
        ),
        S::AnthropicEnv => (
            "anthropic_env",
            "Anthropic (环境变量)",
            Anthropic,
            ev("ANTHROPIC_BASE_URL").unwrap_or_else(|| an.into()),
            "claude-sonnet-4-5".into(),
            ev("ANTHROPIC_API_KEY")?,
        ),
        S::CustomJsonFile { path } => {
            let v = ro(path.clone())?;
            (
                "custom_json",
                "导入的自定义服务",
                OpenaiCompatible,
                jp(&v, "/base_url").unwrap_or_else(|| oa.into()),
                jp(&v, "/default_model").unwrap_or_else(|| "gpt-4o-mini".into()),
                jp(&v, "/api_key")?,
            )
        }
    };
    let t = key.trim();
    let sec = (!t.is_empty()).then(|| RedactedSecret::new(t));
    let masked_api_key = sec.as_ref().map(|s| mask_secret_preview(s.expose()));
    Some((
        ProviderCandidatePreview {
            candidate_id: format!("cand-{}", Uuid::new_v4().simple()),
            source: src.into(),
            name: name.into(),
            kind,
            base_url: base,
            default_model: model.clone(),
            models: vec![model],
            has_api_key: sec.is_some(),
            masked_api_key,
        },
        sec,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::EncryptedFileCredentialStore;
    use axum::body::Body;
    use axum::http::Request;
    use std::net::{Ipv4Addr, SocketAddrV4};
    use std::sync::Mutex;
    use tempfile::tempdir;
    use tower::ServiceExt;

    #[derive(Clone, Default)]
    struct LogCap(Arc<Mutex<String>>);
    struct Vis<'a>(&'a mut String);
    impl tracing::field::Visit for Vis<'_> {
        fn record_debug(&mut self, f: &tracing::field::Field, v: &dyn fmt::Debug) {
            let _ = fmt::Write::write_fmt(self.0, format_args!("{}={:?} ", f.name(), v));
        }
        fn record_str(&mut self, f: &tracing::field::Field, v: &str) {
            let _ = fmt::Write::write_fmt(self.0, format_args!("{}={} ", f.name(), v));
        }
    }
    impl tracing::Subscriber for LogCap {
        fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, ev: &tracing::Event<'_>) {
            let mut s = String::new();
            ev.record(&mut Vis(&mut s));
            self.0.lock().unwrap().push_str(&s);
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    #[tokio::test]
    async fn non_loopback_probe_request_returns_403_forbidden() {
        let dir = tempdir().unwrap();
        let store = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap());
        let app = local_provider_import_router(Arc::new(ProviderImportService::new(store)));
        let send = |ip: Ipv4Addr, xff: Option<&str>| {
            let mut b = Request::builder()
                .method("POST")
                .uri("/local/providers/probe")
                .header("content-type", "application/json");
            if let Some(h) = xff {
                b = b.header("x-forwarded-for", h);
            }
            let mut r = b
                .body(Body::from(r#"{"probe_local_runtimes":false}"#))
                .unwrap();
            r.extensions_mut()
                .insert(ConnectInfo(SocketAddr::V4(SocketAddrV4::new(ip, 51234))));
            app.clone().oneshot(r)
        };
        assert_eq!(
            send(Ipv4Addr::new(203, 0, 113, 42), None)
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            send(Ipv4Addr::LOCALHOST, Some("198.51.100.7"))
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            send(Ipv4Addr::LOCALHOST, None).await.unwrap().status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn probe_and_vault_import_emits_zero_plaintext_keys_in_logs_and_disk() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(home.join(".claude")).unwrap();
        fs::create_dir_all(home.join(".codex")).unwrap();
        let (sentinel, unauth) = (
            "sk-ant-SUPERSECRET-CLAUDE-99887766",
            "sk-proj-UNAUTH-11223344",
        );
        fs::write(
            home.join(".claude/settings.json"),
            serde_json::json!({"env":{"ANTHROPIC_API_KEY":sentinel}}).to_string(),
        )
        .unwrap();
        fs::write(
            home.join(".codex/auth.json"),
            serde_json::json!({"OPENAI_API_KEY":unauth}).to_string(),
        )
        .unwrap();
        let captured = Arc::new(Mutex::new(String::new()));
        let _guard = tracing::subscriber::set_default(LogCap(Arc::clone(&captured)));
        let vault_dir = dir.path().join("vault");
        let store = Arc::new(EncryptedFileCredentialStore::open_in_dir(&vault_dir).unwrap());
        let svc = ProviderImportService::new(store.clone());
        let probe = svc
            .probe(&ProviderProbeRequest {
                probe_local_runtimes: false,
                authorized_sources: vec![AuthorizedToolSource::ClaudeCode],
                home_dir_override: Some(home),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(probe.candidates.len(), 1);
        let c = &probe.candidates[0];
        assert!(!c.masked_api_key.as_deref().unwrap().contains("SUPERSECRET"));
        let imp = svc
            .import_to_vault(&VaultImportRequest {
                candidate_id: Some(c.candidate_id.clone()),
                provider_slug: "anthropic".into(),
                kind: c.kind,
                base_url: c.base_url.clone(),
                default_model: c.default_model.clone(),
                api_key: None,
            })
            .await
            .unwrap();
        assert_eq!(
            store.get_secret(&imp.vault_key).unwrap().unwrap().as_str(),
            sentinel
        );
        assert!(
            !fs::read_to_string(vault_dir.join("credentials.enc.json"))
                .unwrap()
                .contains(sentinel)
        );
        let logs = captured.lock().unwrap().clone();
        assert!(
            !logs.contains(sentinel) && !logs.contains(unauth) && !logs.contains("SUPERSECRET")
        );
        assert_eq!(format!("{:?}", RedactedSecret::new(sentinel)), "[REDACTED]");
    }

    #[tokio::test]
    async fn local_ollama_probe_connectivity_and_templates_succeed() {
        let mock = Router::new().route(
            "/api/tags",
            get(|| async { Json(serde_json::json!({"models":[{"name":"qwen2.5:14b"}]})) }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, mock).await;
        });
        let dir = tempdir().unwrap();
        let svc = ProviderImportService::new(Arc::new(
            EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap(),
        ));
        let probe = svc
            .probe(&ProviderProbeRequest {
                probe_local_runtimes: true,
                ollama_url: Some(url.clone()),
                lm_studio_url: Some("http://127.0.0.1:1".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(probe.candidates[0].default_model, "qwen2.5:14b");
        let conn = svc
            .test_connectivity(&ConnectivityTestRequest {
                kind: ImportedProviderKind::Ollama,
                base_url: url,
                vault_key: None,
            })
            .await
            .unwrap();
        assert!(
            conn.ok && conn.status_code == Some(200) && builtin_duty_bot_templates().len() == 2
        );
        handle.abort();
    }
}
