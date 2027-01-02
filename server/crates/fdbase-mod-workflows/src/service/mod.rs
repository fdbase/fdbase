//! L3 Workflows orchestration service (`WorkflowService`): definitions CRUD, Vault webhook
//! secret verification, idempotent triggering, cancel/retry, schedule polling, event matching,
//! and orphan recovery.

mod runner;

use std::sync::Arc;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::vault::SecretStore;
use fdbase_proto::dto::workflows::{
    CreateWorkflowRequest, UpdateWorkflowRequest, WorkflowDefinitionSummary, WorkflowRunDetail,
    WorkflowRunSummary,
};
use fdbase_proto::{
    AppError, ApprovalId, OrgId, Principal, Role, SecretScopeType, SpaceId, UserId, WorkflowId,
    WorkflowRunId, WorkflowStepRunId, WorkflowTriggerKind,
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::cron::compute_next_workflow_run;
use crate::domain::{constant_time_eq, topological_order, validate_steps, validate_workflow_name};
use crate::executor::{DefaultNoopExecutor, WorkflowStepExecutor};
use crate::repo::{
    AccessScope, CreateRunOutcome, CreateRunParams, InsertDefinitionParams, MAX_LIST_LIMIT,
    UpdateDefinitionParams, WorkflowRepo,
};

const DEFAULT_RUNS_LIMIT: i64 = 50;
const DEFAULT_SCHEDULE_POLL_LIMIT: i64 = 50;
const MAX_IDEMPOTENCY_KEY_LEN: usize = 128;

/// Metadata emitted when a workflow step pauses for HITL approval so L1 orchestration can
/// create a kernel `approvals` record and link it via [`WorkflowService::attach_step_approval`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowPendingApproval {
    pub run_id: WorkflowRunId,
    pub step_run_id: WorkflowStepRunId,
    pub space_id: SpaceId,
    pub workflow_id: WorkflowId,
    pub step_key: String,
    pub title: String,
    pub summary: String,
    pub payload_json: Value,
}

/// Outcome of triggering, resuming, or retrying a workflow run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowExecutionResult {
    pub detail: WorkflowRunDetail,
    pub pending_approval: Option<WorkflowPendingApproval>,
}

/// L3 Workflows service backed strictly by PG17 (`workflow_*` tables), `SecretStore`,
/// and a pluggable [`WorkflowStepExecutor`].
#[derive(Clone)]
pub struct WorkflowService {
    pub(super) repo: WorkflowRepo,
    secrets: SecretStore,
    pub(super) executor: Arc<dyn WorkflowStepExecutor>,
    pub(super) cancel: CancellationToken,
}

impl std::fmt::Debug for WorkflowService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkflowService")
            .field("repo", &self.repo)
            .finish_non_exhaustive()
    }
}

impl WorkflowService {
    /// Creates a `WorkflowService` wired with [`DefaultNoopExecutor`].
    #[must_use]
    pub fn new(db: DbPool, secrets: SecretStore) -> Self {
        Self {
            repo: WorkflowRepo::new(db),
            secrets,
            executor: Arc::new(DefaultNoopExecutor),
            cancel: CancellationToken::new(),
        }
    }

    /// Consumes `self` and attaches a custom L1 [`WorkflowStepExecutor`].
    #[must_use]
    pub fn with_executor(mut self, executor: Arc<dyn WorkflowStepExecutor>) -> Self {
        self.executor = executor;
        self
    }

    /// Returns a cloned handle wired to a custom L1 [`WorkflowStepExecutor`].
    #[must_use]
    pub fn with_executor_override(&self, executor: Arc<dyn WorkflowStepExecutor>) -> Self {
        Self {
            repo: self.repo.clone(),
            secrets: self.secrets.clone(),
            executor,
            cancel: self.cancel.clone(),
        }
    }

    /// Returns a cloned handle wired to a server shutdown [`CancellationToken`].
    #[must_use]
    pub fn with_cancel_token(&self, cancel: CancellationToken) -> Self {
        Self {
            repo: self.repo.clone(),
            secrets: self.secrets.clone(),
            executor: Arc::clone(&self.executor),
            cancel,
        }
    }

    pub(super) fn scope_for(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    fn webhook_secret_name(workflow_id: WorkflowId) -> String {
        format!("workflow_webhook_{workflow_id}")
    }

    fn compute_schedule_next_run(
        trigger_kind: WorkflowTriggerKind,
        trigger_config_json: &Value,
        enabled: bool,
    ) -> Result<Option<DateTime<Utc>>, AppError> {
        if trigger_kind != WorkflowTriggerKind::Schedule {
            return Ok(None);
        }
        let next = compute_next_workflow_run(trigger_config_json, Utc::now())?;
        if enabled {
            if next.is_none() {
                return Err(AppError::BadRequest(
                    "enabled schedule workflow requires trigger_config_json.cron".into(),
                ));
            }
            Ok(next)
        } else {
            Ok(None)
        }
    }

    fn normalize_idempotency_key(raw: Option<&str>) -> Result<Option<String>, AppError> {
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        if trimmed.len() > MAX_IDEMPOTENCY_KEY_LEN {
            return Err(AppError::BadRequest(format!(
                "idempotency_key exceeds {MAX_IDEMPOTENCY_KEY_LEN} characters"
            )));
        }
        Ok(Some(trimmed.to_string()))
    }

    /// Lists workflow definitions in a space (bounded to `<= 200`).
    pub async fn list_workflows(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<WorkflowDefinitionSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        self.repo
            .list_definitions(principal.org_id, space_id, MAX_LIST_LIMIT)
            .await
    }

    /// Fetches a single workflow definition by ID after enforcing space membership.
    pub async fn get_workflow(
        &self,
        principal: &Principal,
        id: WorkflowId,
    ) -> Result<WorkflowDefinitionSummary, AppError> {
        let rec = self
            .repo
            .get_definition(principal.org_id, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), rec.summary.space_id)
            .await?;
        Ok(rec.summary)
    }

    /// Creates a new workflow definition, encrypting any provided `webhook_secret` in Vault
    /// and initializing `next_run_at` for enabled scheduled workflows.
    pub async fn create_workflow(
        &self,
        principal: &Principal,
        req: CreateWorkflowRequest,
    ) -> Result<WorkflowDefinitionSummary, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), req.space_id)
            .await?;

        let name = validate_workflow_name(&req.name)?;
        let steps = validate_steps(&req.steps)?;
        let description = req.description.unwrap_or_default().trim().to_string();
        let trigger_kind = req.trigger_kind.unwrap_or(WorkflowTriggerKind::Manual);
        let trigger_config_json = req.trigger_config_json.unwrap_or_else(|| json!({}));
        let enabled = req.enabled.unwrap_or(true);
        let next_run_at =
            Self::compute_schedule_next_run(trigger_kind, &trigger_config_json, enabled)?;

        let workflow_id = WorkflowId::new();
        let webhook_secret_id = if let Some(raw_secret) = req.webhook_secret.as_deref() {
            let trimmed = raw_secret.trim();
            if trimmed.is_empty() {
                None
            } else {
                let secret_id = self
                    .secrets
                    .upsert_secret(
                        principal.org_id,
                        SecretScopeType::Space,
                        Some(req.space_id.as_uuid()),
                        &Self::webhook_secret_name(workflow_id),
                        trimmed.as_bytes(),
                        Some(principal.user_id),
                    )
                    .await?;
                Some(secret_id)
            }
        } else {
            None
        };

        let rec = self
            .repo
            .insert_definition(InsertDefinitionParams {
                id: workflow_id,
                org_id: principal.org_id,
                space_id: req.space_id,
                name: &name,
                description: &description,
                trigger_kind,
                trigger_config_json: &trigger_config_json,
                steps: &steps,
                enabled,
                webhook_secret_id,
                next_run_at,
                created_by: Some(principal.user_id),
            })
            .await?;
        Ok(rec.summary)
    }

    /// Updates an existing workflow definition, increments its `version`, and recomputes
    /// `next_run_at` when schedule configuration or enabled status changes.
    pub async fn update_workflow(
        &self,
        principal: &Principal,
        id: WorkflowId,
        req: UpdateWorkflowRequest,
    ) -> Result<WorkflowDefinitionSummary, AppError> {
        let existing = self
            .repo
            .get_definition(principal.org_id, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), existing.summary.space_id)
            .await?;

        let name = match req.name.as_deref() {
            Some(n) => validate_workflow_name(n)?,
            None => existing.summary.name.clone(),
        };
        let description = req
            .description
            .map(|d| d.trim().to_string())
            .unwrap_or_else(|| existing.summary.description.clone());
        let trigger_kind = req.trigger_kind.unwrap_or(existing.summary.trigger_kind);
        let trigger_config_json = req
            .trigger_config_json
            .unwrap_or_else(|| existing.summary.trigger_config_json.clone());
        let steps = match req.steps.as_deref() {
            Some(s) => validate_steps(s)?,
            None => existing.summary.steps.clone(),
        };
        let enabled = req.enabled.unwrap_or(existing.summary.enabled);
        let next_run_at =
            Self::compute_schedule_next_run(trigger_kind, &trigger_config_json, enabled)?;

        let mut webhook_secret_id = existing.webhook_secret_id;
        if let Some(raw_secret) = req.webhook_secret.as_deref() {
            let trimmed = raw_secret.trim();
            if trimmed.is_empty() {
                if let Some(old_id) = webhook_secret_id.take() {
                    let _ = self.secrets.delete_secret(principal.org_id, old_id).await?;
                }
            } else {
                let secret_id = self
                    .secrets
                    .upsert_secret(
                        principal.org_id,
                        SecretScopeType::Space,
                        Some(existing.summary.space_id.as_uuid()),
                        &Self::webhook_secret_name(id),
                        trimmed.as_bytes(),
                        Some(principal.user_id),
                    )
                    .await?;
                webhook_secret_id = Some(secret_id);
            }
        }

        let rec = self
            .repo
            .update_definition(UpdateDefinitionParams {
                org_id: principal.org_id,
                id,
                name: &name,
                description: &description,
                trigger_kind,
                trigger_config_json: &trigger_config_json,
                steps: &steps,
                enabled,
                webhook_secret_id,
                next_run_at,
            })
            .await?;
        Ok(rec.summary)
    }

    /// Deletes a workflow definition, its cascading runs, and its Vault webhook secret.
    pub async fn delete_workflow(
        &self,
        principal: &Principal,
        id: WorkflowId,
    ) -> Result<SpaceId, AppError> {
        let existing = self
            .repo
            .get_definition(principal.org_id, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), existing.summary.space_id)
            .await?;

        let deleted = self.repo.delete_definition(principal.org_id, id).await?;
        if let Some(rec) = deleted
            && let Some(secret_id) = rec.webhook_secret_id
        {
            let _ = self
                .secrets
                .delete_secret(principal.org_id, secret_id)
                .await;
        }
        Ok(existing.summary.space_id)
    }

    /// Verifies a caller-supplied webhook secret using constant-time byte comparison against
    /// the decrypted Vault secret (authenticated org-scoped variant).
    pub async fn verify_webhook_secret(
        &self,
        org_id: OrgId,
        workflow_id: WorkflowId,
        provided_secret: &str,
    ) -> Result<bool, AppError> {
        let rec = self
            .repo
            .get_definition(org_id, workflow_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{workflow_id}' not found")))?;
        let Some(secret_id) = rec.webhook_secret_id else {
            return Ok(false);
        };
        let expected = self.secrets.get_secret_plaintext(org_id, secret_id).await?;
        Ok(constant_time_eq(&expected, provided_secret.as_bytes()))
    }

    /// Locates a workflow by ID without requiring a JWT principal, verifies `provided_secret`
    /// in constant time against Vault, and returns `(org_id, space_id, workflow_def)`.
    pub async fn verify_webhook_secret_public(
        &self,
        workflow_id: WorkflowId,
        provided_secret: &str,
    ) -> Result<(OrgId, SpaceId, WorkflowDefinitionSummary), AppError> {
        let trimmed = provided_secret.trim();
        if trimmed.is_empty() {
            return Err(AppError::Unauthorized(
                "missing or invalid X-Webhook-Secret header".into(),
            ));
        }
        let rec = self
            .repo
            .get_definition_by_id_public(workflow_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{workflow_id}' not found")))?;
        let Some(secret_id) = rec.webhook_secret_id else {
            return Err(AppError::Unauthorized(
                "workflow has no webhook secret configured".into(),
            ));
        };
        let expected = self
            .secrets
            .get_secret_plaintext(rec.summary.org_id, secret_id)
            .await?;
        if !constant_time_eq(&expected, trimmed.as_bytes()) {
            return Err(AppError::Unauthorized(
                "invalid X-Webhook-Secret header".into(),
            ));
        }
        Ok((rec.summary.org_id, rec.summary.space_id, rec.summary))
    }

    /// Lists workflow runs in a space, optionally filtered by `workflow_id` (bounded to `<= 200`).
    pub async fn list_runs(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        workflow_id: Option<WorkflowId>,
        limit: Option<usize>,
    ) -> Result<Vec<WorkflowRunSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        let bounded = limit
            .and_then(|v| i64::try_from(v).ok())
            .unwrap_or(DEFAULT_RUNS_LIMIT)
            .clamp(1, MAX_LIST_LIMIT);
        self.repo
            .list_runs(principal.org_id, space_id, workflow_id, bounded)
            .await
    }

    /// Loads a workflow run along with all of its per-step checkpoint rows.
    pub async fn get_run_detail(
        &self,
        principal: &Principal,
        run_id: WorkflowRunId,
    ) -> Result<WorkflowRunDetail, AppError> {
        let run_rec = self
            .repo
            .get_run(principal.org_id, run_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), run_rec.summary.space_id)
            .await?;
        let steps = self.repo.list_step_runs(principal.org_id, run_id).await?;
        Ok(WorkflowRunDetail {
            run: run_rec.summary,
            steps,
        })
    }

    /// Triggers a new workflow run (no idempotency key), snapshotting the DAG and driving
    /// execution until completion, failure, or HITL approval suspension.
    pub async fn trigger_workflow(
        &self,
        principal: &Principal,
        workflow_id: WorkflowId,
        trigger_kind: WorkflowTriggerKind,
        input_json: Value,
    ) -> Result<WorkflowExecutionResult, AppError> {
        self.trigger_workflow_with_idempotency(
            principal,
            workflow_id,
            trigger_kind,
            input_json,
            None,
        )
        .await
    }

    /// Triggers a new workflow run with an optional `idempotency_key`.
    pub async fn trigger_workflow_with_idempotency(
        &self,
        principal: &Principal,
        workflow_id: WorkflowId,
        trigger_kind: WorkflowTriggerKind,
        input_json: Value,
        idempotency_key: Option<&str>,
    ) -> Result<WorkflowExecutionResult, AppError> {
        let def = self
            .repo
            .get_definition(principal.org_id, workflow_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{workflow_id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), def.summary.space_id)
            .await?;
        self.trigger_definition_internal(
            &def.summary,
            trigger_kind,
            input_json,
            idempotency_key,
            Some(principal),
            Some(principal.user_id),
        )
        .await
    }

    /// System/background trigger entry point (for unauthenticated webhooks, cron scheduler,
    /// and space event dispatchers where caller authorization was already verified at L1).
    pub async fn trigger_workflow_system(
        &self,
        org_id: OrgId,
        workflow_id: WorkflowId,
        trigger_kind: WorkflowTriggerKind,
        input_json: Value,
        idempotency_key: Option<&str>,
        actor: Option<&Principal>,
    ) -> Result<WorkflowExecutionResult, AppError> {
        let def = self
            .repo
            .get_definition(org_id, workflow_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{workflow_id}' not found")))?;
        let triggered_by = actor.map(|p| p.user_id).or(def.summary.created_by);
        self.trigger_definition_internal(
            &def.summary,
            trigger_kind,
            input_json,
            idempotency_key,
            actor,
            triggered_by,
        )
        .await
    }

    /// Creates a persisted `pending` workflow run without driving it yet (supports `?async=true`).
    pub async fn create_pending_run(
        &self,
        principal: &Principal,
        workflow_id: WorkflowId,
        trigger_kind: WorkflowTriggerKind,
        input_json: Value,
        idempotency_key: Option<&str>,
    ) -> Result<(WorkflowRunDetail, bool), AppError> {
        let def = self
            .repo
            .get_definition(principal.org_id, workflow_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{workflow_id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), def.summary.space_id)
            .await?;
        if !def.summary.enabled {
            return Err(AppError::BadRequest(format!(
                "workflow '{workflow_id}' is disabled"
            )));
        }
        let norm_key = Self::normalize_idempotency_key(idempotency_key)?;
        let ordered_steps = topological_order(&def.summary.steps)?;
        let outcome = self
            .repo
            .create_run_with_steps(CreateRunParams {
                run_id: WorkflowRunId::new(),
                org_id: def.summary.org_id,
                space_id: def.summary.space_id,
                workflow_id: def.summary.id,
                workflow_version: def.summary.version,
                trigger_kind,
                input_json: &input_json,
                idempotency_key: norm_key.as_deref(),
                triggered_by: Some(principal.user_id),
                ordered_steps: &ordered_steps,
            })
            .await?;
        match outcome {
            CreateRunOutcome::Created(detail) => Ok((detail, true)),
            CreateRunOutcome::Existing(detail) => Ok((detail, false)),
        }
    }

    async fn trigger_definition_internal(
        &self,
        def: &WorkflowDefinitionSummary,
        trigger_kind: WorkflowTriggerKind,
        input_json: Value,
        idempotency_key: Option<&str>,
        actor: Option<&Principal>,
        triggered_by: Option<UserId>,
    ) -> Result<WorkflowExecutionResult, AppError> {
        if !def.enabled {
            return Err(AppError::BadRequest(format!(
                "workflow '{}' is disabled",
                def.id
            )));
        }
        let norm_key = Self::normalize_idempotency_key(idempotency_key)?;
        let ordered_steps = topological_order(&def.steps)?;
        let outcome = self
            .repo
            .create_run_with_steps(CreateRunParams {
                run_id: WorkflowRunId::new(),
                org_id: def.org_id,
                space_id: def.space_id,
                workflow_id: def.id,
                workflow_version: def.version,
                trigger_kind,
                input_json: &input_json,
                idempotency_key: norm_key.as_deref(),
                triggered_by,
                ordered_steps: &ordered_steps,
            })
            .await?;

        match outcome {
            CreateRunOutcome::Existing(detail) => Ok(WorkflowExecutionResult {
                detail,
                pending_approval: None,
            }),
            CreateRunOutcome::Created(created) => {
                self.drive_run(def.org_id, created.run.id, actor).await
            }
        }
    }

    /// Persists a kernel HITL `approval_id` onto the suspended step run and parent run.
    pub async fn attach_step_approval(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        step_run_id: WorkflowStepRunId,
        approval_id: ApprovalId,
    ) -> Result<WorkflowRunDetail, AppError> {
        self.repo
            .attach_step_approval(org_id, run_id, step_run_id, approval_id)
            .await?;
        self.load_run_detail_internal(org_id, run_id).await
    }

    /// Cancels an active (`pending`, `running`, or `waiting_approval`) workflow run.
    pub async fn cancel_run(
        &self,
        principal: &Principal,
        run_id: WorkflowRunId,
        reason: Option<&str>,
    ) -> Result<WorkflowRunDetail, AppError> {
        let run_rec = self
            .repo
            .get_run(principal.org_id, run_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), run_rec.summary.space_id)
            .await?;

        let cancel_reason = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("cancelled by user");
        self.repo
            .cancel_run_atomic(principal.org_id, run_id, cancel_reason)
            .await
    }

    /// Retries a `failed` or `cancelled` workflow run from the failed step (`from_scratch = false`)
    /// or from the beginning (`from_scratch = true`).
    pub async fn retry_run(
        &self,
        principal: &Principal,
        run_id: WorkflowRunId,
        from_scratch: bool,
    ) -> Result<WorkflowExecutionResult, AppError> {
        let run_rec = self
            .repo
            .get_run(principal.org_id, run_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), run_rec.summary.space_id)
            .await?;

        let _ = self
            .repo
            .reset_run_for_retry(principal.org_id, run_id, from_scratch)
            .await?;
        self.drive_run(principal.org_id, run_id, Some(principal))
            .await
    }

    /// Marks stale `running`/`pending` workflow runs older than `stale_after_secs` as `failed`.
    pub async fn recover_orphaned_runs(&self, stale_after_secs: u64) -> Result<usize, AppError> {
        let clamped_secs = i64::try_from(stale_after_secs.max(1)).unwrap_or(3_600);
        let cutoff = Utc::now() - chrono::Duration::seconds(clamped_secs);
        self.repo.recover_orphaned_runs(cutoff).await
    }

    /// Atomically polls and claims due scheduled workflows (`next_run_at <= now`), advancing each
    /// workflow's `next_run_at` strictly past `now`.
    pub async fn poll_due_scheduled_workflows(
        &self,
        now: DateTime<Utc>,
    ) -> Result<Vec<WorkflowDefinitionSummary>, AppError> {
        self.repo
            .claim_due_scheduled_definitions(now, DEFAULT_SCHEDULE_POLL_LIMIT)
            .await
    }

    /// Lists enabled `event`-triggered workflows in `(org_id, space_id)` matching `event_type`.
    pub async fn list_enabled_event_workflows(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        event_type: &str,
    ) -> Result<Vec<WorkflowDefinitionSummary>, AppError> {
        let target = event_type.trim();
        if target.is_empty() {
            return Ok(Vec::new());
        }
        let all = self
            .repo
            .list_enabled_event_definitions(org_id, space_id)
            .await?;
        Ok(all
            .into_iter()
            .filter(|wf| event_config_matches(&wf.trigger_config_json, target))
            .collect())
    }

    /// Lists enabled `event`-triggered workflows across all spaces matching a host-level
    /// `event_type` (such as ADR-0010 `updater.*` lifecycle events).
    pub async fn list_all_enabled_event_workflows(
        &self,
        event_type: &str,
    ) -> Result<Vec<WorkflowDefinitionSummary>, AppError> {
        let target = event_type.trim();
        if target.is_empty() {
            return Ok(Vec::new());
        }
        let all = self.repo.list_all_enabled_event_definitions().await?;
        Ok(all
            .into_iter()
            .filter(|wf| event_config_matches(&wf.trigger_config_json, target))
            .collect())
    }

    /// `SpaceDeleteHook`: removes all `workflow_*` rows and Vault webhook secrets for a space.
    pub async fn delete_space_workflows(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let secret_ids = self.repo.delete_space_definitions(org_id, space_id).await?;
        for secret_id in secret_ids {
            let _ = self.secrets.delete_secret(org_id, secret_id).await;
        }
        Ok(())
    }
}

fn event_config_matches(trigger_config_json: &Value, event_type: &str) -> bool {
    let Some(configured) = trigger_config_json
        .get("event_type")
        .or_else(|| trigger_config_json.get("event"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    if configured == "*" || configured.eq_ignore_ascii_case(event_type) {
        return true;
    }
    if let Some(prefix) = configured.strip_suffix('*') {
        return event_type.len() >= prefix.len()
            && event_type[..prefix.len()].eq_ignore_ascii_case(prefix);
    }
    false
}
