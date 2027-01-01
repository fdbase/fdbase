//! Version history, optimistic CAS updates, tombstones, frozen-opening rendering, and
//! warm-patch delta helpers for [`MemoryHub`] (ADR-0006 P1 Wave 2).

use chrono::{DateTime, Utc};
use fdbase_platform::memory::policy::MemoryPolicy;
use fdbase_platform::memory::{
    FrozenOpening, OpeningColdEntry, OpeningHotEntry, WarmPatchItem, added_secrets,
    compute_memory_fingerprint, render_frozen_opening,
};
use fdbase_proto::dto::memory::{
    DEFAULT_HOT_TOKEN_CAP, DEFAULT_INDEX_TOKEN_CAP, MemoryAuthorKind, MemoryConflictBody,
    MemoryEntryView, MemoryKind, MemoryTier, MemoryUpdateRequest, MemoryVersionView,
};
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::memory::{MAX_MEMORY_LIST_LIMIT, MemoryHub, MemoryOpeningOutcome};
use crate::memory_helpers::{
    enforce_policy_kind_allowed, evaluate_hot_tier_soft_warning, merge_memory_metadata,
    normalize_memory_tags, normalize_summary_line, normalize_summary_line_with_mode,
    normalize_topic_path, prepare_redacted_memory_content,
    prepare_redacted_memory_content_with_mode, validate_memory_fields,
};

const MAX_OPENING_SCAN_LIMIT: i64 = 500;
const MAX_WARM_PATCH_LIMIT: i64 = 50;

pub(crate) const MEMORY_ENTRY_SELECT_COLS: &str = r#"
    id, org_id, space_id, provider_id, strategy_skill_slug, kind,
    tier, topic_path, summary_line, content_fingerprint, author_kind,
    token_estimate, redaction_count, version_rev,
    content, source_uri, source_label, tags_json, created_by,
    created_at, updated_at
"#;

pub(crate) fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading memory column '{col}': {err}"))
}

pub(crate) fn row_to_memory_entry(row: PgRow) -> Result<MemoryEntryView, AppError> {
    let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_col_err("org_id"))?,
    );
    let space_id = SpaceId::from_uuid(
        row.try_get::<Uuid, _>("space_id")
            .map_err(map_col_err("space_id"))?,
    );
    let provider_id: String = row
        .try_get("provider_id")
        .map_err(map_col_err("provider_id"))?;
    let strategy_skill_slug: String = row
        .try_get("strategy_skill_slug")
        .map_err(map_col_err("strategy_skill_slug"))?;
    let kind_raw: String = row.try_get("kind").map_err(map_col_err("kind"))?;
    let kind = MemoryKind::parse(&kind_raw)?;
    let tier_raw: String = row.try_get("tier").map_err(map_col_err("tier"))?;
    let tier = MemoryTier::parse(&tier_raw)?;
    let topic_path: String = row
        .try_get("topic_path")
        .map_err(map_col_err("topic_path"))?;
    let summary_line: String = row
        .try_get("summary_line")
        .map_err(map_col_err("summary_line"))?;
    let content_fingerprint: String = row
        .try_get("content_fingerprint")
        .map_err(map_col_err("content_fingerprint"))?;
    let author_kind_raw: String = row
        .try_get("author_kind")
        .map_err(map_col_err("author_kind"))?;
    let author_kind = MemoryAuthorKind::parse(&author_kind_raw)?;
    let token_estimate: i32 = row
        .try_get("token_estimate")
        .map_err(map_col_err("token_estimate"))?;
    let redaction_count: i32 = row
        .try_get("redaction_count")
        .map_err(map_col_err("redaction_count"))?;
    let version_rev: i64 = row
        .try_get("version_rev")
        .map_err(map_col_err("version_rev"))?;
    let content: String = row.try_get("content").map_err(map_col_err("content"))?;
    let source_uri: String = row
        .try_get("source_uri")
        .map_err(map_col_err("source_uri"))?;
    let source_label: String = row
        .try_get("source_label")
        .map_err(map_col_err("source_label"))?;
    let tags_val: Value = row.try_get("tags_json").map_err(map_col_err("tags_json"))?;
    let tags: Vec<String> = serde_json::from_value(tags_val).unwrap_or_default();
    let created_by: Option<UserId> = row
        .try_get::<Option<Uuid>, _>("created_by")
        .map_err(map_col_err("created_by"))?
        .map(UserId::from_uuid);
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(map_col_err("updated_at"))?;

    Ok(MemoryEntryView {
        id,
        org_id,
        space_id,
        provider_id,
        strategy_skill_slug,
        kind,
        tier,
        topic_path,
        summary_line,
        content_fingerprint,
        author_kind,
        token_estimate,
        redaction_count,
        version_rev,
        content,
        source_uri,
        source_label,
        tags,
        created_by,
        created_at,
        updated_at,
    })
}

pub(crate) fn row_to_memory_version(row: PgRow) -> Result<MemoryVersionView, AppError> {
    let id: Uuid = row.try_get("id").map_err(map_col_err("versions.id"))?;
    let entry_id: Uuid = row
        .try_get("entry_id")
        .map_err(map_col_err("versions.entry_id"))?;
    let version_rev: i64 = row
        .try_get("version_rev")
        .map_err(map_col_err("versions.version_rev"))?;
    let content: String = row
        .try_get("content")
        .map_err(map_col_err("versions.content"))?;
    let summary_line: String = row
        .try_get("summary_line")
        .map_err(map_col_err("versions.summary_line"))?;
    let tier_raw: String = row.try_get("tier").map_err(map_col_err("versions.tier"))?;
    let tier = MemoryTier::parse(&tier_raw)?;
    let topic_path: String = row
        .try_get("topic_path")
        .map_err(map_col_err("versions.topic_path"))?;
    let author_kind_raw: String = row
        .try_get("author_kind")
        .map_err(map_col_err("versions.author_kind"))?;
    let author_kind = MemoryAuthorKind::parse(&author_kind_raw)?;
    let actor_user_id: Option<UserId> = row
        .try_get::<Option<Uuid>, _>("actor_user_id")
        .map_err(map_col_err("versions.actor_user_id"))?
        .map(UserId::from_uuid);
    let change_reason: String = row
        .try_get("change_reason")
        .map_err(map_col_err("versions.change_reason"))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("versions.created_at"))?;

    Ok(MemoryVersionView {
        id,
        entry_id,
        version_rev,
        content,
        summary_line,
        tier,
        topic_path,
        author_kind,
        actor_user_id,
        change_reason,
        created_at,
    })
}

/// Atomically increments (or initializes to 1) `memory_provider_bindings.memory_rev`.
pub(crate) async fn bump_space_memory_rev(
    pool: &PgPool,
    org_id: OrgId,
    space_id: SpaceId,
) -> Result<i64, AppError> {
    sqlx::query_scalar(
        r#"
        INSERT INTO memory_provider_bindings (space_id, org_id, memory_rev, updated_at)
        VALUES ($1, $2, 1, now())
        ON CONFLICT (space_id) DO UPDATE SET
            memory_rev = memory_provider_bindings.memory_rev + 1,
            updated_at = now()
        RETURNING memory_rev
        "#,
    )
    .bind(space_id.as_uuid())
    .bind(org_id.as_uuid())
    .fetch_one(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed bumping space memory_rev: {err}")))
}

/// Persists an immutable version snapshot into `memory_entry_versions`.
pub(crate) async fn insert_version_snapshot(
    pool: &PgPool,
    entry: &MemoryEntryView,
    actor_user_id: Option<UserId>,
    change_reason: &str,
) -> Result<(), AppError> {
    sqlx::query(
        r#"
        INSERT INTO memory_entry_versions (
            entry_id, org_id, space_id, version_rev, content, summary_line,
            tier, topic_path, author_kind, actor_user_id, change_reason
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        "#,
    )
    .bind(entry.id)
    .bind(entry.org_id.as_uuid())
    .bind(entry.space_id.as_uuid())
    .bind(entry.version_rev)
    .bind(&entry.content)
    .bind(&entry.summary_line)
    .bind(entry.tier.as_str())
    .bind(&entry.topic_path)
    .bind(entry.author_kind.as_str())
    .bind(actor_user_id.map(|u| u.as_uuid()))
    .bind(change_reason)
    .execute(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed inserting memory_entry_versions: {err}")))?;
    Ok(())
}

/// Returns `true` when either `fingerprint` or `source_uri` is tombstoned in `(org_id, space_id)`.
pub(crate) async fn is_tombstoned(
    pool: &PgPool,
    org_id: OrgId,
    space_id: SpaceId,
    fingerprint: &str,
    source_uri: &str,
) -> Result<bool, AppError> {
    sqlx::query_scalar(
        r#"
        SELECT EXISTS (
            SELECT 1
            FROM memory_tombstones
            WHERE org_id = $1
              AND space_id = $2
              AND (
                  ($3 <> '' AND fingerprint = $3)
                  OR ($4 <> '' AND source_uri = $4)
              )
        )
        "#,
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(fingerprint)
    .bind(source_uri)
    .fetch_one(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed checking memory_tombstones: {err}")))
}

/// Records or refreshes a tombstone for a forgotten memory entry.
pub(crate) async fn upsert_tombstone(
    pool: &PgPool,
    org_id: OrgId,
    space_id: SpaceId,
    fingerprint: &str,
    source_uri: &str,
    forgotten_by: Option<UserId>,
) -> Result<(), AppError> {
    if fingerprint.is_empty() {
        return Ok(());
    }
    sqlx::query(
        r#"
        INSERT INTO memory_tombstones (org_id, space_id, fingerprint, source_uri, forgotten_by)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (org_id, space_id, fingerprint) DO UPDATE SET
            source_uri = EXCLUDED.source_uri,
            forgotten_by = EXCLUDED.forgotten_by,
            created_at = now()
        "#,
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(fingerprint)
    .bind(source_uri)
    .bind(forgotten_by.map(|u| u.as_uuid()))
    .execute(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed upserting memory_tombstones: {err}")))?;
    Ok(())
}

/// Removes a matching fingerprint tombstone when a human or HITL-approved agent explicitly re-ingests.
pub(crate) async fn unbury_tombstone(
    pool: &PgPool,
    org_id: OrgId,
    space_id: SpaceId,
    fingerprint: &str,
) -> Result<(), AppError> {
    if fingerprint.is_empty() {
        return Ok(());
    }
    sqlx::query(
        r#"
        DELETE FROM memory_tombstones
        WHERE org_id = $1 AND space_id = $2 AND fingerprint = $3
        "#,
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(fingerprint)
    .execute(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed removing memory_tombstone: {err}")))?;
    Ok(())
}

impl MemoryHub {
    /// Updates an active memory entry with optional optimistic CAS (`expected_rev`), M1
    /// `SKILL.md` policy enforcement (kind allow-list + redact mode + hot-tier soft warning),
    /// split-edit secret detection (`added_secrets`), version snapshot persistence, and Space
    /// `memory_rev` increment.
    ///
    /// Returns `Ok((Err(MemoryConflictBody), None))` when `expected_rev` mismatches the persisted
    /// row's `version_rev` (including on concurrent write races), or `Ok((Ok(updated), warning))`
    /// where `warning` is an optional non-blocking `X-FDBase-Memory-Warning` value.
    pub async fn update_entry_cas_with_warning(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
        actor_user_id: Option<UserId>,
        req: MemoryUpdateRequest,
    ) -> Result<(Result<MemoryEntryView, MemoryConflictBody>, Option<String>), AppError> {
        let select_sql = format!(
            "SELECT {MEMORY_ENTRY_SELECT_COLS}, metadata_json \
             FROM memory_entries \
             WHERE id = $1 AND org_id = $2 AND space_id = $3 AND forgotten_at IS NULL"
        );
        let existing_row = sqlx::query(&select_sql)
            .bind(entry_id)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_optional(self.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed loading memory_entry: {err}")))?
            .ok_or_else(|| AppError::NotFound(format!("memory entry '{entry_id}' not found")))?;

        let existing_metadata: Value = existing_row
            .try_get("metadata_json")
            .map_err(map_col_err("metadata_json"))?;
        let existing = row_to_memory_entry(existing_row)?;

        if let Some(expected_rev) = req.expected_rev
            && expected_rev != existing.version_rev
        {
            return Ok((
                Err(MemoryConflictBody {
                    error: format!(
                        "memory entry version conflict: expected rev {expected_rev}, current rev {}",
                        existing.version_rev
                    ),
                    expected_rev,
                    current_rev: existing.version_rev,
                    latest: existing,
                }),
                None,
            ));
        }

        let policy: MemoryPolicy = self
            .resolve_space_policy(org_id, space_id, None)
            .await?
            .policy;
        let new_kind = req.kind.unwrap_or(existing.kind);
        enforce_policy_kind_allowed(&policy, new_kind).map_err(|v| v.to_app_error())?;

        let (content_updated, raw_content) = match req.content {
            Some(raw) => (true, raw),
            None => (false, existing.content.clone()),
        };

        if content_updated {
            let newly_added = added_secrets(&existing.content, &raw_content);
            if !newly_added.is_empty() {
                let added_rules: Vec<&'static str> = newly_added.iter().map(|m| m.rule).collect();
                tracing::info!(
                    %org_id,
                    %space_id,
                    %entry_id,
                    added_secret_count = newly_added.len(),
                    rules = ?added_rules,
                    "detected newly added secrets on memory update; redacting before persistence"
                );
            }
        }

        let prepared = prepare_redacted_memory_content_with_mode(&raw_content, policy.redact_mode)?;
        if prepared.redaction_count > 0 {
            tracing::info!(
                %org_id,
                %space_id,
                %entry_id,
                redaction_count = prepared.redaction_count,
                rules = ?prepared.redacted_rules,
                "redacted secrets before updating memory entry"
            );
        }

        let new_tier = req.tier.unwrap_or(existing.tier);
        let new_topic_path = match req.topic_path {
            Some(raw) => normalize_topic_path(Some(&raw)),
            None => existing.topic_path.clone(),
        };
        let new_summary_line = match req.summary_line {
            Some(raw) => {
                normalize_summary_line_with_mode(Some(&raw), &prepared.content, policy.redact_mode)
            }
            None if content_updated && existing.summary_line.is_empty() => {
                normalize_summary_line_with_mode(None, &prepared.content, policy.redact_mode)
            }
            None => existing.summary_line.clone(),
        };

        validate_memory_fields(&prepared.content, &new_summary_line, new_tier)?;

        let effective_redaction_count = if content_updated || prepared.redaction_count > 0 {
            prepared.redaction_count
        } else {
            usize::try_from(existing.redaction_count.max(0)).unwrap_or(0)
        };
        let metadata_json = merge_memory_metadata(
            Some(existing_metadata),
            prepared.token_estimate,
            effective_redaction_count,
        );
        let new_fingerprint = compute_memory_fingerprint(&prepared.content);
        let new_tags = match req.tags {
            Some(list) => normalize_memory_tags(list),
            None => existing.tags.clone(),
        };
        let tags_json = serde_json::to_value(&new_tags)
            .map_err(|err| AppError::Internal(format!("failed serializing memory tags: {err}")))?;
        let new_source_label = req
            .source_label
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|| existing.source_label.clone());
        let token_estimate_i32 = i32::try_from(prepared.token_estimate).unwrap_or(i32::MAX);
        let redaction_count_i32 = i32::try_from(effective_redaction_count).unwrap_or(i32::MAX);
        let next_rev = existing.version_rev.saturating_add(1);

        let update_sql = format!(
            "UPDATE memory_entries \
             SET content = $1, kind = $2, tags_json = $3, source_label = $4, \
                 metadata_json = $5, tier = $6, topic_path = $7, summary_line = $8, \
                 content_fingerprint = $9, token_estimate = $10, redaction_count = $11, \
                 version_rev = $12, updated_at = now() \
             WHERE id = $13 AND org_id = $14 AND space_id = $15 \
               AND forgotten_at IS NULL AND version_rev = $16 \
             RETURNING {MEMORY_ENTRY_SELECT_COLS}"
        );
        let updated_opt = sqlx::query(&update_sql)
            .bind(&prepared.content)
            .bind(new_kind.as_str())
            .bind(tags_json)
            .bind(&new_source_label)
            .bind(metadata_json)
            .bind(new_tier.as_str())
            .bind(&new_topic_path)
            .bind(&new_summary_line)
            .bind(&new_fingerprint)
            .bind(token_estimate_i32)
            .bind(redaction_count_i32)
            .bind(next_rev)
            .bind(entry_id)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(existing.version_rev)
            .fetch_optional(self.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed updating memory_entry: {err}")))?;

        let Some(updated_row) = updated_opt else {
            let reload_sql = format!(
                "SELECT {MEMORY_ENTRY_SELECT_COLS} FROM memory_entries \
                 WHERE id = $1 AND org_id = $2 AND space_id = $3 AND forgotten_at IS NULL"
            );
            let latest_row = sqlx::query(&reload_sql)
                .bind(entry_id)
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .fetch_optional(self.pool())
                .await
                .map_err(|err| AppError::Internal(format!("failed reloading memory_entry: {err}")))?
                .ok_or_else(|| {
                    AppError::NotFound(format!("memory entry '{entry_id}' not found"))
                })?;
            let latest = row_to_memory_entry(latest_row)?;
            let expected_rev = req.expected_rev.unwrap_or(existing.version_rev);
            return Ok((
                Err(MemoryConflictBody {
                    error: format!(
                        "memory entry version conflict: expected rev {expected_rev}, current rev {}",
                        latest.version_rev
                    ),
                    expected_rev,
                    current_rev: latest.version_rev,
                    latest,
                }),
                None,
            ));
        };

        let updated = row_to_memory_entry(updated_row)?;
        insert_version_snapshot(self.pool(), &updated, actor_user_id, "edit").await?;
        let _ = bump_space_memory_rev(self.pool(), org_id, space_id).await?;

        let warning = if updated.tier == MemoryTier::HotIndex {
            let total_hot = self.sum_hot_tier_tokens(org_id, space_id).await?;
            evaluate_hot_tier_soft_warning(&policy, MemoryTier::HotIndex, total_hot)
        } else {
            None
        };
        Ok((Ok(updated), warning))
    }

    /// Updates an active memory entry with optional optimistic CAS (`expected_rev`).
    /// Callers that also want non-blocking `X-FDBase-Memory-Warning` metadata should call
    /// [`Self::update_entry_cas_with_warning`].
    pub async fn update_entry_cas(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
        actor_user_id: Option<UserId>,
        req: MemoryUpdateRequest,
    ) -> Result<Result<MemoryEntryView, MemoryConflictBody>, AppError> {
        let (outcome, _warning) = self
            .update_entry_cas_with_warning(org_id, space_id, entry_id, actor_user_id, req)
            .await?;
        Ok(outcome)
    }

    /// Lists historical version snapshots for a memory entry in `(org_id, space_id)`, newest first.
    pub async fn list_versions(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
        limit: i64,
    ) -> Result<Vec<MemoryVersionView>, AppError> {
        let exists: bool = sqlx::query_scalar(
            r#"
            SELECT EXISTS (
                SELECT 1 FROM memory_entries
                WHERE id = $1 AND org_id = $2 AND space_id = $3
            )
            "#,
        )
        .bind(entry_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_one(self.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed checking memory_entry: {err}")))?;

        if !exists {
            return Err(AppError::NotFound(format!(
                "memory entry '{entry_id}' not found"
            )));
        }

        let clamped = limit.clamp(1, MAX_MEMORY_LIST_LIMIT);
        let rows = sqlx::query(
            r#"
            SELECT id, entry_id, version_rev, content, summary_line, tier,
                   topic_path, author_kind, actor_user_id, change_reason, created_at
            FROM memory_entry_versions
            WHERE entry_id = $1 AND org_id = $2 AND space_id = $3
            ORDER BY version_rev DESC
            LIMIT $4
            "#,
        )
        .bind(entry_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(clamped)
        .fetch_all(self.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed listing memory_entry_versions: {err}"))
        })?;

        rows.into_iter().map(row_to_memory_version).collect()
    }

    /// Restores an active memory entry to a previously persisted `version_rev`, recording a new
    /// monotonic revision snapshot and bumping the Space's `memory_rev`.
    pub async fn restore_version(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
        version_rev: i64,
        actor_user_id: Option<UserId>,
    ) -> Result<MemoryEntryView, AppError> {
        let snapshot_row = sqlx::query(
            r#"
            SELECT id, entry_id, version_rev, content, summary_line, tier,
                   topic_path, author_kind, actor_user_id, change_reason, created_at
            FROM memory_entry_versions
            WHERE entry_id = $1 AND org_id = $2 AND space_id = $3 AND version_rev = $4
            ORDER BY created_at DESC
            LIMIT 1
            "#,
        )
        .bind(entry_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(version_rev)
        .fetch_optional(self.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading memory_entry_version: {err}")))?
        .ok_or_else(|| {
            AppError::NotFound(format!(
                "memory entry '{entry_id}' version {version_rev} not found"
            ))
        })?;
        let snapshot = row_to_memory_version(snapshot_row)?;

        let existing_row = sqlx::query(
            r#"
            SELECT version_rev, metadata_json
            FROM memory_entries
            WHERE id = $1 AND org_id = $2 AND space_id = $3 AND forgotten_at IS NULL
            "#,
        )
        .bind(entry_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(self.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading memory_entry: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("memory entry '{entry_id}' not found")))?;

        let current_rev: i64 = existing_row
            .try_get("version_rev")
            .map_err(map_col_err("version_rev"))?;
        let existing_metadata: Value = existing_row
            .try_get("metadata_json")
            .map_err(map_col_err("metadata_json"))?;

        let prepared = prepare_redacted_memory_content(&snapshot.content)?;
        let summary_line = normalize_summary_line(Some(&snapshot.summary_line), &prepared.content);
        validate_memory_fields(&prepared.content, &summary_line, snapshot.tier)?;

        let fingerprint = compute_memory_fingerprint(&prepared.content);
        let metadata_json = merge_memory_metadata(
            Some(existing_metadata),
            prepared.token_estimate,
            prepared.redaction_count,
        );
        let token_estimate_i32 = i32::try_from(prepared.token_estimate).unwrap_or(i32::MAX);
        let redaction_count_i32 = i32::try_from(prepared.redaction_count).unwrap_or(i32::MAX);
        let next_rev = current_rev.saturating_add(1);

        let update_sql = format!(
            "UPDATE memory_entries \
             SET content = $1, summary_line = $2, tier = $3, topic_path = $4, \
                 content_fingerprint = $5, token_estimate = $6, redaction_count = $7, \
                 metadata_json = $8, version_rev = $9, updated_at = now() \
             WHERE id = $10 AND org_id = $11 AND space_id = $12 AND forgotten_at IS NULL \
             RETURNING {MEMORY_ENTRY_SELECT_COLS}"
        );
        let updated_row = sqlx::query(&update_sql)
            .bind(&prepared.content)
            .bind(&summary_line)
            .bind(snapshot.tier.as_str())
            .bind(&snapshot.topic_path)
            .bind(&fingerprint)
            .bind(token_estimate_i32)
            .bind(redaction_count_i32)
            .bind(metadata_json)
            .bind(next_rev)
            .bind(entry_id)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_one(self.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed restoring memory_entry: {err}")))?;

        let restored = row_to_memory_entry(updated_row)?;
        let reason = format!("restore:{version_rev}");
        insert_version_snapshot(self.pool(), &restored, actor_user_id, &reason).await?;
        let _ = bump_space_memory_rev(self.pool(), org_id, space_id).await?;
        Ok(restored)
    }

    /// Loads active hot + cold entries, resolves the Space's M1 `SKILL.md` [`MemoryPolicy`],
    /// renders a deterministic [`FrozenOpening`], and evaluates non-blocking `hot_token_cap`
    /// soft-warning metadata for `X-FDBase-Memory-Warning`.
    pub async fn build_opening(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        focus_topic: Option<&str>,
    ) -> Result<MemoryOpeningOutcome, AppError> {
        let cfg = self.get_provider_config(org_id, space_id).await?;
        let policy = self
            .resolve_space_policy(org_id, space_id, None)
            .await?
            .policy;
        let sql = format!(
            "SELECT {MEMORY_ENTRY_SELECT_COLS} \
             FROM memory_entries \
             WHERE org_id = $1 AND space_id = $2 AND forgotten_at IS NULL \
             ORDER BY updated_at DESC \
             LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(MAX_OPENING_SCAN_LIMIT)
            .fetch_all(self.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed loading opening memories: {err}")))?;

        let mut hot_entries = Vec::new();
        let mut cold_entries = Vec::new();
        let mut total_hot_tokens: usize = 0;

        for row in rows {
            let entry = row_to_memory_entry(row)?;
            match entry.tier {
                MemoryTier::HotIndex => {
                    total_hot_tokens = total_hot_tokens
                        .saturating_add(usize::try_from(entry.token_estimate.max(0)).unwrap_or(0));
                    let title = if !entry.summary_line.trim().is_empty() {
                        entry.summary_line.clone()
                    } else {
                        entry.source_label.clone()
                    };
                    let topic_path =
                        (!entry.topic_path.trim().is_empty()).then_some(entry.topic_path.clone());
                    hot_entries.push(OpeningHotEntry {
                        id: entry.id.to_string(),
                        title,
                        topic_path,
                        content: entry.content,
                    });
                }
                MemoryTier::ColdNote => {
                    let topic_path = if entry.topic_path.trim().is_empty() {
                        "general".to_string()
                    } else {
                        entry.topic_path
                    };
                    let summary_line = if entry.summary_line.trim().is_empty() {
                        entry.content
                    } else {
                        entry.summary_line
                    };
                    cold_entries.push(OpeningColdEntry {
                        id: entry.id.to_string(),
                        topic_path,
                        summary_line,
                        updated_at: entry.updated_at,
                    });
                }
            }
        }

        let cfg_hot_cap =
            usize::try_from(cfg.hot_token_cap.max(0)).unwrap_or(DEFAULT_HOT_TOKEN_CAP as usize);
        let effective_hot_cap = if cfg.strategy_skill_slug.trim().is_empty() {
            cfg_hot_cap
        } else {
            policy.hot_token_cap
        };
        let index_cap =
            usize::try_from(cfg.index_token_cap.max(0)).unwrap_or(DEFAULT_INDEX_TOKEN_CAP as usize);
        let opening = render_frozen_opening(
            &hot_entries,
            &cold_entries,
            focus_topic,
            effective_hot_cap,
            index_cap,
        );
        let mut effective_policy = policy.clone();
        effective_policy.hot_token_cap = effective_hot_cap;
        let warning = evaluate_hot_tier_soft_warning(
            &effective_policy,
            MemoryTier::HotIndex,
            total_hot_tokens,
        );
        Ok(MemoryOpeningOutcome {
            opening,
            memory_rev: cfg.memory_rev,
            warning,
            policy,
        })
    }

    /// Loads active hot + cold entries and token caps for `(org_id, space_id)` and renders a
    /// deterministic [`FrozenOpening`] along with the Space's current `memory_rev`.
    pub async fn render_space_opening(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        focus_topic: Option<&str>,
    ) -> Result<(FrozenOpening, i64), AppError> {
        let outcome = self.build_opening(org_id, space_id, focus_topic).await?;
        Ok((outcome.opening, outcome.memory_rev))
    }

    /// Returns compact [`WarmPatchItem`] pointers for recently changed active memories when the
    /// Space's `memory_rev` has advanced past `since_rev`, together with the latest `memory_rev`.
    pub async fn list_warm_patch_items(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        since_rev: i64,
        limit: i64,
    ) -> Result<(Vec<WarmPatchItem>, i64), AppError> {
        let cfg = self.get_provider_config(org_id, space_id).await?;
        if cfg.memory_rev <= since_rev {
            return Ok((Vec::new(), cfg.memory_rev));
        }

        let clamped = limit.clamp(1, MAX_WARM_PATCH_LIMIT);
        let rows = sqlx::query(
            r#"
            SELECT id, topic_path, summary_line, content
            FROM memory_entries
            WHERE org_id = $1 AND space_id = $2 AND forgotten_at IS NULL
            ORDER BY updated_at DESC
            LIMIT $3
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(clamped)
        .fetch_all(self.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading warm patch items: {err}")))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
            let topic_raw: String = row
                .try_get("topic_path")
                .map_err(map_col_err("topic_path"))?;
            let summary_raw: String = row
                .try_get("summary_line")
                .map_err(map_col_err("summary_line"))?;
            let content: String = row.try_get("content").map_err(map_col_err("content"))?;

            let summary = if summary_raw.trim().is_empty() {
                normalize_summary_line(None, &content)
            } else {
                summary_raw
            };
            items.push(WarmPatchItem {
                id: id.to_string(),
                topic_path: (!topic_raw.trim().is_empty()).then_some(topic_raw),
                summary,
            });
        }

        Ok((items, cfg.memory_rev))
    }
}
