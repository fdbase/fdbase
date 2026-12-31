//! Legacy / internal-test-only co-transactional PostgreSQL 17 memory store (`agent_memories`).
//!
//! # ADR-0006 Single Source of Truth Notice
//!
//! `memory_entries` (created in `server/migrations/0023_memory_hub.sql` and managed by
//! `fdbase_ext::memory::MemoryHub`) is the **single PostgreSQL 17 source of truth (SSOT)** for
//! Space memory. This parallel `agent_memories` table and its helper functions are **legacy /
//! internal-test-only** (kept for existing co-transactional red-team tests such as
//! `memory_redteam_e2e.rs`) and must not be used for new production memory persistence.
//!
//! Never constructs its own database pool: every read/write borrows the caller's
//! `&mut sqlx::Transaction<'_, sqlx::Postgres>` so memory mutations commit or roll back
//! atomically alongside the caller's business state changes.

use chrono::{DateTime, Utc};
use fdbase_proto::{AppError, ConversationId, OrgId, SpaceId};
use serde::{Deserialize, Serialize};
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::db::DbPool;
use crate::memory::secrets::redact_secrets;
use crate::memory::tokens::estimate_tokens;

/// Legacy / internal-test-only idempotent PostgreSQL 17 DDL for the `agent_memories` table.
///
/// Production code must use `memory_entries` (`0023_memory_hub.sql`) via `MemoryHub` (ADR-0006).
pub const AGENT_MEMORIES_SCHEMA_SQL: &str = r"
CREATE TABLE IF NOT EXISTS agent_memories (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL,
    space_id UUID NOT NULL,
    conversation_id UUID NULL,
    memory_kind TEXT NOT NULL,
    memory_key TEXT NOT NULL,
    content TEXT NOT NULL,
    token_estimate INTEGER NOT NULL,
    redaction_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, space_id, memory_kind, memory_key)
);

CREATE INDEX IF NOT EXISTS idx_agent_memories_org_space_updated
    ON agent_memories (org_id, space_id, updated_at DESC, id DESC);
";

/// Input payload for upserting an agent memory entry inside an active PG transaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpsertMemoryInput {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub conversation_id: Option<ConversationId>,
    pub memory_kind: String,
    pub memory_key: String,
    pub content: String,
}

/// Persisted agent memory record returned from PostgreSQL 17.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryRecord {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub conversation_id: Option<ConversationId>,
    pub memory_kind: String,
    pub memory_key: String,
    pub content: String,
    pub token_estimate: i32,
    pub redaction_count: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Ensures the `agent_memories` table and its supporting index exist idempotently.
pub async fn ensure_memory_schema(db: &DbPool) -> Result<(), AppError> {
    sqlx::raw_sql(AGENT_MEMORIES_SCHEMA_SQL)
        .execute(db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed ensuring agent_memories schema: {err}"))
        })?;
    Ok(())
}

/// Upserts a memory record inside the caller's PostgreSQL transaction.
///
/// Unconditionally runs [`redact_secrets`] and [`estimate_tokens`] before writing, guaranteeing
/// that raw unredacted credentials are never persisted.
pub async fn upsert_memory_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    input: &UpsertMemoryInput,
) -> Result<MemoryRecord, AppError> {
    let memory_kind = input.memory_kind.trim();
    if memory_kind.is_empty() {
        return Err(AppError::BadRequest(
            "memory_kind must not be empty".to_string(),
        ));
    }
    let memory_key = input.memory_key.trim();
    if memory_key.is_empty() {
        return Err(AppError::BadRequest(
            "memory_key must not be empty".to_string(),
        ));
    }

    let redacted = redact_secrets(&input.content);
    let token_estimate = i32::try_from(estimate_tokens(&redacted.text)).unwrap_or(i32::MAX);
    let redaction_count = i32::try_from(redacted.redactions.len()).unwrap_or(i32::MAX);
    let new_id = Uuid::new_v4();

    let row = sqlx::query(
        r"
        INSERT INTO agent_memories (
            id,
            org_id,
            space_id,
            conversation_id,
            memory_kind,
            memory_key,
            content,
            token_estimate,
            redaction_count
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (org_id, space_id, memory_kind, memory_key)
        DO UPDATE SET
            conversation_id = EXCLUDED.conversation_id,
            content = EXCLUDED.content,
            token_estimate = EXCLUDED.token_estimate,
            redaction_count = EXCLUDED.redaction_count,
            updated_at = now()
        RETURNING
            id,
            org_id,
            space_id,
            conversation_id,
            memory_kind,
            memory_key,
            content,
            token_estimate,
            redaction_count,
            created_at,
            updated_at
        ",
    )
    .bind(new_id)
    .bind(input.org_id.as_uuid())
    .bind(input.space_id.as_uuid())
    .bind(input.conversation_id.map(|id| id.as_uuid()))
    .bind(memory_kind)
    .bind(memory_key)
    .bind(&redacted.text)
    .bind(token_estimate)
    .bind(redaction_count)
    .fetch_one(&mut **tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed upserting agent memory: {err}")))?;

    decode_memory_row(&row)
}

/// Lists the most recently updated memories for an `(org_id, space_id)` scope inside the caller's
/// transaction.
pub async fn list_memories_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    org_id: OrgId,
    space_id: SpaceId,
    limit: i64,
) -> Result<Vec<MemoryRecord>, AppError> {
    if limit <= 0 {
        return Ok(Vec::new());
    }
    let clamped_limit = limit.min(500);

    let rows = sqlx::query(
        r"
        SELECT
            id,
            org_id,
            space_id,
            conversation_id,
            memory_kind,
            memory_key,
            content,
            token_estimate,
            redaction_count,
            created_at,
            updated_at
        FROM agent_memories
        WHERE org_id = $1 AND space_id = $2
        ORDER BY updated_at DESC, id DESC
        LIMIT $3
        ",
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(clamped_limit)
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed listing agent memories: {err}")))?;

    rows.iter().map(decode_memory_row).collect()
}

/// Fetches a single memory by `(org_id, space_id, memory_kind, memory_key)` inside the caller's
/// transaction.
pub async fn get_memory_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    org_id: OrgId,
    space_id: SpaceId,
    memory_kind: &str,
    memory_key: &str,
) -> Result<Option<MemoryRecord>, AppError> {
    let row = sqlx::query(
        r"
        SELECT
            id,
            org_id,
            space_id,
            conversation_id,
            memory_kind,
            memory_key,
            content,
            token_estimate,
            redaction_count,
            created_at,
            updated_at
        FROM agent_memories
        WHERE org_id = $1
          AND space_id = $2
          AND memory_kind = $3
          AND memory_key = $4
        ",
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(memory_kind.trim())
    .bind(memory_key.trim())
    .fetch_optional(&mut **tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed fetching agent memory: {err}")))?;

    row.as_ref().map(decode_memory_row).transpose()
}

fn decode_memory_row(row: &sqlx::postgres::PgRow) -> Result<MemoryRecord, AppError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("invalid agent_memories.id: {err}")))?;
    let org_id: Uuid = row
        .try_get("org_id")
        .map_err(|err| AppError::Internal(format!("invalid agent_memories.org_id: {err}")))?;
    let space_id: Uuid = row
        .try_get("space_id")
        .map_err(|err| AppError::Internal(format!("invalid agent_memories.space_id: {err}")))?;
    let conversation_id: Option<Uuid> = row.try_get("conversation_id").map_err(|err| {
        AppError::Internal(format!("invalid agent_memories.conversation_id: {err}"))
    })?;
    let memory_kind: String = row
        .try_get("memory_kind")
        .map_err(|err| AppError::Internal(format!("invalid agent_memories.memory_kind: {err}")))?;
    let memory_key: String = row
        .try_get("memory_key")
        .map_err(|err| AppError::Internal(format!("invalid agent_memories.memory_key: {err}")))?;
    let content: String = row
        .try_get("content")
        .map_err(|err| AppError::Internal(format!("invalid agent_memories.content: {err}")))?;
    let token_estimate: i32 = row.try_get("token_estimate").map_err(|err| {
        AppError::Internal(format!("invalid agent_memories.token_estimate: {err}"))
    })?;
    let redaction_count: i32 = row.try_get("redaction_count").map_err(|err| {
        AppError::Internal(format!("invalid agent_memories.redaction_count: {err}"))
    })?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(|err| AppError::Internal(format!("invalid agent_memories.created_at: {err}")))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(|err| AppError::Internal(format!("invalid agent_memories.updated_at: {err}")))?;

    Ok(MemoryRecord {
        id,
        org_id: OrgId::from_uuid(org_id),
        space_id: SpaceId::from_uuid(space_id),
        conversation_id: conversation_id.map(ConversationId::from_uuid),
        memory_kind,
        memory_key,
        content,
        token_estimate,
        redaction_count,
        created_at,
        updated_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::resolve_test_database_url;

    #[tokio::test]
    async fn pg17_upsert_memory_redacts_secrets_before_commit()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        ensure_memory_schema(&db).await?;

        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let conv_id = ConversationId::new();

        let openai = concat!("sk-proj-", "PgStoreTestOpenAiSecret1234567890");
        let aws = concat!("AKIA", "IOSFODNN7EXAMPLE");
        let pem = concat!(
            "-----BEGIN ",
            "PRIVATE KEY-----\n",
            "MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n",
            "-----END PRIVATE KEY-----"
        );
        let jwt = concat!(
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.",
            "eyJzdWIiOiJ1c2VyXzQyIiwicm9sZSI6ImFkbWluIn0.",
            "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        );
        let db_pass = "PgSecretPass2026";
        let db_url = format!("postgres://fdbase:{db_pass}@127.0.0.1:5436/fdbase");

        let input = UpsertMemoryInput {
            org_id,
            space_id,
            conversation_id: Some(conv_id),
            memory_kind: "session_summary".to_string(),
            memory_key: "secret_redaction_check".to_string(),
            content: format!("openai={openai}\naws={aws}\npem={pem}\njwt={jwt}\ndb={db_url}"),
        };

        let mut tx = db.pool().begin().await?;
        let inserted = upsert_memory_in_tx(&mut tx, &input).await?;
        assert!(inserted.redaction_count >= 5);
        assert!(inserted.token_estimate > 0);
        tx.commit().await?;

        // Query PostgreSQL directly to guarantee zero plaintext credentials hit disk.
        let stored_row = sqlx::query(
            "SELECT content, redaction_count FROM agent_memories WHERE org_id = $1 AND space_id = $2 AND memory_kind = $3 AND memory_key = $4",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind("session_summary")
        .bind("secret_redaction_check")
        .fetch_one(db.pool())
        .await?;

        let stored_content: String = stored_row.try_get("content")?;
        let stored_redactions: i32 = stored_row.try_get("redaction_count")?;
        assert!(stored_redactions >= 5);
        for leaked in [
            openai,
            aws,
            "MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA",
            jwt,
            db_pass,
        ] {
            assert!(
                !stored_content.contains(leaked),
                "stored PG row leaked secret fragment: {leaked}"
            );
        }
        assert!(
            stored_content
                .contains("postgres://fdbase:[REDACTED:db_password]@127.0.0.1:5436/fdbase")
        );

        // Verify read helpers inside a fresh transaction.
        let mut read_tx = db.pool().begin().await?;
        let fetched = get_memory_in_tx(
            &mut read_tx,
            org_id,
            space_id,
            "session_summary",
            "secret_redaction_check",
        )
        .await?;
        assert_eq!(fetched.as_ref().map(|r| r.id), Some(inserted.id));
        let listed = list_memories_in_tx(&mut read_tx, org_id, space_id, 10).await?;
        assert_eq!(listed.len(), 1);
        read_tx.commit().await?;

        // Clean up isolated test data.
        sqlx::query("DELETE FROM agent_memories WHERE org_id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }

    #[tokio::test]
    async fn pg17_upsert_memory_rolls_back_atomically_with_caller_tx()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        ensure_memory_schema(&db).await?;

        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let input = UpsertMemoryInput {
            org_id,
            space_id,
            conversation_id: None,
            memory_kind: "fact".to_string(),
            memory_key: "rollback_atomicity_test".to_string(),
            content: "This memory must disappear when the outer transaction rolls back."
                .to_string(),
        };

        let mut tx = db.pool().begin().await?;
        let inserted = upsert_memory_in_tx(&mut tx, &input).await?;
        let visible_in_tx =
            get_memory_in_tx(&mut tx, org_id, space_id, "fact", "rollback_atomicity_test").await?;
        assert_eq!(visible_in_tx.map(|r| r.id), Some(inserted.id));

        tx.rollback().await?;

        // Verify the rolled-back memory row does not exist in PostgreSQL 17.
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM agent_memories WHERE org_id = $1")
                .bind(org_id.as_uuid())
                .fetch_one(db.pool())
                .await?;
        assert_eq!(count, 0);

        let mut verify_tx = db.pool().begin().await?;
        let after_rollback = get_memory_in_tx(
            &mut verify_tx,
            org_id,
            space_id,
            "fact",
            "rollback_atomicity_test",
        )
        .await?;
        assert!(after_rollback.is_none());
        verify_tx.commit().await?;

        Ok(())
    }
}
