//! L3 Connectors service (`ConnectorsService`): connector lifecycle, rate-limited inbound sync
//! with antiloop guard, and HITL-governed outbound writebacks.

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::connectors::{
    ConnectorInboundSyncRequest, ConnectorSummary, ConnectorSyncResult, ConnectorSyncRunSummary,
    ConnectorWritebackRequest, CreateConnectorRequest, UpdateConnectorRequest,
};
use fdbase_proto::{
    AppError, ApprovalId, ConnectorDirection, ConnectorId, ConnectorStatus, ConnectorSyncRunId,
    ConnectorSyncStatus, OrgId, Principal, Role, SpaceId,
};
use serde_json::json;

use crate::domain::{
    DEFAULT_RATE_LIMIT_RPM, compute_echo_token, is_self_origin_echo, validate_connector_kind,
    validate_idempotency_key, validate_name, validate_plugin_id, validate_rate_limit_rpm,
    validate_target_external_id,
};
use crate::repo::{
    AccessScope, ConnectorsRepo, InsertConnectorParams, InsertSyncRunParams, MAX_LIST_LIMIT,
    UpdateConnectorParams,
};

const DEFAULT_RUNS_LIMIT: i64 = 50;

/// L3 Connectors service backed strictly by PG17 (`connector_*` tables).
#[derive(Debug, Clone)]
pub struct ConnectorsService {
    repo: ConnectorsRepo,
}

impl ConnectorsService {
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self {
            repo: ConnectorsRepo::new(db),
        }
    }

    fn scope_for(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    /// Lists connectors in a space (bounded to `<= 200`).
    pub async fn list_connectors(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<ConnectorSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        self.repo
            .list_connectors(principal.org_id, space_id, MAX_LIST_LIMIT)
            .await
    }

    /// Fetches a single connector by ID after enforcing space membership.
    pub async fn get_connector(
        &self,
        principal: &Principal,
        id: ConnectorId,
    ) -> Result<ConnectorSummary, AppError> {
        let connector = self
            .repo
            .get_connector(principal.org_id, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("connector '{id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), connector.space_id)
            .await?;
        Ok(connector)
    }

    /// Creates a new external connector in a space.
    pub async fn create_connector(
        &self,
        principal: &Principal,
        req: CreateConnectorRequest,
    ) -> Result<ConnectorSummary, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), req.space_id)
            .await?;

        let name = validate_name(&req.name)?;
        let connector_kind = validate_connector_kind(&req.connector_kind)?;
        let plugin_id = validate_plugin_id(&req.plugin_id)?;
        let rate_limit_rpm =
            validate_rate_limit_rpm(req.rate_limit_rpm.unwrap_or(DEFAULT_RATE_LIMIT_RPM))?;
        let require_writeback_approval = req.require_writeback_approval.unwrap_or(true);
        let config_json = req.config_json.unwrap_or_else(|| json!({}));
        if !config_json.is_object() {
            return Err(AppError::BadRequest(
                "config_json must be a JSON object".into(),
            ));
        }

        self.repo
            .insert_connector(InsertConnectorParams {
                id: ConnectorId::new(),
                org_id: principal.org_id,
                space_id: req.space_id,
                name: &name,
                connector_kind: &connector_kind,
                plugin_id: &plugin_id,
                rate_limit_rpm,
                require_writeback_approval,
                config_json: &config_json,
                created_by: Some(principal.user_id),
            })
            .await
    }

    /// Updates connector metadata, operational status, rate limit, or cursor.
    pub async fn update_connector(
        &self,
        principal: &Principal,
        id: ConnectorId,
        req: UpdateConnectorRequest,
    ) -> Result<ConnectorSummary, AppError> {
        let existing = self.get_connector(principal, id).await?;
        let name = match req.name {
            Some(raw) => validate_name(&raw)?,
            None => existing.name,
        };
        let status = req.status.unwrap_or(existing.status);
        let rate_limit_rpm = match req.rate_limit_rpm {
            Some(rpm) => validate_rate_limit_rpm(rpm)?,
            None => existing.rate_limit_rpm,
        };
        let require_writeback_approval = req
            .require_writeback_approval
            .unwrap_or(existing.require_writeback_approval);
        let cursor_json = req.cursor_json.unwrap_or(existing.cursor_json);

        self.repo
            .update_connector(UpdateConnectorParams {
                org_id: principal.org_id,
                id,
                name: &name,
                status,
                rate_limit_rpm,
                require_writeback_approval,
                cursor_json: &cursor_json,
            })
            .await?
            .ok_or_else(|| AppError::NotFound(format!("connector '{id}' not found")))
    }

    /// Deletes a connector and its cascaded sync runs and antiloop tokens.
    pub async fn delete_connector(
        &self,
        principal: &Principal,
        id: ConnectorId,
    ) -> Result<bool, AppError> {
        let _ = self.get_connector(principal, id).await?;
        self.repo.delete_connector(principal.org_id, id).await
    }

    /// Lists recent sync and writeback runs for a connector (bounded to `<= 200`).
    pub async fn list_sync_runs(
        &self,
        principal: &Principal,
        connector_id: ConnectorId,
        limit: Option<usize>,
    ) -> Result<Vec<ConnectorSyncRunSummary>, AppError> {
        let _ = self.get_connector(principal, connector_id).await?;
        let bounded = limit
            .and_then(|v| i64::try_from(v).ok())
            .unwrap_or(DEFAULT_RUNS_LIMIT)
            .clamp(1, MAX_LIST_LIMIT);
        self.repo
            .list_sync_runs(principal.org_id, connector_id, bounded)
            .await
    }

    /// Purges all connectors owned by a space (invoked during space teardown).
    pub async fn delete_space_connectors(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        self.repo.delete_space_connectors(org_id, space_id).await
    }

    /// Processes an inbound sync batch with rate-limit enforcement and antiloop protection.
    ///
    /// If `origin_echo` identifies an FDBase self-origin or either `origin_echo` or
    /// `idempotency_key` matches a previously recorded outbound echo token, the batch is
    /// immediately blocked without advancing `cursor_json`.
    pub async fn process_inbound_sync(
        &self,
        principal: &Principal,
        connector_id: ConnectorId,
        req: ConnectorInboundSyncRequest,
    ) -> Result<ConnectorSyncResult, AppError> {
        let connector = self.get_connector(principal, connector_id).await?;
        if connector.status == ConnectorStatus::Paused {
            return Err(AppError::Conflict(format!(
                "connector '{connector_id}' is paused"
            )));
        }
        let idempotency_key = validate_idempotency_key(&req.idempotency_key)?;
        let origin_echo_trimmed = req
            .origin_echo
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let recent_runs = self.repo.count_recent_runs(connector_id).await?;
        if recent_runs >= i64::from(connector.rate_limit_rpm) {
            let run = self
                .repo
                .insert_sync_run(InsertSyncRunParams {
                    id: ConnectorSyncRunId::new(),
                    org_id: principal.org_id,
                    space_id: connector.space_id,
                    connector_id,
                    direction: ConnectorDirection::Inbound,
                    status: ConnectorSyncStatus::RateLimited,
                    idempotency_key: &idempotency_key,
                    origin_echo: origin_echo_trimmed,
                    records_processed: 0,
                    cursor_after_json: &connector.cursor_json,
                    approval_id: None,
                    message: Some("inbound sync rate limit exceeded"),
                })
                .await?;
            let updated = self
                .repo
                .update_connector_sync_state(
                    principal.org_id,
                    connector_id,
                    None,
                    ConnectorSyncStatus::RateLimited,
                )
                .await?;
            return Ok(ConnectorSyncResult {
                run,
                connector: updated,
                antiloop_blocked: false,
                rate_limited: true,
                requires_approval: false,
                approval_id: None,
                outbound_echo_token: None,
            });
        }

        let is_self = is_self_origin_echo(origin_echo_trimmed);
        let seen_origin = match origin_echo_trimmed {
            Some(tok) => self.repo.has_antiloop_token(connector_id, tok).await?,
            None => false,
        };
        let seen_idem = self
            .repo
            .has_antiloop_token(connector_id, &idempotency_key)
            .await?;

        if is_self || seen_origin || seen_idem {
            let run = self
                .repo
                .insert_sync_run(InsertSyncRunParams {
                    id: ConnectorSyncRunId::new(),
                    org_id: principal.org_id,
                    space_id: connector.space_id,
                    connector_id,
                    direction: ConnectorDirection::Inbound,
                    status: ConnectorSyncStatus::BlockedAntiloop,
                    idempotency_key: &idempotency_key,
                    origin_echo: origin_echo_trimmed,
                    records_processed: 0,
                    cursor_after_json: &connector.cursor_json,
                    approval_id: None,
                    message: Some("inbound event blocked by antiloop guard"),
                })
                .await?;
            let updated = self
                .repo
                .update_connector_sync_state(
                    principal.org_id,
                    connector_id,
                    None,
                    ConnectorSyncStatus::BlockedAntiloop,
                )
                .await?;
            return Ok(ConnectorSyncResult {
                run,
                connector: updated,
                antiloop_blocked: true,
                rate_limited: false,
                requires_approval: false,
                approval_id: None,
                outbound_echo_token: None,
            });
        }

        let next_cursor = req
            .next_cursor_json
            .unwrap_or_else(|| connector.cursor_json.clone());
        let records_processed = i32::try_from(req.records_json.len()).unwrap_or(i32::MAX);
        let run = self
            .repo
            .insert_sync_run(InsertSyncRunParams {
                id: ConnectorSyncRunId::new(),
                org_id: principal.org_id,
                space_id: connector.space_id,
                connector_id,
                direction: ConnectorDirection::Inbound,
                status: ConnectorSyncStatus::Succeeded,
                idempotency_key: &idempotency_key,
                origin_echo: origin_echo_trimmed,
                records_processed,
                cursor_after_json: &next_cursor,
                approval_id: None,
                message: Some("inbound sync completed"),
            })
            .await?;
        let updated = self
            .repo
            .update_connector_sync_state(
                principal.org_id,
                connector_id,
                Some(&next_cursor),
                ConnectorSyncStatus::Succeeded,
            )
            .await?;

        Ok(ConnectorSyncResult {
            run,
            connector: updated,
            antiloop_blocked: false,
            rate_limited: false,
            requires_approval: false,
            approval_id: None,
            outbound_echo_token: None,
        })
    }

    /// Requests an outbound writeback through a connector.
    ///
    /// Always records the deterministic `outbound_echo_token` in `connector_antiloop_seen`
    /// so any echoed inbound webhook is intercepted. When `require_writeback_approval` is
    /// enabled, creates a `PendingApproval` run awaiting L4 HITL approval attachment.
    pub async fn request_writeback(
        &self,
        principal: &Principal,
        connector_id: ConnectorId,
        req: ConnectorWritebackRequest,
    ) -> Result<ConnectorSyncResult, AppError> {
        let connector = self.get_connector(principal, connector_id).await?;
        if connector.status == ConnectorStatus::Paused {
            return Err(AppError::Conflict(format!(
                "connector '{connector_id}' is paused"
            )));
        }
        let idempotency_key = validate_idempotency_key(&req.idempotency_key)?;
        let target_external_id = validate_target_external_id(&req.target_external_id)?;

        let recent_runs = self.repo.count_recent_runs(connector_id).await?;
        if recent_runs >= i64::from(connector.rate_limit_rpm) {
            let run = self
                .repo
                .insert_sync_run(InsertSyncRunParams {
                    id: ConnectorSyncRunId::new(),
                    org_id: principal.org_id,
                    space_id: connector.space_id,
                    connector_id,
                    direction: ConnectorDirection::Outbound,
                    status: ConnectorSyncStatus::RateLimited,
                    idempotency_key: &idempotency_key,
                    origin_echo: None,
                    records_processed: 0,
                    cursor_after_json: &connector.cursor_json,
                    approval_id: None,
                    message: Some("outbound writeback rate limit exceeded"),
                })
                .await?;
            let updated = self
                .repo
                .update_connector_sync_state(
                    principal.org_id,
                    connector_id,
                    None,
                    ConnectorSyncStatus::RateLimited,
                )
                .await?;
            return Ok(ConnectorSyncResult {
                run,
                connector: updated,
                antiloop_blocked: false,
                rate_limited: true,
                requires_approval: false,
                approval_id: None,
                outbound_echo_token: None,
            });
        }

        let echo_token = compute_echo_token(connector_id, &idempotency_key, &target_external_id);
        self.repo
            .record_antiloop_token(
                connector_id,
                principal.org_id,
                connector.space_id,
                &echo_token,
            )
            .await?;

        let (status, records_processed, requires_approval, default_msg) =
            if connector.require_writeback_approval {
                (
                    ConnectorSyncStatus::PendingApproval,
                    0,
                    true,
                    "writeback awaiting HITL approval",
                )
            } else {
                (
                    ConnectorSyncStatus::Succeeded,
                    1,
                    false,
                    "outbound writeback executed",
                )
            };
        let note_msg = req
            .note
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(default_msg);

        let run = self
            .repo
            .insert_sync_run(InsertSyncRunParams {
                id: ConnectorSyncRunId::new(),
                org_id: principal.org_id,
                space_id: connector.space_id,
                connector_id,
                direction: ConnectorDirection::Outbound,
                status,
                idempotency_key: &idempotency_key,
                origin_echo: Some(&echo_token),
                records_processed,
                cursor_after_json: &connector.cursor_json,
                approval_id: None,
                message: Some(note_msg),
            })
            .await?;
        let updated = self
            .repo
            .update_connector_sync_state(principal.org_id, connector_id, None, status)
            .await?;

        Ok(ConnectorSyncResult {
            run,
            connector: updated,
            antiloop_blocked: false,
            rate_limited: false,
            requires_approval,
            approval_id: None,
            outbound_echo_token: Some(echo_token),
        })
    }

    /// Attaches a kernel L1 HITL `approval_id` to a `PendingApproval` writeback run.
    pub async fn attach_writeback_approval(
        &self,
        org_id: OrgId,
        run_id: ConnectorSyncRunId,
        approval_id: ApprovalId,
    ) -> Result<ConnectorSyncRunSummary, AppError> {
        self.repo
            .attach_run_approval(org_id, run_id, approval_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("connector sync run '{run_id}' not found")))
    }

    /// Completes a `PendingApproval` outbound writeback run after an L1 HITL decision.
    pub async fn complete_writeback_approval(
        &self,
        org_id: OrgId,
        run_id: ConnectorSyncRunId,
        approved: bool,
        note: Option<&str>,
    ) -> Result<ConnectorSyncRunSummary, AppError> {
        let existing = self
            .repo
            .get_sync_run(org_id, run_id)
            .await?
            .ok_or_else(|| {
                AppError::NotFound(format!("connector sync run '{run_id}' not found"))
            })?;
        if existing.status != ConnectorSyncStatus::PendingApproval {
            return Err(AppError::Conflict(format!(
                "connector sync run '{run_id}' is not pending approval"
            )));
        }

        let (next_status, records, fallback_msg) = if approved {
            (
                ConnectorSyncStatus::Succeeded,
                1,
                "writeback approved and executed",
            )
        } else {
            (ConnectorSyncStatus::Failed, 0, "writeback rejected by HITL")
        };
        let msg = note
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_msg);

        let updated_run = self
            .repo
            .complete_run_approval(org_id, run_id, next_status, records, Some(msg))
            .await?
            .ok_or_else(|| {
                AppError::Conflict(format!(
                    "connector sync run '{run_id}' was already resolved"
                ))
            })?;

        let _ = self
            .repo
            .update_connector_sync_state(org_id, updated_run.connector_id, None, next_status)
            .await?;

        Ok(updated_run)
    }
}
