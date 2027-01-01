//! Bidirectional relation (`bi_relation`) auto-pairing, transactional cross-table sync,
//! and hierarchical `parent_record_id` validation & cycle prevention.

use std::collections::HashSet;

use fdbase_proto::dto::tables::{CreateFieldRequest, TableFieldView, TableSummary};
use fdbase_proto::{AppError, FieldType, OrgId, Principal, RecordId, SpaceId, TableId};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::fields::{StrongFieldType, extract_relation_ids};
use crate::fields_feishu::parse_bi_relation_options;

use super::TablesService;

const MAX_HIERARCHY_DEPTH: usize = 64;

impl TablesService {
    /// When creating a `bi_relation` field without an existing `reverse_field_key`
    /// (and without `skip_reverse_create == true`), automatically creates a paired
    /// `bi_relation` field on `target_table_id` (same space) and links both sides'
    /// `reverse_field_key`.
    pub(super) async fn maybe_create_bi_relation_reverse_field(
        &self,
        principal: &Principal,
        source_table: &TableSummary,
        created_field: TableFieldView,
    ) -> Result<TableFieldView, AppError> {
        if StrongFieldType::from_field(&created_field) != StrongFieldType::BiRelation {
            return Ok(created_field);
        }
        let Some(opts) = parse_bi_relation_options(&created_field.options_json) else {
            return Ok(created_field);
        };
        if opts.skip_reverse_create.unwrap_or(false) || opts.reverse_field_key.is_some() {
            return Ok(created_field);
        }

        let target_uuid = Uuid::parse_str(&opts.target_table_id).map_err(|_| {
            AppError::BadRequest(format!(
                "bi_relation target_table_id '{}' must be a valid table UUID",
                opts.target_table_id
            ))
        })?;
        let target_table_id = TableId::from_uuid(target_uuid);

        // Enforce same-space isolation strictly.
        let target_exists = self
            .repo
            .table_exists_in_space(principal.org_id, source_table.space_id, target_table_id)
            .await?;
        if !target_exists {
            return Err(AppError::BadRequest(format!(
                "bi_relation target table '{}' not found in this space",
                opts.target_table_id
            )));
        }

        let reverse_options = json!({
            "semantic_type": "bi_relation",
            "target_table_id": source_table.id.to_string(),
            "reverse_field_key": created_field.key,
            "multiple": true,
            "skip_reverse_create": true
        });
        let reverse_req = CreateFieldRequest {
            key: None,
            name: source_table.name.clone(),
            field_type: FieldType::Text,
            required: Some(false),
            options_json: Some(reverse_options),
            position: None,
            width_px: None,
        };

        let existing_target_fields = self.list_fields(principal, target_table_id).await?;
        let used_keys: HashSet<String> = existing_target_fields
            .iter()
            .map(|f| f.key.clone())
            .collect();
        let next_pos = existing_target_fields
            .iter()
            .map(|f| f.position)
            .max()
            .map_or(0, |m| m + 1);
        let mut reverse_params =
            crate::domain::prepare_new_field(reverse_req, &used_keys, next_pos)?;
        if let Some(obj) = reverse_params.options_json.as_object_mut() {
            obj.remove("skip_reverse_create");
        }

        let reverse_field = self
            .repo
            .create_field(
                principal.org_id,
                source_table.space_id,
                target_table_id,
                &reverse_params,
            )
            .await?;

        // Persist the reverse_field_key back onto the source field's options_json.
        let mut updated_source_opts = created_field.options_json.clone();
        if let Some(obj) = updated_source_opts.as_object_mut() {
            obj.remove("skip_reverse_create");
            obj.insert(
                "reverse_field_key".to_string(),
                Value::String(reverse_field.key),
            );
        }

        self.repo
            .update_field_options_json(
                principal.org_id,
                source_table.id,
                created_field.id,
                &updated_source_opts,
            )
            .await
    }

    /// Synchronizes bidirectional relation links on target tables after a record is created,
    /// updated, or deleted. Same-space guarded and cycle-safe (directly mutates target
    /// `data_json` without recursively re-entering `update_record`).
    pub(super) async fn sync_bi_relations_for_record(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        fields: &[TableFieldView],
        source_record_id: RecordId,
        old_data: Option<&Value>,
        new_data: Option<&Value>,
    ) -> Result<(), AppError> {
        let source_id_str = source_record_id.to_string();

        for field in fields {
            if StrongFieldType::from_field(field) != StrongFieldType::BiRelation {
                continue;
            }
            let Some(opts) = parse_bi_relation_options(&field.options_json) else {
                continue;
            };
            let Some(reverse_key) = opts.reverse_field_key.as_deref() else {
                continue;
            };
            let Ok(target_uuid) = Uuid::parse_str(&opts.target_table_id) else {
                continue;
            };
            let target_table_id = TableId::from_uuid(target_uuid);

            let old_ids: HashSet<String> = old_data
                .and_then(|d| d.get(&field.key))
                .map(|v| extract_relation_ids(v).into_iter().collect())
                .unwrap_or_default();
            let new_ids: HashSet<String> = new_data
                .and_then(|d| d.get(&field.key))
                .map(|v| extract_relation_ids(v).into_iter().collect())
                .unwrap_or_default();

            let added: Vec<Uuid> = new_ids
                .difference(&old_ids)
                .filter_map(|s| Uuid::parse_str(s).ok())
                .filter(|uid| *uid != source_record_id.as_uuid())
                .collect();
            let removed: Vec<Uuid> = old_ids
                .difference(&new_ids)
                .filter_map(|s| Uuid::parse_str(s).ok())
                .filter(|uid| *uid != source_record_id.as_uuid())
                .collect();

            if !added.is_empty() || !removed.is_empty() {
                self.repo
                    .sync_bi_relation_targets(
                        org_id,
                        space_id,
                        target_table_id,
                        reverse_key,
                        &source_id_str,
                        &added,
                        &removed,
                    )
                    .await?;
            }
        }
        Ok(())
    }

    /// Validates that `parent_id` belongs to the same `(table_id, org_id, space_id)` and
    /// does not create an ancestor cycle with `self_record_id`.
    pub(super) async fn validate_parent_record_link(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        table_id: TableId,
        self_record_id: Option<RecordId>,
        parent_id: Uuid,
    ) -> Result<(), AppError> {
        if let Some(self_id) = self_record_id
            && self_id.as_uuid() == parent_id
        {
            return Err(AppError::BadRequest(
                "record cannot be its own parent_record_id".into(),
            ));
        }

        // Walk ancestors starting from parent_id.
        let mut cursor = Some(parent_id);
        let mut visited = HashSet::new();
        let mut depth = 0usize;
        while let Some(curr_id) = cursor {
            if !visited.insert(curr_id) {
                return Err(AppError::BadRequest(
                    "circular parent_record_id hierarchy detected".into(),
                ));
            }
            if let Some(self_id) = self_record_id
                && curr_id == self_id.as_uuid()
            {
                return Err(AppError::BadRequest(
                    "parent_record_id would create a hierarchy cycle".into(),
                ));
            }
            depth += 1;
            if depth > MAX_HIERARCHY_DEPTH {
                return Err(AppError::BadRequest(format!(
                    "record hierarchy exceeds maximum depth ({MAX_HIERARCHY_DEPTH})"
                )));
            }
            let parent_opt = self
                .repo
                .get_record_parent_in_space(org_id, space_id, table_id, curr_id)
                .await?;
            match parent_opt {
                None => {
                    if curr_id == parent_id {
                        return Err(AppError::BadRequest(format!(
                            "parent_record_id '{parent_id}' not found in this table"
                        )));
                    }
                    break;
                }
                Some(next_parent) => cursor = next_parent,
            }
        }
        Ok(())
    }
}
