//! Record CRUD, atomic `SELECT ... FOR UPDATE` updates, batch mutations, and rollup lookups.

use fdbase_proto::dto::tables::{TableFieldView, TableRecordView};
use fdbase_proto::{AppError, OrgId, RecordId, SpaceId, TableId, UserId};
use serde_json::{Map, Value};
use sqlx::Postgres;
use uuid::Uuid;

use crate::domain::merge_and_validate_record;

use super::{
    ParentUpdate, RECORD_COLS, TablesRepo, ValidatedBatchUpdateItem, internal_err,
    row_to_record_view,
};

impl TablesRepo {
    /// Scans up to `max_rows` records for computed-field (`formula`/`rollup`) in-memory
    /// filtering/sorting, returning `(records, truncated)` without unbounded OOM.
    pub(crate) async fn list_records_for_computed_scan(
        &self,
        org_id: OrgId,
        table_id: TableId,
        max_rows: i64,
    ) -> Result<(Vec<TableRecordView>, bool), AppError> {
        let fetch_limit = max_rows.saturating_add(1);
        let sql = format!(
            "SELECT {RECORD_COLS} FROM table_records \
             WHERE table_id = $1 AND org_id = $2 \
             ORDER BY created_at DESC, id ASC \
             LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(fetch_limit)
            .fetch_all(self.db.pool())
            .await
            .map_err(internal_err("failed scanning records for computed view"))?;

        let mut records = rows
            .iter()
            .map(row_to_record_view)
            .collect::<Result<Vec<_>, _>>()?;
        let cap = max_rows.max(0) as usize;
        let truncated = records.len() > cap;
        if truncated {
            records.truncate(cap);
        }
        Ok((records, truncated))
    }

    // reason: record creation requires explicit tenant, payload, markdown, and optional parent link
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn create_record(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        table_id: TableId,
        user_id: UserId,
        data_json: &Value,
        body_markdown: &str,
        parent_record_id: Option<Uuid>,
    ) -> Result<TableRecordView, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(internal_err("failed starting create_record transaction"))?;

        let row_seq: i64 = sqlx::query_scalar(
            "UPDATE data_tables SET next_row_seq = next_row_seq + 1, updated_at = now() \
             WHERE id = $1 AND org_id = $2 RETURNING next_row_seq - 1",
        )
        .bind(table_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(internal_err("failed allocating atomic row_seq"))?
        .ok_or_else(|| AppError::NotFound(format!("table '{table_id}' not found")))?;

        let sql = format!(
            "INSERT INTO table_records \
             (table_id, org_id, space_id, data_json, body_markdown, row_seq, parent_record_id, created_by, updated_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING {RECORD_COLS}"
        );
        let actor_uuid = (!user_id.as_uuid().is_nil()).then(|| user_id.as_uuid());
        let row = sqlx::query(&sql)
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(data_json)
            .bind(body_markdown)
            .bind(row_seq)
            .bind(parent_record_id)
            .bind(actor_uuid)
            .fetch_one(&mut *tx)
            .await
            .map_err(internal_err("failed creating table record"))?;

        tx.commit()
            .await
            .map_err(internal_err("failed committing create_record transaction"))?;

        row_to_record_view(&row)
    }

    pub(crate) async fn get_record(
        &self,
        org_id: OrgId,
        table_id: TableId,
        record_id: RecordId,
    ) -> Result<TableRecordView, AppError> {
        let sql = format!(
            "SELECT {RECORD_COLS} FROM table_records WHERE id = $1 AND table_id = $2 AND org_id = $3"
        );
        let row = sqlx::query(&sql)
            .bind(record_id.as_uuid())
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(internal_err("failed fetching table record"))?;

        row.as_ref()
            .map(row_to_record_view)
            .transpose()?
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "record '{record_id}' not found in table '{table_id}'"
                ))
            })
    }

    // reason: transactional record patch requires tenant, schema, patch, markdown, version, and parent parameters
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn update_record_atomic(
        &self,
        org_id: OrgId,
        table_id: TableId,
        record_id: RecordId,
        user_id: UserId,
        fields: &[TableFieldView],
        patch_map: Map<String, Value>,
        body_markdown: Option<String>,
        expected_version: Option<i64>,
        parent_update: ParentUpdate,
    ) -> Result<(Value, TableRecordView), AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(internal_err("failed starting update_record transaction"))?;

        let (old_data, updated) = update_record_in_tx(
            &mut tx,
            org_id,
            table_id,
            record_id,
            user_id,
            fields,
            patch_map,
            body_markdown,
            expected_version,
            parent_update,
        )
        .await?;

        sqlx::query("UPDATE data_tables SET updated_at = now() WHERE id = $1 AND org_id = $2")
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(internal_err("failed updating table timestamp"))?;

        tx.commit()
            .await
            .map_err(internal_err("failed committing update_record transaction"))?;

        Ok((old_data, updated))
    }

    pub(crate) async fn update_records_batch_atomic(
        &self,
        org_id: OrgId,
        table_id: TableId,
        user_id: UserId,
        fields: &[TableFieldView],
        items: Vec<ValidatedBatchUpdateItem>,
    ) -> Result<Vec<(Value, TableRecordView)>, AppError> {
        if items.is_empty() {
            return Ok(Vec::new());
        }

        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(internal_err("failed starting batch update transaction"))?;

        // Lock rows in deterministic record_id order to prevent cross-transaction deadlocks.
        let mut indexed: Vec<(usize, ValidatedBatchUpdateItem)> =
            items.into_iter().enumerate().collect();
        indexed.sort_by_key(|(_, item)| item.record_id.as_uuid());

        let mut updated_by_index: Vec<(usize, Value, TableRecordView)> =
            Vec::with_capacity(indexed.len());
        for (orig_idx, item) in indexed {
            let (old_data, updated) = update_record_in_tx(
                &mut tx,
                org_id,
                table_id,
                item.record_id,
                user_id,
                fields,
                item.patch_map,
                item.body_markdown,
                item.expected_version,
                ParentUpdate::Keep,
            )
            .await?;
            updated_by_index.push((orig_idx, old_data, updated));
        }

        sqlx::query("UPDATE data_tables SET updated_at = now() WHERE id = $1 AND org_id = $2")
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(internal_err("failed updating table timestamp"))?;

        tx.commit()
            .await
            .map_err(internal_err("failed committing batch update transaction"))?;

        updated_by_index.sort_by_key(|(idx, _, _)| *idx);
        Ok(updated_by_index
            .into_iter()
            .map(|(_, old_data, rec)| (old_data, rec))
            .collect())
    }

    pub(crate) async fn delete_records_batch(
        &self,
        org_id: OrgId,
        table_id: TableId,
        record_ids: &[Uuid],
    ) -> Result<i64, AppError> {
        if record_ids.is_empty() {
            return Ok(0);
        }

        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(internal_err("failed starting batch delete transaction"))?;

        let result = sqlx::query(
            "DELETE FROM table_records WHERE table_id = $1 AND org_id = $2 AND id = ANY($3)",
        )
        .bind(table_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(record_ids)
        .execute(&mut *tx)
        .await
        .map_err(internal_err("failed batch deleting table records"))?;

        sqlx::query("UPDATE data_tables SET updated_at = now() WHERE id = $1 AND org_id = $2")
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(internal_err("failed updating table timestamp"))?;

        tx.commit()
            .await
            .map_err(internal_err("failed committing batch delete transaction"))?;

        Ok(result.rows_affected() as i64)
    }

    pub(crate) async fn delete_record(
        &self,
        org_id: OrgId,
        table_id: TableId,
        record_id: RecordId,
    ) -> Result<(), AppError> {
        let result = sqlx::query(
            "DELETE FROM table_records WHERE id = $1 AND table_id = $2 AND org_id = $3",
        )
        .bind(record_id.as_uuid())
        .bind(table_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(internal_err("failed deleting table record"))?;

        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "record '{record_id}' not found in table '{table_id}'"
            )));
        }
        Ok(())
    }

    pub(crate) async fn bulk_insert_records(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        table_id: TableId,
        user_id: UserId,
        validated_rows: &[Value],
    ) -> Result<i64, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(internal_err("failed starting bulk_import transaction"))?;

        let batch_len = validated_rows.len() as i64;
        let start_seq: i64 = sqlx::query_scalar(
            "UPDATE data_tables SET next_row_seq = next_row_seq + $3, updated_at = now() \
             WHERE id = $1 AND org_id = $2 RETURNING next_row_seq - $3",
        )
        .bind(table_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(batch_len)
        .fetch_optional(&mut *tx)
        .await
        .map_err(internal_err("failed allocating bulk row_seq"))?
        .ok_or_else(|| AppError::NotFound(format!("table '{table_id}' not found")))?;

        let mut inserted: i64 = 0;
        for row_json in validated_rows {
            let row_seq = start_seq + inserted;
            sqlx::query(
                "INSERT INTO table_records (table_id, org_id, space_id, data_json, row_seq, created_by, updated_by) \
                 VALUES ($1, $2, $3, $4, $5, $6, $6)",
            )
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(row_json)
            .bind(row_seq)
            .bind(user_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(internal_err("failed inserting bulk record"))?;
            inserted += 1;
        }

        sqlx::query("UPDATE data_tables SET updated_at = now() WHERE id = $1 AND org_id = $2")
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(internal_err("failed updating table timestamp"))?;

        tx.commit()
            .await
            .map_err(internal_err("failed committing bulk_import transaction"))?;

        Ok(inserted)
    }

    pub(crate) async fn list_all_records_for_export(
        &self,
        org_id: OrgId,
        table_id: TableId,
    ) -> Result<Vec<TableRecordView>, AppError> {
        let sql = format!(
            "SELECT {RECORD_COLS} FROM table_records WHERE table_id = $1 AND org_id = $2 ORDER BY created_at ASC, id ASC"
        );
        let rows = sqlx::query(&sql)
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(internal_err("failed exporting table records"))?;

        rows.iter().map(row_to_record_view).collect()
    }

    pub(crate) async fn list_records_by_ids(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        table_id: TableId,
        ids: &[Uuid],
    ) -> Result<Vec<TableRecordView>, AppError> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let sql = format!(
            "SELECT {RECORD_COLS} FROM table_records \
             WHERE table_id = $1 AND org_id = $2 AND space_id = $3 AND id = ANY($4)"
        );
        let rows = sqlx::query(&sql)
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(ids)
            .fetch_all(self.db.pool())
            .await
            .map_err(internal_err("failed fetching linked table records"))?;

        rows.iter().map(row_to_record_view).collect()
    }
}

// reason: transactional row lock + merge helper requires explicit DB, tenant, schema, patch, and parent args
#[allow(clippy::too_many_arguments)]
async fn update_record_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    org_id: OrgId,
    table_id: TableId,
    record_id: RecordId,
    user_id: UserId,
    fields: &[TableFieldView],
    patch_map: Map<String, Value>,
    body_markdown: Option<String>,
    expected_version: Option<i64>,
    parent_update: ParentUpdate,
) -> Result<(Value, TableRecordView), AppError> {
    let lock_sql = format!(
        "SELECT {RECORD_COLS} FROM table_records \
         WHERE id = $1 AND table_id = $2 AND org_id = $3 FOR UPDATE"
    );
    let existing_row = sqlx::query(&lock_sql)
        .bind(record_id.as_uuid())
        .bind(table_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut **tx)
        .await
        .map_err(internal_err("failed locking table record for update"))?;

    let existing = existing_row
        .as_ref()
        .map(row_to_record_view)
        .transpose()?
        .ok_or_else(|| {
            AppError::NotFound(format!(
                "record '{record_id}' not found in table '{table_id}'"
            ))
        })?;

    if let Some(expected) = expected_version
        && existing.version != expected
    {
        return Err(AppError::Conflict(format!(
            "record '{record_id}' version conflict: expected {expected}, actual {}",
            existing.version
        )));
    }

    let old_data = existing.data.clone();
    let merged_json = merge_and_validate_record(fields, existing.data, patch_map)?;
    let next_body = body_markdown.unwrap_or(existing.body_markdown);
    let next_parent = match parent_update {
        ParentUpdate::Keep => existing.parent_record_id,
        ParentUpdate::Set(pid) => Some(pid),
        ParentUpdate::Clear => None,
    };

    let update_sql = format!(
        "UPDATE table_records \
         SET data_json = $1, body_markdown = $2, parent_record_id = $3, updated_by = $4, version = version + 1, updated_at = now() \
         WHERE id = $5 AND table_id = $6 AND org_id = $7 RETURNING {RECORD_COLS}"
    );
    let updated_row = sqlx::query(&update_sql)
        .bind(&merged_json)
        .bind(&next_body)
        .bind(next_parent)
        .bind(user_id.as_uuid())
        .bind(record_id.as_uuid())
        .bind(table_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut **tx)
        .await
        .map_err(internal_err("failed updating table record"))?;

    let updated = updated_row
        .as_ref()
        .map(row_to_record_view)
        .transpose()?
        .ok_or_else(|| {
            AppError::NotFound(format!(
                "record '{record_id}' not found in table '{table_id}'"
            ))
        })?;
    Ok((old_data, updated))
}
