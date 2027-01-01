//! KB page version history snapshots (W18): automatic deduplicated snapshotting on meaningful
//! edits, newest-first listing, full snapshot retrieval, and reversible restore.
//!
//! Backed by PostgreSQL 17 `kb_page_versions` (created by migration `0044_kb_page_versions.sql`,
//! with an idempotent `CREATE TABLE IF NOT EXISTS` safety guard for isolated unit harnesses).

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::kb::DocumentDetail;
use fdbase_proto::{AppError, DocumentId, DocumentKind, OrgId, SpaceId, UserId};
use serde::{Deserialize, Serialize};
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Transaction, Type};
use utoipa::ToSchema;
use uuid::Uuid;

/// Default maximum number of version snapshots returned by `list_page_versions`.
pub const DEFAULT_VERSION_LIST_LIMIT: i64 = 50;
/// Hard upper bound for `list_page_versions` query limit.
pub const MAX_VERSION_LIST_LIMIT: i64 = 200;

const CREATE_VERSIONS_TABLE_SQL: &str = r"
CREATE TABLE IF NOT EXISTS kb_page_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    page_id UUID NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
    version_num INT NOT NULL,
    title TEXT NOT NULL,
    content_md TEXT NOT NULL DEFAULT '',
    char_count INT NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (page_id, version_num)
);
";

const CREATE_VERSIONS_INDEX_SQL: &str = r"
CREATE INDEX IF NOT EXISTS idx_kb_page_versions_org_space_page_ver
    ON kb_page_versions (org_id, space_id, page_id, version_num DESC, created_at DESC);
";

/// Lightweight metadata view of a single KB page snapshot (omits full `content_md`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PageVersionSummary {
    pub id: Uuid,
    pub page_id: DocumentId,
    pub space_id: SpaceId,
    pub version_num: i32,
    pub title: String,
    pub char_count: i32,
    pub created_at: DateTime<Utc>,
    pub created_by: Option<UserId>,
}

/// Full snapshot payload for a KB page version, including markdown body for diff/preview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PageVersionDetail {
    pub id: Uuid,
    pub page_id: DocumentId,
    pub space_id: SpaceId,
    pub version_num: i32,
    pub title: String,
    pub content_md: String,
    pub char_count: i32,
    pub created_at: DateTime<Utc>,
    pub created_by: Option<UserId>,
}

/// Response envelope returning page version snapshots ordered newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PageVersionListResponse {
    pub versions: Vec<PageVersionSummary>,
}

/// Clamps a requested version list limit into `[1, MAX_VERSION_LIST_LIMIT]`.
#[must_use]
pub fn normalize_version_limit(limit: i64) -> i64 {
    if limit <= 0 {
        DEFAULT_VERSION_LIST_LIMIT
    } else {
        limit.min(MAX_VERSION_LIST_LIMIT)
    }
}

/// Computes the Unicode character count of a markdown body, saturating safely at `i32::MAX`.
#[must_use]
pub fn compute_char_count(content_md: &str) -> i32 {
    i32::try_from(content_md.chars().count()).unwrap_or(i32::MAX)
}

/// Computes a deterministic 128-bit hex fingerprint over `(title, content_md)` using dual
/// 64-bit FNV-1a accumulators (zero external dependencies) for consecutive snapshot deduplication.
#[must_use]
pub fn compute_content_fingerprint(title: &str, content_md: &str) -> String {
    const FNV_OFFSET_A: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME_A: u64 = 0x0000_0100_0000_01b3;
    const FNV_OFFSET_B: u64 = 0x8422_2325_cbf2_9ce4;
    const FNV_PRIME_B: u64 = 0x0000_0100_0000_01e1;

    let mut h1 = FNV_OFFSET_A;
    let mut h2 = FNV_OFFSET_B;

    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            h1 ^= u64::from(b);
            h1 = h1.wrapping_mul(FNV_PRIME_A);
            h2 = h2.wrapping_mul(FNV_PRIME_B);
            h2 ^= u64::from(b);
        }
    };

    feed(title.trim().as_bytes());
    feed(&[0u8]);
    feed(content_md.as_bytes());
    feed(&(content_md.len() as u64).to_le_bytes());

    format!("{h1:016x}{h2:016x}")
}

/// Returns `true` when a page body contains meaningful (non-whitespace) content.
#[must_use]
pub fn has_meaningful_content(content_md: &str) -> bool {
    !content_md.trim().is_empty()
}

/// Decides whether a newly created markdown page should immediately capture an initial snapshot.
#[must_use]
pub fn should_snapshot_initial_page(content_md: &str) -> bool {
    has_meaningful_content(content_md)
}

/// Decides whether an update represents a meaningful content/title change that is NOT a duplicate
/// of the latest persisted snapshot.
#[must_use]
pub fn should_snapshot_update(
    prev_title: &str,
    prev_content_md: &str,
    next_title: &str,
    next_content_md: &str,
    latest_snapshot_hash: Option<&str>,
) -> bool {
    let title_changed = prev_title.trim() != next_title.trim();
    let content_changed = prev_content_md != next_content_md;
    if !title_changed && !content_changed {
        return false;
    }

    // Avoid creating noise snapshots when toggling only whitespace on an otherwise empty page
    // whose title did not change.
    if !title_changed
        && !has_meaningful_content(prev_content_md)
        && !has_meaningful_content(next_content_md)
    {
        return false;
    }

    let next_hash = compute_content_fingerprint(next_title, next_content_md);
    latest_snapshot_hash != Some(next_hash.as_str())
}

/// Ensures the `kb_page_versions` table and lookup index exist in PostgreSQL 17.
pub(crate) async fn ensure_versions_schema(db: &DbPool) -> Result<(), AppError> {
    sqlx::query(CREATE_VERSIONS_TABLE_SQL)
        .execute(db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed ensuring kb_page_versions table: {err}"))
        })?;

    sqlx::query(CREATE_VERSIONS_INDEX_SQL)
        .execute(db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed ensuring kb_page_versions index: {err}"))
        })?;

    Ok(())
}

/// Records an initial version snapshot for a newly created markdown page when its body is
/// meaningful (non-whitespace).
pub(crate) async fn record_initial_snapshot(
    db: &DbPool,
    doc: &DocumentDetail,
    actor: UserId,
) -> Result<Option<PageVersionSummary>, AppError> {
    if doc.kind != DocumentKind::Markdown || !should_snapshot_initial_page(&doc.content_md) {
        return Ok(None);
    }

    let mut tx = db.pool().begin().await.map_err(|err| {
        AppError::Internal(format!("failed starting initial page snapshot tx: {err}"))
    })?;

    let snapshot = insert_snapshot_if_distinct_in_tx(
        &mut tx,
        doc.org_id,
        doc.space_id,
        doc.id,
        &doc.title,
        &doc.content_md,
        Some(actor),
    )
    .await?;

    tx.commit().await.map_err(|err| {
        AppError::Internal(format!("failed committing initial page snapshot: {err}"))
    })?;

    Ok(snapshot)
}

/// Records automatic deduplicated snapshot(s) after a markdown document update.
///
/// If the page predates version history (zero existing snapshots) and its previous body had
/// meaningful content that differs from the updated state, the previous state is captured first
/// so users can always roll back to the pre-edit baseline.
pub(crate) async fn record_update_snapshot(
    db: &DbPool,
    previous: &DocumentDetail,
    updated: &DocumentDetail,
    actor: UserId,
) -> Result<Option<PageVersionSummary>, AppError> {
    if updated.kind != DocumentKind::Markdown {
        return Ok(None);
    }

    let mut tx = db.pool().begin().await.map_err(|err| {
        AppError::Internal(format!("failed starting update page snapshot tx: {err}"))
    })?;

    // Lock the parent document row to serialize version_num increments cleanly.
    lock_page_row_in_tx(&mut tx, updated.org_id, updated.space_id, updated.id).await?;

    let latest_hash = fetch_latest_snapshot_hash_in_tx(&mut tx, updated.org_id, updated.id).await?;

    if !should_snapshot_update(
        &previous.title,
        &previous.content_md,
        &updated.title,
        &updated.content_md,
        latest_hash.as_deref(),
    ) {
        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed closing deduplicated snapshot tx: {err}"))
        })?;
        return Ok(None);
    }

    // Backfill baseline snapshot for pages that existed before versioning was enabled.
    if latest_hash.is_none() && has_meaningful_content(&previous.content_md) {
        let _ = insert_snapshot_if_distinct_in_tx(
            &mut tx,
            previous.org_id,
            previous.space_id,
            previous.id,
            &previous.title,
            &previous.content_md,
            previous.updated_by.or(previous.created_by),
        )
        .await?;
    }

    let created = insert_snapshot_if_distinct_in_tx(
        &mut tx,
        updated.org_id,
        updated.space_id,
        updated.id,
        &updated.title,
        &updated.content_md,
        Some(actor),
    )
    .await?;

    tx.commit().await.map_err(|err| {
        AppError::Internal(format!("failed committing update page snapshot: {err}"))
    })?;

    Ok(created)
}

/// Lists snapshots for `(org_id, space_id, page_id)` ordered newest first (`version_num DESC`).
pub(crate) async fn list_page_versions(
    db: &DbPool,
    org_id: OrgId,
    space_id: SpaceId,
    page_id: DocumentId,
    limit: i64,
) -> Result<Vec<PageVersionSummary>, AppError> {
    ensure_page_in_space(db, org_id, space_id, page_id).await?;
    let effective_limit = normalize_version_limit(limit);

    let rows = sqlx::query(
        "SELECT id, page_id, space_id, version_num, title, char_count, created_at, created_by
         FROM kb_page_versions
         WHERE org_id = $1 AND space_id = $2 AND page_id = $3
         ORDER BY version_num DESC, created_at DESC
         LIMIT $4",
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(page_id.as_uuid())
    .bind(effective_limit)
    .fetch_all(db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed listing kb page versions: {err}")))?;

    rows.iter().map(row_to_version_summary).collect()
}

/// Fetches a full snapshot (including `content_md`) for `(org_id, space_id, page_id, version_id)`.
pub(crate) async fn get_page_version(
    db: &DbPool,
    org_id: OrgId,
    space_id: SpaceId,
    page_id: DocumentId,
    version_id: Uuid,
) -> Result<PageVersionDetail, AppError> {
    ensure_page_in_space(db, org_id, space_id, page_id).await?;

    let row = sqlx::query(
        "SELECT id, page_id, space_id, version_num, title, content_md, char_count,
                created_at, created_by
         FROM kb_page_versions
         WHERE id = $1 AND org_id = $2 AND space_id = $3 AND page_id = $4",
    )
    .bind(version_id)
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(page_id.as_uuid())
    .fetch_optional(db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed fetching kb page version: {err}")))?;

    match row {
        Some(r) => row_to_version_detail(&r),
        None => Err(AppError::NotFound(format!(
            "page version '{version_id}' not found for page '{page_id}'"
        ))),
    }
}

/// Restores a markdown page to a historical snapshot inside a single transaction:
/// 1. Locks the current `kb_documents` row and validates it is a markdown page in `space_id`.
/// 2. Saves the current state as a snapshot (if not already identical to the latest snapshot)
///    so restoring is always 100% reversible.
/// 3. Overwrites `kb_documents.{title, content_md, size_bytes, version, updated_by, updated_at}`.
/// 4. Records a new snapshot of the restored content (if distinct from latest) so the timeline
///    reflects the restore action cleanly.
pub(crate) async fn restore_page_version(
    db: &DbPool,
    org_id: OrgId,
    space_id: SpaceId,
    page_id: DocumentId,
    version_id: Uuid,
    actor: UserId,
) -> Result<DocumentDetail, AppError> {
    let mut tx = db.pool().begin().await.map_err(|err| {
        AppError::Internal(format!("failed starting page version restore tx: {err}"))
    })?;

    let current_row = sqlx::query(
        "SELECT id, org_id, space_id, folder_id, title, kind, mime_type, size_bytes,
                blob_key, content_md, version, created_by, updated_by, created_at, updated_at
         FROM kb_documents
         WHERE id = $1 AND org_id = $2 AND space_id = $3
         FOR UPDATE",
    )
    .bind(page_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_optional(&mut *tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed loading kb page for restore: {err}")))?
    .ok_or_else(|| {
        AppError::NotFound(format!("page '{page_id}' not found in space '{space_id}'"))
    })?;

    let current_kind: String = col(&current_row, "kb_documents", "kind")?;
    if current_kind.parse::<DocumentKind>()? != DocumentKind::Markdown {
        return Err(AppError::BadRequest(
            "version restore is only supported for markdown pages".into(),
        ));
    }
    let current_title: String = col(&current_row, "kb_documents", "title")?;
    let current_content_md: String = col(&current_row, "kb_documents", "content_md")?;

    let target_row = sqlx::query(
        "SELECT id, page_id, space_id, version_num, title, content_md, char_count,
                created_at, created_by
         FROM kb_page_versions
         WHERE id = $1 AND org_id = $2 AND space_id = $3 AND page_id = $4",
    )
    .bind(version_id)
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(page_id.as_uuid())
    .fetch_optional(&mut *tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed loading target kb page version: {err}")))?
    .ok_or_else(|| {
        AppError::NotFound(format!(
            "page version '{version_id}' not found for page '{page_id}'"
        ))
    })?;
    let target = row_to_version_detail(&target_row)?;

    // Step 1: Preserve current page state as a safety snapshot before restoring (deduplicated
    // against the latest snapshot so we don't spam identical duplicates, yet guaranteed reversible).
    let _ = insert_snapshot_if_distinct_in_tx(
        &mut tx,
        org_id,
        space_id,
        page_id,
        &current_title,
        &current_content_md,
        Some(actor),
    )
    .await?;

    // Step 2: Apply the target snapshot onto `kb_documents`.
    let restored_size_bytes = target.content_md.len() as i64;
    let updated_row = sqlx::query(
        "UPDATE kb_documents
         SET title = $1, content_md = $2, size_bytes = $3,
             version = version + 1, updated_by = $4, updated_at = now()
         WHERE id = $5 AND org_id = $6 AND space_id = $7
         RETURNING id, org_id, space_id, folder_id, title, kind, mime_type, size_bytes,
                   blob_key, content_md, version, created_by, updated_by, created_at, updated_at",
    )
    .bind(&target.title)
    .bind(&target.content_md)
    .bind(restored_size_bytes)
    .bind(actor.as_uuid())
    .bind(page_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_one(&mut *tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed restoring kb page content: {err}")))?;

    // Step 3: Record the restored state as the newest snapshot if distinct from the safety
    // snapshot (i.e. restoring an older version).
    let _ = insert_snapshot_if_distinct_in_tx(
        &mut tx,
        org_id,
        space_id,
        page_id,
        &target.title,
        &target.content_md,
        Some(actor),
    )
    .await?;

    tx.commit().await.map_err(|err| {
        AppError::Internal(format!("failed committing kb page version restore: {err}"))
    })?;

    row_to_document_detail(&updated_row)
}

async fn ensure_page_in_space(
    db: &DbPool,
    org_id: OrgId,
    space_id: SpaceId,
    page_id: DocumentId,
) -> Result<(), AppError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(
             SELECT 1 FROM kb_documents
             WHERE id = $1 AND org_id = $2 AND space_id = $3
         )",
    )
    .bind(page_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_one(db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed checking kb page ownership: {err}")))?;

    if !exists {
        return Err(AppError::NotFound(format!(
            "page '{page_id}' not found in space '{space_id}'"
        )));
    }
    Ok(())
}

async fn lock_page_row_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    org_id: OrgId,
    space_id: SpaceId,
    page_id: DocumentId,
) -> Result<(), AppError> {
    let locked: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM kb_documents WHERE id = $1 AND org_id = $2 AND space_id = $3 FOR UPDATE",
    )
    .bind(page_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_optional(&mut **tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed locking kb page for snapshot: {err}")))?;

    if locked.is_none() {
        return Err(AppError::NotFound(format!(
            "page '{page_id}' not found in space '{space_id}'"
        )));
    }
    Ok(())
}

async fn fetch_latest_snapshot_hash_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    org_id: OrgId,
    page_id: DocumentId,
) -> Result<Option<String>, AppError> {
    sqlx::query_scalar(
        "SELECT content_hash
         FROM kb_page_versions
         WHERE org_id = $1 AND page_id = $2
         ORDER BY version_num DESC, created_at DESC
         LIMIT 1",
    )
    .bind(org_id.as_uuid())
    .bind(page_id.as_uuid())
    .fetch_optional(&mut **tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed reading latest kb page snapshot: {err}")))
}

async fn insert_snapshot_if_distinct_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    org_id: OrgId,
    space_id: SpaceId,
    page_id: DocumentId,
    title: &str,
    content_md: &str,
    created_by: Option<UserId>,
) -> Result<Option<PageVersionSummary>, AppError> {
    let fingerprint = compute_content_fingerprint(title, content_md);
    let latest_hash = fetch_latest_snapshot_hash_in_tx(tx, org_id, page_id).await?;
    if latest_hash.as_deref() == Some(fingerprint.as_str()) {
        return Ok(None);
    }

    let max_version: i32 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(version_num), 0)
         FROM kb_page_versions
         WHERE org_id = $1 AND page_id = $2",
    )
    .bind(org_id.as_uuid())
    .bind(page_id.as_uuid())
    .fetch_one(&mut **tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed computing next page version_num: {err}")))?;

    let next_version = max_version.saturating_add(1);
    let char_count = compute_char_count(content_md);

    let row = sqlx::query(
        "INSERT INTO kb_page_versions (
             org_id, space_id, page_id, version_num, title, content_md,
             char_count, content_hash, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, page_id, space_id, version_num, title, char_count, created_at, created_by",
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(page_id.as_uuid())
    .bind(next_version)
    .bind(title)
    .bind(content_md)
    .bind(char_count)
    .bind(&fingerprint)
    .bind(created_by.map(|id| id.as_uuid()))
    .fetch_one(&mut **tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed inserting kb page version: {err}")))?;

    Ok(Some(row_to_version_summary(&row)?))
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|err| AppError::Internal(format!("invalid {table}.{name}: {err}")))
}

fn row_to_version_summary(row: &PgRow) -> Result<PageVersionSummary, AppError> {
    Ok(PageVersionSummary {
        id: col(row, "kb_page_versions", "id")?,
        page_id: DocumentId::from_uuid(col(row, "kb_page_versions", "page_id")?),
        space_id: SpaceId::from_uuid(col(row, "kb_page_versions", "space_id")?),
        version_num: col(row, "kb_page_versions", "version_num")?,
        title: col(row, "kb_page_versions", "title")?,
        char_count: col(row, "kb_page_versions", "char_count")?,
        created_at: col::<DateTime<Utc>>(row, "kb_page_versions", "created_at")?,
        created_by: col::<Option<Uuid>>(row, "kb_page_versions", "created_by")?
            .map(UserId::from_uuid),
    })
}

fn row_to_version_detail(row: &PgRow) -> Result<PageVersionDetail, AppError> {
    Ok(PageVersionDetail {
        id: col(row, "kb_page_versions", "id")?,
        page_id: DocumentId::from_uuid(col(row, "kb_page_versions", "page_id")?),
        space_id: SpaceId::from_uuid(col(row, "kb_page_versions", "space_id")?),
        version_num: col(row, "kb_page_versions", "version_num")?,
        title: col(row, "kb_page_versions", "title")?,
        content_md: col(row, "kb_page_versions", "content_md")?,
        char_count: col(row, "kb_page_versions", "char_count")?,
        created_at: col::<DateTime<Utc>>(row, "kb_page_versions", "created_at")?,
        created_by: col::<Option<Uuid>>(row, "kb_page_versions", "created_by")?
            .map(UserId::from_uuid),
    })
}

fn row_to_document_detail(row: &PgRow) -> Result<DocumentDetail, AppError> {
    let kind_raw: String = col(row, "kb_documents", "kind")?;
    Ok(DocumentDetail {
        id: DocumentId::from_uuid(col(row, "kb_documents", "id")?),
        org_id: OrgId::from_uuid(col(row, "kb_documents", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "kb_documents", "space_id")?),
        folder_id: col::<Option<Uuid>>(row, "kb_documents", "folder_id")?
            .map(fdbase_proto::FolderId::from_uuid),
        title: col(row, "kb_documents", "title")?,
        kind: kind_raw.parse::<DocumentKind>()?,
        mime_type: col(row, "kb_documents", "mime_type")?,
        size_bytes: col(row, "kb_documents", "size_bytes")?,
        blob_key: col(row, "kb_documents", "blob_key")?,
        content_md: col(row, "kb_documents", "content_md")?,
        version: col(row, "kb_documents", "version")?,
        created_by: col::<Option<Uuid>>(row, "kb_documents", "created_by")?.map(UserId::from_uuid),
        updated_by: col::<Option<Uuid>>(row, "kb_documents", "updated_by")?.map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "kb_documents", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "kb_documents", "updated_at")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_is_deterministic_and_distinguishes_title_and_body() {
        let a1 = compute_content_fingerprint("Spec", "# Hello\nWorld");
        let a2 = compute_content_fingerprint("  Spec  ", "# Hello\nWorld");
        let b = compute_content_fingerprint("Spec", "# Hello\nWorld!");
        let c = compute_content_fingerprint("Spec v2", "# Hello\nWorld");

        assert_eq!(a1.len(), 32);
        assert_eq!(a1, a2);
        assert_ne!(a1, b);
        assert_ne!(a1, c);
    }

    #[test]
    fn char_count_handles_ascii_and_cjk_unicode() {
        assert_eq!(compute_char_count(""), 0);
        assert_eq!(compute_char_count("abc"), 3);
        assert_eq!(compute_char_count("知识库版本快照"), 7);
    }

    #[test]
    fn normalize_version_limit_clamps_correctly() {
        assert_eq!(normalize_version_limit(0), DEFAULT_VERSION_LIST_LIMIT);
        assert_eq!(normalize_version_limit(-10), DEFAULT_VERSION_LIST_LIMIT);
        assert_eq!(normalize_version_limit(25), 25);
        assert_eq!(normalize_version_limit(999), MAX_VERSION_LIST_LIMIT);
    }

    #[test]
    fn snapshot_deduplication_and_meaningful_change_rules() {
        assert!(!should_snapshot_initial_page(""));
        assert!(!should_snapshot_initial_page("   \n\t  "));
        assert!(should_snapshot_initial_page("# First draft"));

        // Identical title and content -> skip
        assert!(!should_snapshot_update(
            "Doc", "Hello", "Doc", "Hello", None
        ));

        // Whitespace-only noise on empty page without title change -> skip
        assert!(!should_snapshot_update("Doc", "", "Doc", "   \n", None));

        // Meaningful body edit with no prior snapshot -> capture
        assert!(should_snapshot_update(
            "Doc", "Draft 1", "Doc", "Draft 2", None
        ));

        // Meaningful edit whose fingerprint already matches latest snapshot -> deduplicate
        let latest = compute_content_fingerprint("Doc", "Draft 2");
        assert!(!should_snapshot_update(
            "Doc",
            "Draft 1",
            "Doc",
            "Draft 2",
            Some(&latest)
        ));

        // Title-only meaningful edit -> capture when distinct from latest snapshot
        assert!(should_snapshot_update(
            "Doc",
            "Draft 2",
            "Doc Renamed",
            "Draft 2",
            Some(&latest)
        ));
    }

    #[test]
    fn version_dtos_serialize_expected_json_contract() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let summary = PageVersionSummary {
            id: Uuid::new_v4(),
            page_id: DocumentId::new(),
            space_id: SpaceId::new(),
            version_num: 3,
            title: "Architecture".to_string(),
            char_count: 42,
            created_at: now,
            created_by: Some(UserId::new()),
        };

        let list_json = serde_json::to_value(PageVersionListResponse {
            versions: vec![summary.clone()],
        })?;
        let versions = list_json
            .get("versions")
            .and_then(|v| v.as_array())
            .ok_or("missing versions array")?;
        assert_eq!(versions.len(), 1);
        assert_eq!(
            versions[0].get("version_num").and_then(|v| v.as_i64()),
            Some(3)
        );
        assert_eq!(
            versions[0].get("char_count").and_then(|v| v.as_i64()),
            Some(42)
        );
        assert_eq!(
            versions[0].get("title").and_then(|v| v.as_str()),
            Some("Architecture")
        );

        let detail = PageVersionDetail {
            id: summary.id,
            page_id: summary.page_id,
            space_id: summary.space_id,
            version_num: 3,
            title: "Architecture".to_string(),
            content_md: "# Architecture\nDetails".to_string(),
            char_count: 22,
            created_at: now,
            created_by: summary.created_by,
        };
        let detail_json = serde_json::to_value(&detail)?;
        assert_eq!(
            detail_json.get("content_md").and_then(|v| v.as_str()),
            Some("# Architecture\nDetails")
        );
        Ok(())
    }
}
