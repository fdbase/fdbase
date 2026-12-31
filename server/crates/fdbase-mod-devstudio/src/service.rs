//! L3 DevStudio service (`DevStudioService`): diagnostic probe execution and bounded history.

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::devstudio::{DevStudioProbeSummary, RunDevStudioProbeRequest};
use fdbase_proto::{AppError, DevStudioProbeId, OrgId, Principal, Role, SpaceId};

use crate::domain::evaluate_probe;
use crate::repo::{AccessScope, DevStudioRepo, InsertProbeParams, MAX_LIST_LIMIT};

const DEFAULT_PROBES_LIMIT: i64 = 50;

/// L3 DevStudio service backed strictly by PG17 (`devstudio_*` tables).
#[derive(Debug, Clone)]
pub struct DevStudioService {
    repo: DevStudioRepo,
}

impl DevStudioService {
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self {
            repo: DevStudioRepo::new(db),
        }
    }

    fn scope_for(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    /// Lists recorded DevStudio diagnostic probes in a space (bounded to `<= 100`).
    pub async fn list_probes(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        limit: Option<usize>,
    ) -> Result<Vec<DevStudioProbeSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        let bounded = limit
            .and_then(|v| i64::try_from(v).ok())
            .unwrap_or(DEFAULT_PROBES_LIMIT)
            .clamp(1, MAX_LIST_LIMIT);
        self.repo
            .list_probes(principal.org_id, space_id, bounded)
            .await
    }

    /// Executes a DevStudio diagnostic probe (`manifest`, `webhook_signature`, `wire_frame`,
    /// or `fitout_preview`) and persists only sanitized diagnostics (never `test_secret`).
    pub async fn run_probe(
        &self,
        principal: &Principal,
        req: RunDevStudioProbeRequest,
    ) -> Result<DevStudioProbeSummary, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), req.space_id)
            .await?;

        let outcome = evaluate_probe(
            &req.probe_kind,
            &req.payload_json,
            req.signature_header.as_deref(),
            req.test_secret.as_deref(),
        )?;

        let diagnostics_json = serde_json::to_value(&outcome.diagnostics).map_err(|e| {
            AppError::Internal(format!("failed serializing probe diagnostics: {e}"))
        })?;

        self.repo
            .insert_probe(InsertProbeParams {
                id: DevStudioProbeId::new(),
                org_id: principal.org_id,
                space_id: req.space_id,
                probe_kind: outcome.probe_kind,
                ok: outcome.ok,
                summary: &outcome.summary,
                diagnostics_json: &diagnostics_json,
                created_by: Some(principal.user_id),
            })
            .await
    }

    /// Purges all DevStudio probe records owned by a space.
    pub async fn delete_space_devstudio(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        self.repo.delete_space_devstudio(org_id, space_id).await
    }
}
