//! Orchestration service for LLM provider lifecycle, secret encryption & server-side
//! re-sealing clone, RBAC, audit logging, streaming completions, and token usage accounting.

use std::time::Instant;

use fdbase_platform::db::DbPool;
use fdbase_platform::vault::SecretStore;
use fdbase_proto::dto::ext::ToolDescriptor;
use fdbase_proto::dto::gateway::{
    CloneProviderRequest, CreateProviderRequest, FetchProviderModelsRequest,
    FetchProviderModelsResponse, GatewayModelsResponse, ProviderSummary, ProviderTestResponse,
    TestProviderRequest, UpdateProviderRequest, UsageSummary,
};
use fdbase_proto::{
    AppError, OrgId, Principal, ProviderId, ProviderKind, Role, SecretId, SecretScopeType, SpaceId,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use crate::audit::AuditService;

use super::catalog::{build_model_catalog, context_window_for_model};
use super::client::{
    FallbackCandidate, StreamFailure, build_gateway_http_client, stream_mock_turn_with_events,
    stream_remote_provider_with_fallback_chain,
};
use super::domain::{
    ChatMessage, CompletionUsage, GatewayChatMessage, ReasoningEffort, StreamDelta,
    StreamTurnOutput, is_mock_url, validate_provider_url_with_local_loopback,
};
use super::fallback::{ModelFallbackNotice, OrgCooldownStore};
use super::probe::{
    fetch_upstream_models, mock_fetch_models_response, mock_probe_response, probe_provider,
};
use super::protocol::{validate_custom_headers, validate_extra_body, validate_model_overrides};
use super::repo::{self, InsertProviderParams, ProviderRow, UpdateProviderParams};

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
    /// (IMDS remains unconditionally blocked).
    #[must_use]
    pub const fn with_local_openai_loopback(mut self, allow: bool) -> Self {
        self.allow_local_openai_loopback = allow;
        self
    }

    fn http_for_provider(&self, kind: ProviderKind) -> &reqwest::Client {
        if kind == ProviderKind::Ollama
            || (self.allow_local_openai_loopback
                && matches!(
                    kind,
                    ProviderKind::OpenaiCompatible | ProviderKind::OpenaiResponses
                ))
        {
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

    /// Lists unified model catalog metadata derived from enabled providers for `principal.org_id`.
    pub async fn list_models(
        &self,
        principal: &Principal,
    ) -> Result<GatewayModelsResponse, AppError> {
        let providers = repo::list_providers(&self.db, principal.org_id).await?;
        Ok(build_model_catalog(&providers))
    }

    /// Registers a new LLM provider, encrypting any supplied API key (or server-side re-sealing
    /// from `clone_secret_from_provider_id` within the same org) in [`SecretStore`].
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
        let extra_headers = validate_custom_headers(&req.extra_headers.unwrap_or_default())?;
        let extra_body =
            validate_extra_body(&req.extra_body.unwrap_or_else(|| Value::Object(Map::new())))?;
        let model_overrides = validate_model_overrides(req.model_overrides.unwrap_or_default())?;
        let sort_order = req.sort_order.unwrap_or(0);

        let provider_id = ProviderId::new();
        let is_default = req.is_default.unwrap_or(false);
        let enabled = req.enabled.unwrap_or(true);

        let mut models = req.models.unwrap_or_default();
        if models.is_empty() {
            models.push(default_model.to_string());
        }
        let models_json = to_json_value(&models, "models")?;
        let extra_headers_json = to_json_value(&extra_headers, "extra_headers")?;
        let model_overrides_json = to_json_value(&model_overrides, "model_overrides")?;

        let secret_id = if let Some(api_key) = trim_non_empty(req.api_key.as_deref()) {
            Some(
                self.upsert_provider_secret(principal, provider_id, api_key.as_bytes())
                    .await?,
            )
        } else if let Some(source_pid) = req.clone_secret_from_provider_id {
            let source = repo::load_provider(&self.db, principal.org_id, source_pid).await?;
            self.reseal_provider_secret_from_row(principal, source.secret_id, provider_id)
                .await?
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
                extra_body_json: &extra_body,
                model_overrides_json: &model_overrides_json,
                sort_order,
            },
        )
        .await?;

        self.record_provider_audit(
            principal,
            "provider.created",
            &summary.id.to_string(),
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

    /// Clones an existing provider within `principal.org_id`, re-sealing any Vault secret
    /// server-side into a fresh independent `SecretId` without exposing plaintext to clients.
    pub async fn clone_provider(
        &self,
        principal: &Principal,
        source_provider_id: ProviderId,
        req: CloneProviderRequest,
    ) -> Result<ProviderSummary, AppError> {
        require_org_admin(principal)?;
        let source = repo::load_provider(&self.db, principal.org_id, source_provider_id).await?;
        let target_id = ProviderId::new();

        let new_name = match req.name {
            Some(ref n) => require_non_empty(n, "cloned provider name")?.to_string(),
            None => format!("{} (Copy)", source.summary.name),
        };
        let new_enabled = req.enabled.unwrap_or(source.summary.enabled);

        let new_secret_id = self
            .reseal_provider_secret_from_row(principal, source.secret_id, target_id)
            .await?;

        let models_json = to_json_value(&source.summary.models, "models")?;
        let extra_headers_json = to_json_value(&source.summary.extra_headers, "extra_headers")?;
        let model_overrides_json =
            to_json_value(&source.summary.model_overrides, "model_overrides")?;

        let summary = repo::insert_provider(
            &self.db,
            InsertProviderParams {
                provider_id: target_id,
                org_id: principal.org_id,
                name: &new_name,
                kind: source.summary.kind,
                base_url: &source.summary.base_url,
                default_model: &source.summary.default_model,
                models_json: &models_json,
                secret_id: new_secret_id,
                is_default: false,
                enabled: new_enabled,
                extra_headers_json: &extra_headers_json,
                extra_body_json: &source.summary.extra_body,
                model_overrides_json: &model_overrides_json,
                sort_order: source.summary.sort_order.saturating_add(1),
            },
        )
        .await?;

        self.record_provider_audit(
            principal,
            "provider.cloned",
            &summary.id.to_string(),
            json!({
                "source_provider_id": source_provider_id.to_string(),
                "name": summary.name,
                "has_api_key": summary.has_api_key,
            }),
        )
        .await?;

        Ok(summary)
    }

    /// Updates an existing LLM provider configuration (including `kind`, custom headers,
    /// `extra_body`, sparse `model_overrides`, `enabled`, and optional secret rotation).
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
            None => validate_provider_url_with_local_loopback(
                &existing.summary.base_url,
                new_kind,
                self.allow_local_openai_loopback,
            )?,
        };
        let new_default_model = match req.default_model.as_deref() {
            Some(m) => require_non_empty(m, "default_model")?.to_string(),
            None => existing.summary.default_model.clone(),
        };

        let new_models = req
            .models
            .unwrap_or_else(|| existing.summary.models.clone());
        let models_json = to_json_value(&new_models, "models")?;

        let new_extra_headers = match req.extra_headers {
            Some(raw) => validate_custom_headers(&raw)?,
            None => existing.summary.extra_headers.clone(),
        };
        let extra_headers_json = to_json_value(&new_extra_headers, "extra_headers")?;

        let new_extra_body = match req.extra_body {
            Some(raw) => validate_extra_body(&raw)?,
            None => existing.summary.extra_body.clone(),
        };

        let new_model_overrides = match req.model_overrides {
            Some(raw) => validate_model_overrides(raw)?,
            None => existing.summary.model_overrides.clone(),
        };
        let model_overrides_json = to_json_value(&new_model_overrides, "model_overrides")?;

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
                extra_body_json: &new_extra_body,
                model_overrides_json: &model_overrides_json,
                sort_order: new_sort_order,
            },
        )
        .await?;

        self.record_provider_audit(
            principal,
            "provider.updated",
            &summary.id.to_string(),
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
            &provider_id.to_string(),
            json!({ "name": existing.summary.name }),
        )
        .await?;

        Ok(())
    }

    /// Probes connectivity to an LLM provider using default streaming inference mode.
    pub async fn test_provider(
        &self,
        principal: &Principal,
        provider_id: ProviderId,
    ) -> Result<ProviderTestResponse, AppError> {
        self.test_provider_with_options(principal, provider_id, TestProviderRequest::default())
            .await
    }

    /// Probes connectivity to an LLM provider with explicit probe mode (`inference` or `models`)
    /// and optional model override.
    pub async fn test_provider_with_options(
        &self,
        principal: &Principal,
        provider_id: ProviderId,
        req: TestProviderRequest,
    ) -> Result<ProviderTestResponse, AppError> {
        let provider = repo::load_provider(&self.db, principal.org_id, provider_id).await?;
        let mode = req.mode.unwrap_or_default();
        if is_mock_url(&provider.summary.base_url) {
            let model = req.model.unwrap_or(provider.summary.default_model);
            return Ok(mock_probe_response(provider.summary.base_url, mode, model));
        }

        let api_key = self
            .resolve_api_key(principal.org_id, provider.secret_id)
            .await?;
        let http = self.http_for_provider(provider.summary.kind);
        Ok(probe_provider(
            http,
            &provider.summary,
            api_key.as_deref(),
            mode,
            req.model.as_deref(),
        )
        .await)
    }

    /// Fetches available upstream models for a persisted provider (SSRF-validated).
    pub async fn fetch_provider_models(
        &self,
        principal: &Principal,
        provider_id: ProviderId,
    ) -> Result<FetchProviderModelsResponse, AppError> {
        require_org_admin(principal)?;
        let provider = repo::load_provider(&self.db, principal.org_id, provider_id).await?;
        if is_mock_url(&provider.summary.base_url) {
            return Ok(mock_fetch_models_response(
                provider.summary.base_url,
                provider.summary.models,
            ));
        }

        let api_key = self
            .resolve_api_key(principal.org_id, provider.secret_id)
            .await?;
        let http = self.http_for_provider(provider.summary.kind);
        Ok(fetch_upstream_models(
            http,
            provider.summary.kind,
            &provider.summary.base_url,
            api_key.as_deref(),
            &provider.summary.extra_headers,
        )
        .await)
    }

    /// Fetches available upstream models for an unsaved draft provider (SSRF-validated).
    pub async fn fetch_draft_models(
        &self,
        principal: &Principal,
        req: FetchProviderModelsRequest,
    ) -> Result<FetchProviderModelsResponse, AppError> {
        require_org_admin(principal)?;
        let base_url = validate_provider_url_with_local_loopback(
            &req.base_url,
            req.kind,
            self.allow_local_openai_loopback,
        )?;
        let extra_headers = validate_custom_headers(&req.extra_headers.unwrap_or_default())?;
        if is_mock_url(&base_url) {
            return Ok(mock_fetch_models_response(base_url, Vec::new()));
        }

        let api_key = trim_non_empty(req.api_key.as_deref());
        let http = self.http_for_provider(req.kind);
        Ok(fetch_upstream_models(http, req.kind, &base_url, api_key, &extra_headers).await)
    }

    /// Streams a chat completion over SSE or the deterministic local mock responder,
    /// respecting `cancel` immediately via `tokio::select!` and recording `llm_usage_ledger`.
    #[allow(clippy::too_many_arguments)] // reason: stable public gateway streaming entry point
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

    /// Streams a chat completion with optional tool schemas and rich message history,
    /// assembling incremental SSE `tool_calls` / `tool_use` fragments alongside text deltas.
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

        let (resolved_provider_id, model, override_ctx_window, fallback_notice, outcome) =
            match resolved {
                None => {
                    let model = trim_non_empty(model_override)
                        .unwrap_or("fdbase-local-mock")
                        .to_string();
                    let res = stream_mock_turn_with_events(messages, cancel.clone(), event_tx)
                        .await
                        .map_err(StreamFailure::from_app_error);
                    (None, model, None, None, res)
                }
                Some(provider) => {
                    let model = trim_non_empty(model_override)
                        .unwrap_or(&provider.summary.default_model)
                        .to_string();
                    let pid = Some(provider.summary.id);
                    let ov_ctx = provider
                        .summary
                        .model_overrides
                        .get(&model)
                        .and_then(|o| o.context_window);
                    if is_mock_url(&provider.summary.base_url) {
                        let res = stream_mock_turn_with_events(messages, cancel.clone(), event_tx)
                            .await
                            .map_err(StreamFailure::from_app_error);
                        (pid, model, ov_ctx, None, res)
                    } else {
                        for cd in repo::list_active_org_cooldowns(&self.db, principal.org_id)
                            .await
                            .unwrap_or_default()
                        {
                            self.cooldowns.upsert_from_db(cd);
                        }
                        let candidates = self
                            .build_fallback_candidates(principal.org_id, space_id, provider, &model)
                            .await?;
                        match stream_remote_provider_with_fallback_chain(
                            |kind| self.http_for_provider(kind),
                            &candidates,
                            &self.cooldowns,
                            messages,
                            tools,
                            parsed_effort,
                            cancel.clone(),
                            event_tx,
                        )
                        .await
                        {
                            Ok(done) => {
                                repo::persist_cooldowns(&self.db, &done.new_cooldowns).await;
                                if let Some(ref notice) = done.notice {
                                    let _ = self.fallback_notices.send(notice.clone());
                                }
                                (
                                    Some(done.provider_id),
                                    done.model,
                                    done.context_window_override,
                                    done.notice,
                                    Ok(done.outcome),
                                )
                            }
                            Err(fail) => {
                                repo::persist_cooldowns(&self.db, &fail.new_cooldowns).await;
                                (pid, model, ov_ctx, None, Err(fail.call_err))
                            }
                        }
                    }
                }
            };

        let latency_ms = i32::try_from(start.elapsed().as_millis()).unwrap_or(i32::MAX);
        repo::record_stream_usage(
            &self.db,
            principal.org_id,
            space_id,
            principal.user_id,
            resolved_provider_id,
            &model,
            latency_ms,
            fallback_notice.as_ref().map(|n| n.from_provider_id),
            messages,
            &outcome,
        )
        .await?;
        match outcome {
            Ok(raw) => {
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
                    context_window: override_ctx_window
                        .or_else(|| context_window_for_model(&model)),
                    model,
                    cache_usage,
                    fallback_notice,
                    thought_signatures: raw.thought_signatures,
                })
            }
            Err(failure) => Err(failure.error),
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

    async fn reseal_provider_secret_from_row(
        &self,
        principal: &Principal,
        source_secret_id: Option<SecretId>,
        target_provider_id: ProviderId,
    ) -> Result<Option<SecretId>, AppError> {
        let Some(src_sid) = source_secret_id else {
            return Ok(None);
        };
        let plaintext = self
            .secrets
            .get_secret_plaintext(principal.org_id, src_sid)
            .await?;
        Ok(Some(
            self.upsert_provider_secret(principal, target_provider_id, &plaintext)
                .await?,
        ))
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
        for (row, model) in
            repo::load_fallback_candidate_rows(&self.db, org_id, space_id, primary.summary.id).await
        {
            let api_key = self.resolve_api_key(org_id, row.secret_id).await?;
            candidates.push(FallbackCandidate {
                provider: row.summary,
                model,
                api_key,
            });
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

    async fn record_provider_audit(
        &self,
        principal: &Principal,
        action: &str,
        target_id: &str,
        detail: Value,
    ) -> Result<(), AppError> {
        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                action,
                "llm_provider",
                Some(target_id),
                detail,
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

fn to_json_value<T: Serialize>(value: &T, field: &str) -> Result<Value, AppError> {
    serde_json::to_value(value)
        .map_err(|err| AppError::Internal(format!("failed serializing {field}: {err}")))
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
