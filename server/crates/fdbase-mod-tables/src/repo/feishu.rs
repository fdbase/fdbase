//! PostgreSQL 17 helpers for Feishu Bitable parity:
//! `bi_relation` transactional reverse sync, `parent_record_id` hierarchy lookups,
//! `table_fields.options_json` updates, and batch `users.display_name` resolution (zero N+1).

use std::collections::{HashMap, HashSet};

use fdbase_proto::dto::tables::TableFieldView;
use fdbase_proto::{AppError, FieldId, OrgId, SpaceId, TableId};
use serde_json::{Map, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::fields::extract_relation_ids;

use super::{FIELD_COLS, TablesRepo, internal_err, row_to_field_view};

impl TablesRepo {
    pub(crate) async fn update_field_options_json(
        &self,
        org_id: OrgId,
        table_id: TableId,
        field_id: FieldId,
        options_json: &Value,
    ) -> Result<TableFieldView, AppError> {
        let sql = format!(
            "UPDATE table_fields SET options_json = $1 \
             WHERE id = $2 AND table_id = $3 AND org_id = $4 RETURNING {FIELD_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(options_json)
            .bind(field_id.as_uuid())
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(internal_err("failed updating field options_json"))?;

        row.as_ref()
            .map(row_to_field_view)
            .transpose()?
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "field '{field_id}' not found in table '{table_id}'"
                ))
            })
    }

    /// Transactionally adds or removes `source_record_id` in target records' `reverse_field_key`
    /// array, strictly scoped to `(org_id, space_id, target_table_id)`.
    // reason: bidirectional sync requires explicit tenant, target table, reverse key, and diff sets
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn sync_bi_relation_targets(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        target_table_id: TableId,
        reverse_field_key: &str,
        source_record_id: &str,
        added_ids: &[Uuid],
        removed_ids: &[Uuid],
    ) -> Result<(), AppError> {
        let add_set: HashSet<Uuid> = added_ids.iter().copied().collect();
        let rem_set: HashSet<Uuid> = removed_ids.iter().copied().collect();
        let mut all_ids: Vec<Uuid> = add_set.union(&rem_set).copied().collect();
        if all_ids.is_empty() {
            return Ok(());
        }
        // Deterministic lock ordering prevents cross-transaction deadlocks.
        all_ids.sort_unstable();

        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(internal_err("failed starting bi_relation sync transaction"))?;

        let rows = sqlx::query(
            "SELECT id, data_json FROM table_records \
             WHERE table_id = $1 AND org_id = $2 AND space_id = $3 AND id = ANY($4) \
             ORDER BY id ASC FOR UPDATE",
        )
        .bind(target_table_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(&all_ids)
        .fetch_all(&mut *tx)
        .await
        .map_err(internal_err("failed locking bi_relation target records"))?;

        for row in rows {
            let target_id: Uuid = row
                .try_get("id")
                .map_err(|e| AppError::Internal(format!("invalid table_records.id: {e}")))?;
            let mut data: Value = row
                .try_get("data_json")
                .map_err(|e| AppError::Internal(format!("invalid table_records.data_json: {e}")))?;

            let map = match data.as_object_mut() {
                Some(m) => m,
                None => {
                    data = Value::Object(Map::new());
                    let Some(m) = data.as_object_mut() else {
                        continue;
                    };
                    m
                }
            };

            let mut current_items: Vec<Value> = match map.get(reverse_field_key) {
                Some(Value::Array(arr)) => arr.clone(),
                Some(v) if !v.is_null() => vec![v.clone()],
                _ => Vec::new(),
            };

            let mut changed = false;
            if rem_set.contains(&target_id) {
                let before = current_items.len();
                current_items.retain(|item| {
                    !extract_relation_ids(item)
                        .iter()
                        .any(|id| id == source_record_id)
                });
                if current_items.len() != before {
                    changed = true;
                }
            }
            if add_set.contains(&target_id) {
                let already = current_items.iter().any(|item| {
                    extract_relation_ids(item)
                        .iter()
                        .any(|id| id == source_record_id)
                });
                if !already {
                    current_items.push(Value::String(source_record_id.to_string()));
                    changed = true;
                }
            }

            if changed {
                map.insert(reverse_field_key.to_string(), Value::Array(current_items));
                sqlx::query(
                    "UPDATE table_records \
                     SET data_json = $1, version = version + 1, updated_at = now() \
                     WHERE id = $2 AND table_id = $3 AND org_id = $4 AND space_id = $5",
                )
                .bind(&data)
                .bind(target_id)
                .bind(target_table_id.as_uuid())
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(internal_err("failed updating bi_relation target record"))?;
            }
        }

        tx.commit().await.map_err(internal_err(
            "failed committing bi_relation sync transaction",
        ))?;

        Ok(())
    }

    /// Returns `Ok(None)` if `record_id` does not exist in `(org_id, space_id, table_id)`,
    /// or `Ok(Some(parent_record_id))` if it does.
    pub(crate) async fn get_record_parent_in_space(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        table_id: TableId,
        record_id: Uuid,
    ) -> Result<Option<Option<Uuid>>, AppError> {
        let row = sqlx::query(
            "SELECT parent_record_id FROM table_records \
             WHERE id = $1 AND table_id = $2 AND org_id = $3 AND space_id = $4",
        )
        .bind(record_id)
        .bind(table_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(internal_err("failed checking parent_record_id"))?;

        match row {
            None => Ok(None),
            Some(r) => {
                let parent: Option<Uuid> = r.try_get("parent_record_id").map_err(|e| {
                    AppError::Internal(format!("invalid table_records.parent_record_id: {e}"))
                })?;
                Ok(Some(parent))
            }
        }
    }

    /// Batch-fetches user display names from kernel `users` table (zero N+1).
    pub(crate) async fn list_user_display_names(
        &self,
        org_id: OrgId,
        user_ids: &[Uuid],
    ) -> Result<HashMap<Uuid, String>, AppError> {
        if user_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let rows =
            sqlx::query("SELECT id, display_name FROM users WHERE org_id = $1 AND id = ANY($2)")
                .bind(org_id.as_uuid())
                .bind(user_ids)
                .fetch_all(self.db.pool())
                .await
                .map_err(internal_err("failed batch-loading user display names"))?;

        let mut map = HashMap::with_capacity(rows.len());
        for row in rows {
            let id: Uuid = row
                .try_get("id")
                .map_err(|e| AppError::Internal(format!("invalid users.id: {e}")))?;
            let name: String = row
                .try_get("display_name")
                .map_err(|e| AppError::Internal(format!("invalid users.display_name: {e}")))?;
            map.insert(id, name);
        }
        Ok(map)
    }
}
