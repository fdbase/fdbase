//! PostgreSQL 17 persistence layer for `channel_bindings`, `channel_im_cards`, and
//! `channel_callback_nonces`.
//!
//! Strictly touches only `channel_*` tables plus read-only kernel `spaces` / `space_members`
//! access checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::channels::{ChannelBindingSummary, ChannelImCardSummary};
use fdbase_proto::{
    AppError, ApprovalId, ChannelBindingId, ChannelCardId, ChannelCardStatus, ChannelProviderKind,
    ConversationId, OrgId, SecretId, SpaceId, UserId,
};
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

const BINDING_COLS: &str = "id, org_id, space_id, provider_kind, display_name, external_chat_id, \
    conversation_id, enabled, signing_secret_id, created_at, updated_at";

const CARD_COLS: &str = "id, binding_id, space_id, approval_id, callback_token, title, summary, \
    status, expires_at, created_at, resolved_at";

/// Maximum rows returned by bounded list queries.
pub(crate) const MAX_LIST_LIMIT: i64 = 200;

/// Access scope derived from an authenticated [`fdbase_proto::Principal`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

/// Internal binding record including the optional Vault `signing_secret_id`.
#[derive(Debug, Clone)]
pub(crate) struct ChannelBindingRecord {
    pub(crate) summary: ChannelBindingSummary,
    pub(crate) signing_secret_id: Option<SecretId>,
}

/// Parameters for inserting a new `channel_bindings` row.
pub(crate) struct InsertBindingParams<'a> {
    pub(crate) id: ChannelBindingId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) provider_kind: ChannelProviderKind,
    pub(crate) display_name: &'a str,
    pub(crate) external_chat_id: &'a str,
    pub(crate) conversation_id: Option<ConversationId>,
    pub(crate) signing_secret_id: Option<SecretId>,
    pub(crate) created_by: Option<UserId>,
}

/// Parameters for inserting a new `channel_im_cards` row.
pub(crate) struct InsertCardParams<'a> {
    pub(crate) id: ChannelCardId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) binding_id: ChannelBindingId,
    pub(crate) approval_id: ApprovalId,
    pub(crate) callback_token: &'a str,
    pub(crate) title: &'a str,
    pub(crate) summary: &'a str,
    pub(crate) expires_at: DateTime<Utc>,
}

/// PostgreSQL 17 repository for `channel_*` tables.
#[derive(Debug, Clone)]
pub(crate) struct ChannelsRepo {
    db: DbPool,
}

impl ChannelsRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    pub(crate) async fn ensure_space_access(
        &self,
        scope: AccessScope,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM spaces s WHERE s.id = $1 AND s.org_id = $2 \
             AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                 WHERE sm.space_id = s.id AND sm.user_id = $4)))",
        )
        .bind(space_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|e| db_err("checking space access", e))?;
        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    pub(crate) async fn list_bindings(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        limit: i64,
    ) -> Result<Vec<ChannelBindingSummary>, AppError> {
        let bounded = limit.clamp(1, MAX_LIST_LIMIT);
        let sql = format!(
            "SELECT {BINDING_COLS} FROM channel_bindings \
             WHERE org_id = $1 AND space_id = $2 \
             ORDER BY updated_at DESC \
             LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(bounded)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing channel bindings", e))?;
        rows.iter()
            .map(|r| Ok(row_to_binding_record(r)?.summary))
            .collect()
    }

    pub(crate) async fn get_binding(
        &self,
        org_id: OrgId,
        id: ChannelBindingId,
    ) -> Result<Option<ChannelBindingRecord>, AppError> {
        let sql =
            format!("SELECT {BINDING_COLS} FROM channel_bindings WHERE id = $1 AND org_id = $2");
        let row = sqlx::query(&sql)
            .bind(id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching channel binding", e))?;
        row.as_ref().map(row_to_binding_record).transpose()
    }

    pub(crate) async fn insert_binding(
        &self,
        params: InsertBindingParams<'_>,
    ) -> Result<ChannelBindingRecord, AppError> {
        let sql = format!(
            "INSERT INTO channel_bindings \
             (id, org_id, space_id, provider_kind, display_name, external_chat_id, \
              conversation_id, enabled, signing_secret_id, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8, $9) \
             RETURNING {BINDING_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(params.id.as_uuid())
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(params.provider_kind.as_str())
            .bind(params.display_name)
            .bind(params.external_chat_id)
            .bind(params.conversation_id.map(|c| c.as_uuid()))
            .bind(params.signing_secret_id.map(|s| s.as_uuid()))
            .bind(params.created_by.map(|u| u.as_uuid()))
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("inserting channel binding", e))?;
        row_to_binding_record(&row)
    }

    pub(crate) async fn delete_binding(
        &self,
        org_id: OrgId,
        id: ChannelBindingId,
    ) -> Result<bool, AppError> {
        let res = sqlx::query("DELETE FROM channel_bindings WHERE id = $1 AND org_id = $2")
            .bind(id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting channel binding", e))?;
        Ok(res.rows_affected() > 0)
    }

    pub(crate) async fn delete_space_channels(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        let res = sqlx::query("DELETE FROM channel_bindings WHERE org_id = $1 AND space_id = $2")
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting space channel bindings", e))?;
        Ok(res.rows_affected())
    }

    pub(crate) async fn insert_card(
        &self,
        params: InsertCardParams<'_>,
    ) -> Result<ChannelImCardSummary, AppError> {
        let sql = format!(
            "INSERT INTO channel_im_cards \
             (id, org_id, space_id, binding_id, approval_id, callback_token, \
              title, summary, status, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sent', $9) \
             RETURNING {CARD_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(params.id.as_uuid())
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(params.binding_id.as_uuid())
            .bind(params.approval_id.as_uuid())
            .bind(params.callback_token)
            .bind(params.title)
            .bind(params.summary)
            .bind(params.expires_at)
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("inserting channel IM card", e))?;
        row_to_card(&row)
    }

    pub(crate) async fn list_cards(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        binding_id: Option<ChannelBindingId>,
        limit: i64,
    ) -> Result<Vec<ChannelImCardSummary>, AppError> {
        let bounded = limit.clamp(1, MAX_LIST_LIMIT);
        let rows = if let Some(bid) = binding_id {
            let sql = format!(
                "SELECT {CARD_COLS} FROM channel_im_cards \
                 WHERE org_id = $1 AND space_id = $2 AND binding_id = $3 \
                 ORDER BY created_at DESC \
                 LIMIT $4"
            );
            sqlx::query(&sql)
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .bind(bid.as_uuid())
                .bind(bounded)
                .fetch_all(self.db.pool())
                .await
                .map_err(|e| db_err("listing channel IM cards", e))?
        } else {
            let sql = format!(
                "SELECT {CARD_COLS} FROM channel_im_cards \
                 WHERE org_id = $1 AND space_id = $2 \
                 ORDER BY created_at DESC \
                 LIMIT $3"
            );
            sqlx::query(&sql)
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .bind(bounded)
                .fetch_all(self.db.pool())
                .await
                .map_err(|e| db_err("listing channel IM cards", e))?
        };
        rows.iter().map(row_to_card).collect()
    }

    pub(crate) async fn get_card_by_token(
        &self,
        org_id: OrgId,
        callback_token: &str,
    ) -> Result<Option<ChannelImCardSummary>, AppError> {
        let sql = format!(
            "SELECT {CARD_COLS} FROM channel_im_cards \
             WHERE org_id = $1 AND callback_token = $2"
        );
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(callback_token)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching channel IM card by token", e))?;
        row.as_ref().map(row_to_card).transpose()
    }

    pub(crate) async fn mark_card_expired(
        &self,
        org_id: OrgId,
        card_id: ChannelCardId,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE channel_im_cards \
             SET status = 'expired', resolved_at = now() \
             WHERE id = $1 AND org_id = $2 AND status = 'sent'",
        )
        .bind(card_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("marking channel IM card expired", e))?;
        Ok(())
    }

    pub(crate) async fn resolve_card(
        &self,
        org_id: OrgId,
        card_id: ChannelCardId,
        status: ChannelCardStatus,
    ) -> Result<Option<ChannelImCardSummary>, AppError> {
        let sql = format!(
            "UPDATE channel_im_cards \
             SET status = $3, resolved_at = now() \
             WHERE id = $1 AND org_id = $2 AND status = 'sent' \
             RETURNING {CARD_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(card_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(status.as_str())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("resolving channel IM card", e))?;
        row.as_ref().map(row_to_card).transpose()
    }

    /// Atomically records `(binding_id, nonce)` and returns `true` iff it had not been seen before.
    pub(crate) async fn record_callback_nonce(
        &self,
        binding_id: ChannelBindingId,
        org_id: OrgId,
        space_id: SpaceId,
        nonce: &str,
    ) -> Result<bool, AppError> {
        let res = sqlx::query(
            "INSERT INTO channel_callback_nonces (binding_id, org_id, space_id, nonce) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (binding_id, nonce) DO NOTHING",
        )
        .bind(binding_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(nonce)
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("recording channel callback nonce", e))?;
        Ok(res.rows_affected() > 0)
    }
}

fn col<'r, T>(row: &'r PgRow, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("failed reading column '{name}': {e}")))
}

fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("database error while {op}: {err}"))
}

fn row_to_binding_record(row: &PgRow) -> Result<ChannelBindingRecord, AppError> {
    let provider_str: String = col(row, "provider_kind")?;
    let provider_kind: ChannelProviderKind = provider_str.parse()?;
    let id: Uuid = col(row, "id")?;
    let org_id: Uuid = col(row, "org_id")?;
    let space_id: Uuid = col(row, "space_id")?;
    let conversation_id: Option<Uuid> = col(row, "conversation_id")?;
    let signing_secret_id: Option<Uuid> = col(row, "signing_secret_id")?;
    let created_at: DateTime<Utc> = col(row, "created_at")?;
    let updated_at: DateTime<Utc> = col(row, "updated_at")?;
    Ok(ChannelBindingRecord {
        summary: ChannelBindingSummary {
            id: ChannelBindingId::from_uuid(id),
            org_id: OrgId::from_uuid(org_id),
            space_id: SpaceId::from_uuid(space_id),
            provider_kind,
            display_name: col(row, "display_name")?,
            external_chat_id: col(row, "external_chat_id")?,
            conversation_id: conversation_id.map(ConversationId::from_uuid),
            enabled: col(row, "enabled")?,
            has_signing_secret: signing_secret_id.is_some(),
            created_at,
            updated_at,
        },
        signing_secret_id: signing_secret_id.map(SecretId::from_uuid),
    })
}

fn row_to_card(row: &PgRow) -> Result<ChannelImCardSummary, AppError> {
    let status_str: String = col(row, "status")?;
    let status: ChannelCardStatus = status_str.parse()?;
    let id: Uuid = col(row, "id")?;
    let binding_id: Uuid = col(row, "binding_id")?;
    let space_id: Uuid = col(row, "space_id")?;
    let approval_id: Uuid = col(row, "approval_id")?;
    let expires_at: DateTime<Utc> = col(row, "expires_at")?;
    let created_at: DateTime<Utc> = col(row, "created_at")?;
    let resolved_at: Option<DateTime<Utc>> = col(row, "resolved_at")?;
    Ok(ChannelImCardSummary {
        id: ChannelCardId::from_uuid(id),
        binding_id: ChannelBindingId::from_uuid(binding_id),
        space_id: SpaceId::from_uuid(space_id),
        approval_id: ApprovalId::from_uuid(approval_id),
        callback_token: col(row, "callback_token")?,
        title: col(row, "title")?,
        summary: col(row, "summary")?,
        status,
        expires_at,
        created_at,
        resolved_at,
    })
}
