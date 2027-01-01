//! Orchestration service for LLM provider lifecycle, secret encryption/re-sealing, RBAC,
//! audit logging, streaming completions, model discovery, and token usage accounting.

use std::time::Instant;

use fdbase_platform::db::DbPool;
use fdbase_platform::vault::SecretStore;
use fdbase_proto::dto::ext::ToolDescriptor;
use fdbase_proto::dto::gateway::{
    CreateProviderRequest, FetchProviderModelsRequest, FetchProviderModelsResponse,
    GatewayModelsResponse, ProviderSummary, ProviderTestRequest, ProviderTestResponse,
    UpdateProviderRequest, UsageSummary,
};
use fdbase_proto::{
    AppError, OrgId, Principal, ProviderId, ProviderKind, Role, SecretId, SecretScopeType, SpaceId,
};
use serde_json::json;
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use crate::audit::AuditService;

use super::catalog::{build_model_catalog_with_options, context_window_for_model};
use super::client::{
    FallbackCandidate, StreamCallError, build_gateway_http_client, stream_mock_turn_with_events,
    stream_remote_provider_with_fallback_chain,
};
use super::domain::{
    ChatMessage, CompletionUsage, GatewayChatMessage, ReasoningEffort, StreamDelta,
    StreamTurnOutput, estimate_rich_prompt_tokens,
};
use super::fallback::{ModelFallbackNotice, OrgCooldownStore, ProviderCooldownState};
use super::probe::{fetch_provider_models, probe_provider};
use super::repo::{
    self, InsertProviderParams, ProviderRow, UpdateProviderParams, UsageLedgerEntry,
};
use super::url::{is_mock_url, sanitize_extra_headers, validate_provider_url_with_local_loopback};

/// LLM provider management, connectivity probing, streaming gateway, and token ledger service.
#[derive(Debug, Clone)]
pub struct GatewayService {
    db: DbPool,
    secrets: SecretStore,
    audit: AuditService,
    public_http: reqwest::Client,
    private_http: reqwest::Client,
    allow_local_openai_loopback: bool,
    cooldowns: OrgCooldownStore,
    fallback_notices: broadcast::Sender<ModelFallbackNotice>,
}

impl GatewayService {
    pub fn new(db: DbPool, secrets: SecretStore, audit: AuditService) -> Result<Self, AppError> {
        let (fallback_notices, _) = broadcast::channel(64);
        Ok(Self {
            db,
            secrets,
            audit,
            public_http: build_gateway_http_client(false)?,
            private_http: build_gateway_http_client(true)?,
            allow_local_openai_loopback: false,
            cooldowns: OrgCooldownStore::new(),
            fallback_notices,
        })
    }

    /// Subscribes to live [`ModelFallbackNotice`] events emitted on pre-first-byte failovers.
    #[must_use]
    pub fn subscribe_fallback_notices(&self) -> broadcast::Receiver<ModelFallbackNotice> {
        self.fallback_notices.subscribe()
    }

    /// Exposes the org-shared cooldown mirror for inspection or pre-flight diagnostics.
    #[must_use]
    pub const fn cooldown_store(&self) -> &OrgCooldownStore {
        &self.cooldowns
    }

    /// Enables loopback `OpenaiCompatible`/`OpenaiResponses` endpoints in local desktop mode
    /// (cloud IMDS and RFC1918 remain blocked).
    #[must_use]
    pub const fn with_local_openai_loopback(mut self, allow: bool) -> Self {
        self.allow_local_openai_loopback = allow;
        self
    }

    fn http_for_provider(&self, kind: ProviderKind) -> &reqwest::Client {
        let is_openai_family = matches!(
            kind,
            ProviderKind::OpenaiCompatible | ProviderKind::OpenaiResponses
        );
        if kind == ProviderKind::Ollama || (self.allow_local_openai_loopback && is_openai_family) {
            &self.private_http
        } else {
            &self.public_http
        }
    }

    /// Lists all LLM providers configured for `principal.org_id` (API keys are never returned).
    pub async fn list_providers(
        &self,
        principal: &Principal,
    ) -> Result<Vec<ProviderSummary>, AppError> {
        repo::list_providers(&self.db, principal.org_id).await
    }

    /// Lists unified model catalog metadata derived from enabled providers for `principal.org_id`
    /// (hiding models disabled via `model_configs_json`).
    pub async fn list_models(
        &self,
        principal: &Principal,
    ) -> Result<GatewayModelsResponse, AppError> {
        self.list_models_with_options(principal, false).await
    }

    /// Lists unified model catalog metadata, optionally including models disabled in settings.
    pub async fn list_models_with_options(
        &self,
        principal: &Principal,
        include_disabled: bool,
    ) -> Result<GatewayModelsResponse, AppError> {
        let providers = repo::list_providers(&self.db, principal.org_id).await?;
        Ok(build_model_catalog_with_options(
            &providers,
            include_disabled,
        ))
    }

    /// Registers a new LLM provider, encrypting any API key in [`SecretStore`] or securely
    /// re-sealing an existing same-org provider's secret into an independent `secret_id`.
    pub async fn create_provider(
        &self,
        principal: &Principal,
        req: CreateProviderRequest,
    ) -> Result<ProviderSummary, AppError> {
        require_org_admin(principal)?;

        let name = require_non_empty(&req.name, "provider name")?;
        let default_model = require_non_empty(&req.default_model, "default_model")?;

        let base_url = validate_provider_url_with_local_loopback(
            &req.base_url,
            req.kind,
            self.allow_local_openai_loopback,
        )?;
        let provider_id = ProviderId::new();
        let is_default = req.is_default.unwrap_or(false);
        let enabled = req.enabled.unwrap_or(true);
        let sort_order = req.sort_order.unwrap_or(0);

        let mut models = req.models.unwrap_or_default();
        if models.is_empty() {
            models.push(default_model.to_string());
        }
        let models_json = to_json(&models, "models")?;
        let safe_headers = sanitize_extra_headers(&req.extra_headers.unwrap_or_default());
        let extra_headers_json = to_json(&safe_headers, "extra_headers")?;
        let model_configs = req.model_configs.unwrap_or_default();
        let model_configs_json = to_json(&model_configs, "model_configs")?;

        let secret_id = if let Some(api_key) = req
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty())
        {
            Some(
                self.upsert_provider_secret(principal, provider_id, api_key.as_bytes())
                    .await?,
            )
        } else if let Some(source_provider_id) = req.clone_secret_from_provider_id {
            // Strictly scoped to principal.org_id; cross-org IDs return 404 NotFound.
            let source =
                repo::load_provider(&self.db, principal.org_id, source_provider_id).await?;
            if let Some(source_sid) = source.secret_id {
                let plaintext = self
                    .secrets
                    .get_secret_plaintext(principal.org_id, source_sid)
                    .await?;
                Some(
                    self.upsert_provider_secret(principal, provider_id, &plaintext)
                        .await?,
                )
            } else {
                None
            }
        } else {
            None
        };

        if is_default {
            repo::clear_default_providers(&self.db, principal.org_id, None).await?;
        }

        let summary = repo::insert_provider(
            &self.db,
            InsertProviderParams {
                provider_id,
                org_id: principal.org_id,
                name,
                kind: req.kind,
                base_url: &base_url,
                default_model,
                models_json: &models_json,
                secret_id,
                is_default,
                enabled,
                extra_headers_json: &extra_headers_json,
                model_configs_json: &model_configs_json,
                sort_order,
            },
        )
        .await?;

        self.record_provider_audit(
            principal,
            "provider.created",
            summary.id,
            json!({
                "name": summary.name,
                "kind": summary.kind.as_str(),
                "has_api_key": summary.has_api_key,
                "cloned_secret": req.clone_secret_from_provider_id.is_some(),
            }),
        )
        .await?;

        Ok(summary)
    }

    /// Updates an existing LLM provider configuration (including `kind`, headers, and sparse model
    /// overlays) and optionally rotates/clears its secret.
    pub async fn update_provider(
        &self,
        principal: &Principal,
        provider_id: ProviderId,
        req: UpdateProviderRequest,
    ) -> Result<ProviderSummary, AppError> {
        require_org_admin(principal)?;
        let existing = repo::load_provider(&self.db, principal.org_id, provider_id).await?;

        let new_name = match req.name.as_deref() {
            Some(n) => require_non_empty(n, "provider name")?.to_string(),
            None => existing.summary.name.clone(),
        };
        let new_kind = req.kind.unwrap_or(existing.summary.kind);
        let new_base_url = match req.base_url.as_deref() {
            Some(u) => validate_provider_url_with_local_loopback(
                u,
                new_kind,
                self.allow_local_openai_loopback,
            )?,
            None if req.kind.is_some() => validate_provider_url_with_local_loopback(
                &existing.summary.base_url,
                new_kind,
                self.allow_local_openai_loopback,
            )?,
            None => existing.summary.base_url.clone(),
        };
        let new_default_model = match req.default_model.as_deref() {
            Some(m) => require_non_empty(m, "default_model")?.to_string(),
            None => existing.summary.default_model.clone(),
        };

        let new_models = req
            .models
            .unwrap_or_else(|| existing.summary.models.clone());
        let models_json = to_json(&new_models, "models")?;
        let new_headers = req.extra_headers.as_ref().map_or_else(
            || existing.summary.extra_headers.clone(),
            sanitize_extra_headers,
        );
        let extra_headers_json = to_json(&new_headers, "extra_headers")?;
        let new_model_configs = req
            .model_configs
            .unwrap_or_else(|| existing.summary.model_configs.clone());
        let model_configs_json = to_json(&new_model_configs, "model_configs")?;

        let new_sort_order = req.sort_order.unwrap_or(existing.summary.sort_order);
        let new_is_default = req.is_default.unwrap_or(existing.summary.is_default);
        let new_enabled = req.enabled.unwrap_or(existing.summary.enabled);

        let new_secret_id = match req.api_key {
            Some(raw_key) => {
                let trimmed = raw_key.trim();
                if trimmed.is_empty() {
                    if let Some(old_sid) = existing.secret_id {
                        let _ = self
                            .secrets
                            .delete_secret(principal.org_id, old_sid)
                            .await?;
                    }
                    None
                } else {
                    Some(
                        self.upsert_provider_secret(principal, provider_id, trimmed.as_bytes())
                            .await?,
                    )
                }
            }
            None => existing.secret_id,
        };

        if new_is_default {
            repo::clear_default_providers(&self.db, principal.org_id, Some(provider_id)).await?;
        }

        let summary = repo::update_provider(
            &self.db,
            UpdateProviderParams {
                provider_id,
                org_id: principal.org_id,
                name: &new_name,
                kind: new_kind,
                base_url: &new_base_url,
                default_model: &new_default_model,
                models_json: &models_json,
                secret_id: new_secret_id,
                is_default: new_is_default,
                enabled: new_enabled,
                extra_headers_json: &extra_headers_json,
                model_configs_json: &model_configs_json,
                sort_order: new_sort_order,
            },
        )
        .await?;

        self.record_provider_audit(
            principal,
            "provider.updated",
            summary.id,
            json!({
                "name": summary.name,
                "kind": summary.kind.as_str(),
                "enabled": summary.enabled,
                "has_api_key": summary.has_api_key,
            }),
        )
        .await?;

        Ok(summary)
    }

    /// Deletes an LLM provider and removes its encrypted secret if present.
    pub async fn delete_provider(
        &self,
        principal: &Principal,
        provider_id: ProviderId,
    ) -> Result<(), AppError> {
        require_org_admin(principal)?;
        let existing = repo::load_provider(&self.db, principal.org_id, provider_id).await?;

        repo::delete_provider(&self.db, principal.org_id, provider_id).await?;

        if let Some(sid) = existing.secret_id {
            let _ = self.secrets.delete_secret(principal.org_id, sid).await?;
        }

        self.record_provider_audit(
            principal,
            "provider.deleted",
            provider_id,
            json!({ "name": existing.summary.name }),
        )
        .await?;

        Ok(())
    }

    /// Probes an LLM provider (defaults to streaming inference probe measuring `ttft_ms`).
    pub async fn test_provider(
        &self,
        principal: &Principal,
        provider_id: ProviderId,
    ) -> Result<ProviderTestResponse, AppError> {
        self.test_provider_with_options(principal, provider_id, None)
            .await
    }

    /// Probes an LLM provider with optional model / probe mode overrides.
    pub async fn test_provider_with_options(
        &self,
        principal: &Principal,
        provider_id: ProviderId,
        req: Option<ProviderTestRequest>,
    ) -> Result<ProviderTestResponse, AppError> {
        require_org_admin(principal)?;
        let provider = repo::load_provider(&self.db, principal.org_id, provider_id).await?;
        let tested_model = req
            .as_ref()
            .and_then(|r| r.model.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&provider.summary.default_model)
            .to_string();

        if is_mock_url(&provider.summary.base_url) {
            return Ok(ProviderTestResponse {
                ok: true,
                latency_ms: 1,
                ttft_ms: Some(1),
                upstream_request_id: Some("mock-req-local".to_string()),
                tested_model: Some(tested_model),
                error_code: None,
                http_status: Some(200),
                resolved_url: Some(provider.summary.base_url.clone()),
                remediation: None,
                message: "Local mock provider is healthy".to_string(),
            });
        }

        let api_key = self
            .resolve_api_key(principal.org_id, provider.secret_id)
            .await?;
        let http = self.http_for_provider(provider.summary.kind);
        Ok(probe_provider(http, &provider.summary, api_key.as_deref(), req.as_ref()).await)
    }

    /// Fetches available models from a saved LLM provider (enforcing `netsec` SSRF protection).
    pub async fn fetch_provider_models(
        &self,
        principal: &Principal,
        provider_id: ProviderId,
    ) -> Result<FetchProviderModelsResponse, AppError> {
        require_org_admin(principal)?;
        let provider = repo::load_provider(&self.db, principal.org_id, provider_id).await?;
        let api_key = self
            .resolve_api_key(principal.org_id, provider.secret_id)
            .await?;
        self.fetch_models_for_endpoint(
            provider.summary.kind,
            &provider.summary.base_url,
            api_key.as_deref(),
            &provider.summary.extra_headers,
        )
        .await
    }

    /// Fetches available models from an unsaved draft provider configuration (enforcing `netsec`
    /// SSRF protection and org-scoped secret cloning).
    pub async fn fetch_draft_models(
        &self,
        principal: &Principal,
        req: FetchProviderModelsRequest,
    ) -> Result<FetchProviderModelsResponse, AppError> {
        require_org_admin(principal)?;
        let api_key = if let Some(key) = trim_non_empty(req.api_key.as_deref()) {
            Some(key.to_string())
        } else if let Some(source_id) = req.clone_secret_from_provider_id {
            let source = repo::load_provider(&self.db, principal.org_id, source_id).await?;
            self.resolve_api_key(principal.org_id, source.secret_id)
                .await?
        } else {
            None
        };
        let extra_headers = sanitize_extra_headers(&req.extra_headers.unwrap_or_default());
        self.fetch_models_for_endpoint(req.kind, &req.base_url, api_key.as_deref(), &extra_headers)
            .await
    }

    async fn fetch_models_for_endpoint(
        &self,
        kind: ProviderKind,
        base_url: &str,
        api_key: Option<&str>,
        extra_headers: &std::collections::BTreeMap<String, String>,
    ) -> Result<FetchProviderModelsResponse, AppError> {
        let validated_url = validate_provider_url_with_local_loopback(
            base_url,
            kind,
            self.allow_local_openai_loopback,
        )?;
        if is_mock_url(&validated_url) {
            return Ok(FetchProviderModelsResponse {
                models: vec![],
                resolved_url: validated_url,
                latency_ms: 1,
            });
        }
        fetch_provider_models(
            self.http_for_provider(kind),
            kind,
            &validated_url,
            api_key,
            extra_headers,
        )
        .await
    }

    /// Streams a chat completion over SSE or the deterministic local mock responder,
    /// respecting `cancel` immediately via `tokio::select!` and recording `llm_usage_ledger`.
    #[allow(clippy::too_many_arguments)] // reason: public streaming API matching existing callers
    pub async fn stream_chat(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        provider_id: Option<ProviderId>,
        model_override: Option<&str>,
        messages: &[ChatMessage],
        cancel: CancellationToken,
        on_delta: mpsc::Sender<String>,
    ) -> Result<CompletionUsage, AppError> {
        let rich_messages: Vec<GatewayChatMessage> =
            messages.iter().map(GatewayChatMessage::from).collect();
        let turn = self
            .stream_chat_with_tools(
                principal,
                space_id,
                provider_id,
                model_override,
                &rich_messages,
                &[],
                cancel,
                on_delta,
            )
            .await?;
        Ok(turn.usage)
    }

    /// Streams a chat completion with optional tool schemas and rich message history.
    #[allow(clippy::too_many_arguments)] // reason: mirrors stream_chat with tool schemas and rich message history
    pub async fn stream_chat_with_tools(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        provider_id: Option<ProviderId>,
        model_override: Option<&str>,
        messages: &[GatewayChatMessage],
        tools: &[ToolDescriptor],
        cancel: CancellationToken,
        delta_tx: mpsc::Sender<String>,
    ) -> Result<StreamTurnOutput, AppError> {
        let (event_tx, mut event_rx) = mpsc::channel::<StreamDelta>(64);
        let forwarder = tokio::spawn(async move {
            while let Some(ev) = event_rx.recv().await {
                if let StreamDelta::Text(text) = ev
                    && delta_tx.send(text).await.is_err()
                {
                    break;
                }
            }
        });
        let res = self
            .stream_chat_with_events(
                principal,
                space_id,
                provider_id,
                model_override,
                None,
                messages,
                tools,
                cancel,
                event_tx,
            )
            .await;
        let _ = forwarder.await;
        res
    }

    /// Streams a chat completion with optional tool schemas, reasoning effort mapping, and
    /// typed text + thinking delta events.
    #[allow(clippy::too_many_arguments)] // reason: full gateway streaming entry point with reasoning effort and typed stream deltas
    pub async fn stream_chat_with_events(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        provider_id: Option<ProviderId>,
        model_override: Option<&str>,
        reasoning_effort: Option<&str>,
        messages: &[GatewayChatMessage],
        tools: &[ToolDescriptor],
        cancel: CancellationToken,
        event_tx: mpsc::Sender<StreamDelta>,
    ) -> Result<StreamTurnOutput, AppError> {
        let start = Instant::now();
        let parsed_effort = ReasoningEffort::parse(reasoning_effort);
        let resolved = self
            .resolve_provider_for_chat(principal.org_id, provider_id)
            .await?;

        let (resolved_provider_id, model, fallback_notice, outcome) = match resolved {
            None => {
                let model = model_override
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("fdbase-local-mock")
                    .to_string();
                let res = stream_mock_turn_with_events(messages, cancel.clone(), event_tx)
                    .await
                    .map_err(StreamCallError::from_app_error);
                (None, model, None, res)
            }
            Some(provider) => {
                let model = model_override
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&provider.summary.default_model)
                    .to_string();
                let pid = Some(provider.summary.id);
                if is_mock_url(&provider.summary.base_url) {
                    let res = stream_mock_turn_with_events(messages, cancel.clone(), event_tx)
                        .await
                        .map_err(StreamCallError::from_app_error);
                    (pid, model, None, res)
                } else {
                    if let Ok(db_cooldowns) =
                        repo::list_active_org_cooldowns(&self.db, principal.org_id).await
                    {
                        for cd in db_cooldowns {
                            self.cooldowns.upsert_from_db(cd);
                        }
                    }
                    let candidates = self
                        .build_fallback_candidates(principal.org_id, space_id, provider, &model)
                        .await?;
                    let fb_res = stream_remote_provider_with_fallback_chain(
                        |kind| self.http_for_provider(kind),
                        &candidates,
                        &self.cooldowns,
                        messages,
                        tools,
                        parsed_effort,
                        cancel.clone(),
                        event_tx,
                    )
                    .await;
                    match fb_res {
                        Ok(done) => {
                            self.persist_cooldowns(&done.new_cooldowns).await;
                            if let Some(ref notice) = done.notice {
                                let _ = self.fallback_notices.send(notice.clone());
                            }
                            (
                                Some(done.provider_id),
                                done.model,
                                done.notice,
                                Ok(done.outcome),
                            )
                        }
                        Err(fail) => {
                            self.persist_cooldowns(&fail.new_cooldowns).await;
                            (pid, model, None, Err(fail.call_err))
                        }
                    }
                }
            }
        };

        let latency_ms = i32::try_from(start.elapsed().as_millis()).unwrap_or(i32::MAX);
        match outcome {
            Ok(raw) => {
                let status = if raw.cancelled {
                    "cancelled"
                } else {
                    "completed"
                };
                repo::record_usage(
                    &self.db,
                    UsageLedgerEntry {
                        org_id: principal.org_id,
                        space_id,
                        user_id: Some(principal.user_id),
                        provider_id: resolved_provider_id,
                        model: &model,
                        prompt_tokens: raw.prompt_tokens,
                        completion_tokens: raw.completion_tokens,
                        cache_read_tokens: raw.cache_usage.cache_read_input_tokens,
                        cache_write_5m_tokens: raw.cache_usage.ephemeral_5m_input_tokens,
                        cache_write_1h_tokens: raw.cache_usage.ephemeral_1h_input_tokens,
                        fallback_from_provider_id: fallback_notice
                            .as_ref()
                            .map(|n| n.from_provider_id),
                        latency_ms,
                        status,
                        error_code: None,
                        attempts: raw.attempts,
                    },
                )
                .await?;
                let cache_usage = raw.cache_usage.has_any().then_some(raw.cache_usage);
                Ok(StreamTurnOutput {
                    content: raw.content,
                    thinking: raw.thinking,
                    tool_calls: raw.tool_calls,
                    usage: CompletionUsage {
                        prompt_tokens: raw.prompt_tokens,
                        completion_tokens: raw.completion_tokens,
                        latency_ms,
                        cancelled: raw.cancelled,
                    },
                    finish_reason: raw.finish_reason,
                    context_window: context_window_for_model(&model),
                    cache_usage,
                    fallback_notice,
                })
            }
            Err(call_err) => {
                let _ = repo::record_usage(
                    &self.db,
                    UsageLedgerEntry {
                        org_id: principal.org_id,
                        space_id,
                        user_id: Some(principal.user_id),
                        provider_id: resolved_provider_id,
                        model: &model,
                        prompt_tokens: estimate_rich_prompt_tokens(messages),
                        completion_tokens: 0,
                        cache_read_tokens: 0,
                        cache_write_5m_tokens: 0,
                        cache_write_1h_tokens: 0,
                        fallback_from_provider_id: None,
                        latency_ms,
                        status: "failed",
                        error_code: Some(&call_err.error_code),
                        attempts: call_err.attempts,
                    },
                )
                .await;
                Err(call_err.err)
            }
        }
    }

    /// Aggregates token usage over the past `days` days for `principal.org_id`.
    pub async fn usage_summary(
        &self,
        principal: &Principal,
        days: i32,
    ) -> Result<UsageSummary, AppError> {
        repo::query_usage_summary(&self.db, principal.org_id, days).await
    }

    async fn resolve_provider_for_chat(
        &self,
        org_id: OrgId,
        provider_id: Option<ProviderId>,
    ) -> Result<Option<ProviderRow>, AppError> {
        if let Some(pid) = provider_id {
            let provider = repo::load_provider(&self.db, org_id, pid).await?;
            if !provider.summary.enabled {
                return Err(AppError::BadRequest(format!(
                    "provider '{}' is disabled",
                    provider.summary.name
                )));
            }
            return Ok(Some(provider));
        }

        repo::find_default_enabled_provider(&self.db, org_id).await
    }

    async fn build_fallback_candidates(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
        primary: ProviderRow,
        primary_model: &str,
    ) -> Result<Vec<FallbackCandidate>, AppError> {
        let primary_key = self.resolve_api_key(org_id, primary.secret_id).await?;
        let mut candidates = vec![FallbackCandidate {
            provider: primary.summary.clone(),
            model: primary_model.to_string(),
            api_key: primary_key,
        }];

        let chain_entries = match space_id {
            Some(sid) => repo::load_space_fallback_chain(&self.db, org_id, sid)
                .await
                .unwrap_or_default(),
            None => Vec::new(),
        };
        let enabled_rows = repo::list_enabled_provider_rows(&self.db, org_id)
            .await
            .unwrap_or_default();

        for entry in chain_entries {
            if entry.provider_id == primary.summary.id {
                continue;
            }
            if let Some(row) = enabled_rows
                .iter()
                .find(|r| r.summary.id == entry.provider_id && !is_mock_url(&r.summary.base_url))
            {
                let model = trim_non_empty(entry.model.as_deref())
                    .unwrap_or(&row.summary.default_model)
                    .to_string();
                let api_key = self.resolve_api_key(org_id, row.secret_id).await?;
                candidates.push(FallbackCandidate {
                    provider: row.summary.clone(),
                    model,
                    api_key,
                });
            }
        }

        Ok(candidates)
    }

    async fn upsert_provider_secret(
        &self,
        principal: &Principal,
        provider_id: ProviderId,
        plaintext: &[u8],
    ) -> Result<SecretId, AppError> {
        self.secrets
            .upsert_secret(
                principal.org_id,
                SecretScopeType::Provider,
                Some(provider_id.as_uuid()),
                "api_key",
                plaintext,
                Some(principal.user_id),
            )
            .await
    }

    async fn persist_cooldowns(&self, cooldowns: &[ProviderCooldownState]) {
        for cd in cooldowns {
            if let Err(err) = repo::upsert_provider_cooldown(&self.db, cd).await {
                tracing::warn!(
                    error = format!("{err:#}"),
                    "failed persisting gateway provider cooldown"
                );
            }
        }
    }

    async fn record_provider_audit(
        &self,
        principal: &Principal,
        action: &str,
        provider_id: ProviderId,
        meta: serde_json::Value,
    ) -> Result<(), AppError> {
        let id = provider_id.to_string();
        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                action,
                "llm_provider",
                Some(&id),
                meta,
                None,
            )
            .await?;
        Ok(())
    }

    async fn resolve_api_key(
        &self,
        org_id: OrgId,
        secret_id: Option<SecretId>,
    ) -> Result<Option<String>, AppError> {
        let Some(sid) = secret_id else {
            return Ok(None);
        };
        let bytes = self.secrets.get_secret_plaintext(org_id, sid).await?;
        let key = String::from_utf8(bytes).map_err(|err| {
            AppError::Internal(format!("stored provider secret is not UTF-8: {err}"))
        })?;
        Ok(Some(key))
    }
}

fn trim_non_empty(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

fn require_non_empty<'a>(raw: &'a str, label: &str) -> Result<&'a str, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(format!("{label} must not be empty")));
    }
    Ok(trimmed)
}

fn to_json<T: serde::Serialize>(val: &T, label: &str) -> Result<serde_json::Value, AppError> {
    serde_json::to_value(val)
        .map_err(|err| AppError::Internal(format!("failed serializing {label}: {err}")))
}

fn require_org_admin(principal: &Principal) -> Result<(), AppError> {
    if matches!(principal.role, Role::Owner | Role::Admin) {
        Ok(())
    } else {
        Err(AppError::Forbidden(
            "organization owner or admin role is required".into(),
        ))
    }
}
