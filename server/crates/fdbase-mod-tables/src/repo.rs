//! PostgreSQL 17 repository for `data_tables`, `table_fields`, and `table_records`,
//! plus read-only kernel `spaces`/`space_members` ownership checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::tables::{
    QueryRecordsResponse, TableDetail, TableFieldView, TableRecordView, TableSummary,
    TableViewConfig,
};
use fdbase_proto::{AppError, FieldId, OrgId, RecordId, SpaceId, TableId, UserId};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{Executor, Postgres, QueryBuilder, Row};
use uuid::Uuid;

use crate::domain::{NewFieldParams, SortSpec, UpdateFieldParams, ValidatedRecordQuery};

const TABLE_COLS: &str = "id, org_id, space_id, slug, name, description, icon, views_json, created_by, created_at, updated_at";
const TABLE_SUMMARY_SELECT: &str = "\
SELECT t.id, t.org_id, t.space_id, t.slug, t.name, t.description, t.icon, t.views_json, \
       t.created_by, t.created_at, t.updated_at, \
       (SELECT COUNT(*)::BIGINT FROM table_records r WHERE r.table_id = t.id) AS record_count, \
       (SELECT COUNT(*)::BIGINT FROM table_fields f WHERE f.table_id = t.id) AS field_count \
FROM data_tables t";
const FIELD_COLS: &str = "id, table_id, org_id, space_id, key, name, field_type, required, options_json, position, width_px, created_at";
const RECORD_COLS: &str = "id, table_id, space_id, data_json, body_markdown, created_by, updated_by, created_at, updated_at";

/// PostgreSQL 17 data access layer for Structured Multi-Dimensional Tables.
#[derive(Debug, Clone)]
pub(crate) struct TablesRepo {
    db: DbPool,
}

impl TablesRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
    }

    pub(crate) async fn list_tables(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
        is_org_admin: bool,
        user_id: UserId,
    ) -> Result<Vec<TableSummary>, AppError> {
        let sql = format!(
            "{TABLE_SUMMARY_SELECT} \
             WHERE t.org_id = $1 AND ($2::UUID IS NULL OR t.space_id = $2) \
               AND ($3::BOOLEAN OR EXISTS ( \
                   SELECT 1 FROM space_members sm WHERE sm.space_id = t.space_id AND sm.user_id = $4 \
               )) \
             ORDER BY t.updated_at DESC, t.created_at DESC"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.map(|id| id.as_uuid()))
            .bind(is_org_admin)
            .bind(user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(internal_err("failed listing data tables"))?;

        rows.iter().map(row_to_table_summary).collect()
    }

    pub(crate) async fn get_table_summary(
        &self,
        org_id: OrgId,
        table_id: TableId,
    ) -> Result<TableSummary, AppError> {
        let sql = format!("{TABLE_SUMMARY_SELECT} WHERE t.id = $1 AND t.org_id = $2");
        let row = sqlx::query(&sql)
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(internal_err("failed fetching data table"))?;

        row.as_ref()
            .map(row_to_table_summary)
            .transpose()?
            .ok_or_else(|| AppError::NotFound(format!("table '{table_id}' not found")))
    }

    // reason: table creation requires explicit column parameters for atomic SQL insert
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn create_table_with_fields(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        user_id: UserId,
        slug: &str,
        name: &str,
        description: &str,
        icon: &str,
        views_json: &Value,
        fields: &[NewFieldParams],
    ) -> Result<TableDetail, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(internal_err("failed starting create_table transaction"))?;

        let insert_table_sql = format!(
            "INSERT INTO data_tables (org_id, space_id, slug, name, description, icon, views_json, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING {TABLE_COLS}"
        );
        let table_row = sqlx::query(&insert_table_sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(slug)
            .bind(name)
            .bind(description)
            .bind(icon)
            .bind(views_json)
            .bind(user_id.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(map_pg_write_error("failed creating data table"))?;

        let table_id = TableId::from_uuid(get_col(&table_row, "id", "data_tables")?);
        let mut created_fields = Vec::with_capacity(fields.len());
        for field in fields {
            created_fields
                .push(insert_field_row(&mut *tx, org_id, space_id, table_id, field).await?);
        }

        tx.commit()
            .await
            .map_err(internal_err("failed committing create_table transaction"))?;

        created_fields.sort_by_key(|f| f.position);
        let summary = row_to_table_summary_with_counts(&table_row, 0, created_fields.len() as i64)?;
        Ok(TableDetail {
            table: summary,
            fields: created_fields,
        })
    }

    // reason: table update requires explicit column parameters for SQL update
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn update_table(
        &self,
        org_id: OrgId,
        table_id: TableId,
        name: &str,
        description: &str,
        icon: &str,
        views_json: &Value,
        record_count: i64,
        field_count: i64,
    ) -> Result<TableSummary, AppError> {
        let sql = format!(
            "UPDATE data_tables SET name = $1, description = $2, icon = $3, views_json = $4, updated_at = now() \
             WHERE id = $5 AND org_id = $6 RETURNING {TABLE_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(name)
            .bind(description)
            .bind(icon)
            .bind(views_json)
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(internal_err("failed updating data table"))?;

        row.as_ref()
            .map(|r| row_to_table_summary_with_counts(r, record_count, field_count))
            .transpose()?
            .ok_or_else(|| AppError::NotFound(format!("table '{table_id}' not found")))
    }

    pub(crate) async fn update_table_views(
        &self,
        org_id: OrgId,
        table_id: TableId,
        views_json: &Value,
    ) -> Result<Value, AppError> {
        let row = sqlx::query(
            "UPDATE data_tables SET views_json = $1, updated_at = now() \
             WHERE id = $2 AND org_id = $3 RETURNING views_json",
        )
        .bind(views_json)
        .bind(table_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(internal_err("failed updating data table views"))?;

        let Some(row) = row else {
            return Err(AppError::NotFound(format!("table '{table_id}' not found")));
        };
        get_col(&row, "views_json", "data_tables")
    }

    pub(crate) async fn delete_table(
        &self,
        org_id: OrgId,
        table_id: TableId,
    ) -> Result<(), AppError> {
        let result = sqlx::query("DELETE FROM data_tables WHERE id = $1 AND org_id = $2")
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(internal_err("failed deleting data table"))?;

        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!("table '{table_id}' not found")));
        }
        Ok(())
    }

    pub(crate) async fn ensure_space_in_org(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM spaces WHERE id = $1 AND org_id = $2)")
                .bind(space_id.as_uuid())
                .bind(org_id.as_uuid())
                .fetch_one(self.db.pool())
                .await
                .map_err(internal_err("failed checking space ownership"))?;

        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    pub(crate) async fn table_slug_exists(
        &self,
        space_id: SpaceId,
        slug: &str,
    ) -> Result<bool, AppError> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM data_tables WHERE space_id = $1 AND slug = $2)",
        )
        .bind(space_id.as_uuid())
        .bind(slug)
        .fetch_one(self.db.pool())
        .await
        .map_err(internal_err("failed checking table slug"))
    }

    pub(crate) async fn touch_table_updated_at(&self, table_id: TableId, org_id: OrgId) {
        let _ =
            sqlx::query("UPDATE data_tables SET updated_at = now() WHERE id = $1 AND org_id = $2")
                .bind(table_id.as_uuid())
                .bind(org_id.as_uuid())
                .execute(self.db.pool())
                .await;
    }

    pub(crate) async fn list_fields(
        &self,
        org_id: OrgId,
        table_id: TableId,
    ) -> Result<Vec<TableFieldView>, AppError> {
        let sql = format!(
            "SELECT {FIELD_COLS} FROM table_fields WHERE table_id = $1 AND org_id = $2 ORDER BY position ASC, created_at ASC"
        );
        let rows = sqlx::query(&sql)
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(internal_err("failed listing table fields"))?;

        rows.iter().map(row_to_field_view).collect()
    }

    pub(crate) async fn get_field(
        &self,
        org_id: OrgId,
        table_id: TableId,
        field_id: FieldId,
    ) -> Result<TableFieldView, AppError> {
        let sql = format!(
            "SELECT {FIELD_COLS} FROM table_fields WHERE id = $1 AND table_id = $2 AND org_id = $3"
        );
        let row = sqlx::query(&sql)
            .bind(field_id.as_uuid())
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(internal_err("failed fetching table field"))?;

        row.as_ref()
            .map(row_to_field_view)
            .transpose()?
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "field '{field_id}' not found in table '{table_id}'"
                ))
            })
    }

    pub(crate) async fn create_field(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        table_id: TableId,
        params: &NewFieldParams,
    ) -> Result<TableFieldView, AppError> {
        insert_field_row(self.db.pool(), org_id, space_id, table_id, params).await
    }

    pub(crate) async fn update_field(
        &self,
        org_id: OrgId,
        table_id: TableId,
        field_id: FieldId,
        params: &UpdateFieldParams,
    ) -> Result<TableFieldView, AppError> {
        let sql = format!(
            "UPDATE table_fields \
             SET name = $1, field_type = $2, required = $3, options_json = $4, position = $5, width_px = $6 \
             WHERE id = $7 AND table_id = $8 AND org_id = $9 RETURNING {FIELD_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(&params.name)
            .bind(params.field_type.as_str())
            .bind(params.required)
            .bind(&params.options_json)
            .bind(params.position)
            .bind(params.width_px)
            .bind(field_id.as_uuid())
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(internal_err("failed updating table field"))?;

        row.as_ref()
            .map(row_to_field_view)
            .transpose()?
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "field '{field_id}' not found in table '{table_id}'"
                ))
            })
    }

    pub(crate) async fn delete_field(
        &self,
        org_id: OrgId,
        table_id: TableId,
        field_id: FieldId,
    ) -> Result<(), AppError> {
        let result =
            sqlx::query("DELETE FROM table_fields WHERE id = $1 AND table_id = $2 AND org_id = $3")
                .bind(field_id.as_uuid())
                .bind(table_id.as_uuid())
                .bind(org_id.as_uuid())
                .execute(self.db.pool())
                .await
                .map_err(internal_err("failed deleting table field"))?;

        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "field '{field_id}' not found in table '{table_id}'"
            )));
        }
        Ok(())
    }

    pub(crate) async fn query_records(
        &self,
        org_id: OrgId,
        table_id: TableId,
        query: &ValidatedRecordQuery,
    ) -> Result<QueryRecordsResponse, AppError> {
        let mut count_qb = QueryBuilder::<Postgres>::new(
            "SELECT COUNT(*)::BIGINT FROM table_records WHERE table_id = ",
        );
        count_qb.push_bind(table_id.as_uuid());
        count_qb.push(" AND org_id = ");
        count_qb.push_bind(org_id.as_uuid());
        push_record_filters(&mut count_qb, query);

        let total: i64 = count_qb
            .build_query_scalar()
            .fetch_one(self.db.pool())
            .await
            .map_err(internal_err("failed counting table records"))?;

        let mut select_qb = QueryBuilder::<Postgres>::new(format!(
            "SELECT {RECORD_COLS} FROM table_records WHERE table_id = "
        ));
        select_qb.push_bind(table_id.as_uuid());
        select_qb.push(" AND org_id = ");
        select_qb.push_bind(org_id.as_uuid());
        push_record_filters(&mut select_qb, query);
        push_record_sort(&mut select_qb, query);
        select_qb.push(" LIMIT ");
        select_qb.push_bind(query.limit);
        select_qb.push(" OFFSET ");
        select_qb.push_bind(query.offset);

        let rows = select_qb
            .build()
            .fetch_all(self.db.pool())
            .await
            .map_err(internal_err("failed querying table records"))?;

        let records = rows
            .iter()
            .map(row_to_record_view)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(QueryRecordsResponse { records, total })
    }

    pub(crate) async fn create_record(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        table_id: TableId,
        user_id: UserId,
        data_json: &Value,
        body_markdown: &str,
    ) -> Result<TableRecordView, AppError> {
        let sql = format!(
            "INSERT INTO table_records (table_id, org_id, space_id, data_json, body_markdown, created_by, updated_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING {RECORD_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(data_json)
            .bind(body_markdown)
            .bind(user_id.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(internal_err("failed creating table record"))?;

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

    pub(crate) async fn update_record(
        &self,
        org_id: OrgId,
        table_id: TableId,
        record_id: RecordId,
        user_id: UserId,
        data_json: &Value,
        body_markdown: &str,
    ) -> Result<TableRecordView, AppError> {
        let sql = format!(
            "UPDATE table_records SET data_json = $1, body_markdown = $2, updated_by = $3, updated_at = now() \
             WHERE id = $4 AND table_id = $5 AND org_id = $6 RETURNING {RECORD_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(data_json)
            .bind(body_markdown)
            .bind(user_id.as_uuid())
            .bind(record_id.as_uuid())
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(internal_err("failed updating table record"))?;

        row.as_ref()
            .map(row_to_record_view)
            .transpose()?
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "record '{record_id}' not found in table '{table_id}'"
                ))
            })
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

        let mut inserted: i64 = 0;
        for row_json in validated_rows {
            sqlx::query(
                "INSERT INTO table_records (table_id, org_id, space_id, data_json, created_by, updated_by) \
                 VALUES ($1, $2, $3, $4, $5, $5)",
            )
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(row_json)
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
        table_id: TableId,
        ids: &[Uuid],
    ) -> Result<Vec<TableRecordView>, AppError> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let sql = format!(
            "SELECT {RECORD_COLS} FROM table_records WHERE table_id = $1 AND org_id = $2 AND id = ANY($3)"
        );
        let rows = sqlx::query(&sql)
            .bind(table_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(ids)
            .fetch_all(self.db.pool())
            .await
            .map_err(internal_err("failed fetching linked table records"))?;

        rows.iter().map(row_to_record_view).collect()
    }
}

async fn insert_field_row<'e, E>(
    executor: E,
    org_id: OrgId,
    space_id: SpaceId,
    table_id: TableId,
    params: &NewFieldParams,
) -> Result<TableFieldView, AppError>
where
    E: Executor<'e, Database = Postgres>,
{
    let sql = format!(
        "INSERT INTO table_fields (table_id, org_id, space_id, key, name, field_type, required, options_json, position, width_px) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING {FIELD_COLS}"
    );
    let row = sqlx::query(&sql)
        .bind(table_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(&params.key)
        .bind(&params.name)
        .bind(params.field_type.as_str())
        .bind(params.required)
        .bind(&params.options_json)
        .bind(params.position)
        .bind(params.width_px)
        .fetch_one(executor)
        .await
        .map_err(map_pg_write_error("failed creating table field"))?;

    row_to_field_view(&row)
}

fn push_record_filters(qb: &mut QueryBuilder<'_, Postgres>, query: &ValidatedRecordQuery) {
    if let Some(ref q) = query.search_q {
        qb.push(" AND (data_json::text ILIKE '%' || ");
        qb.push_bind(q.clone());
        qb.push(" || '%' OR body_markdown ILIKE '%' || ");
        qb.push_bind(q.clone());
        qb.push(" || '%')");
    }
    if let Some((ref f_key, ref f_val)) = query.filter_pair {
        qb.push(" AND (data_json ->> ");
        qb.push_bind(f_key.clone());
        qb.push(") = ");
        qb.push_bind(f_val.clone());
    }
}

fn push_record_sort(qb: &mut QueryBuilder<'_, Postgres>, query: &ValidatedRecordQuery) {
    match &query.sort_spec {
        SortSpec::CreatedAt => {
            qb.push(" ORDER BY created_at ");
            qb.push(query.sort_dir_sql);
            qb.push(", id ASC");
        }
        SortSpec::UpdatedAt => {
            qb.push(" ORDER BY updated_at ");
            qb.push(query.sort_dir_sql);
            qb.push(", id ASC");
        }
        SortSpec::FieldText(key) => {
            qb.push(" ORDER BY (data_json ->> ");
            qb.push_bind(key.clone());
            qb.push(") ");
            qb.push(query.sort_dir_sql);
            qb.push(" NULLS LAST, created_at DESC, id ASC");
        }
        SortSpec::FieldNumber(key) => {
            qb.push(" ORDER BY (CASE WHEN (data_json ->> ");
            qb.push_bind(key.clone());
            qb.push(") ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (data_json ->> ");
            qb.push_bind(key.clone());
            qb.push(")::double precision END) ");
            qb.push(query.sort_dir_sql);
            qb.push(" NULLS LAST, created_at DESC, id ASC");
        }
    }
}

fn internal_err(context: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("{context}: {err}"))
}

fn map_pg_write_error(context: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| {
        if let sqlx::Error::Database(db_err) = &err
            && db_err.code().as_deref() == Some("23505")
        {
            return AppError::Conflict(format!("{context}: duplicate unique value"));
        }
        AppError::Internal(format!("{context}: {err}"))
    }
}

fn get_col<'r, T>(row: &'r PgRow, col: &str, ctx: &str) -> Result<T, AppError>
where
    T: sqlx::Decode<'r, Postgres> + sqlx::Type<Postgres>,
{
    row.try_get(col)
        .map_err(|err| AppError::Internal(format!("invalid {ctx}.{col}: {err}")))
}

fn row_to_table_summary(row: &PgRow) -> Result<TableSummary, AppError> {
    let record_count: i64 = get_col(row, "record_count", "data_tables")?;
    let field_count: i64 = get_col(row, "field_count", "data_tables")?;
    row_to_table_summary_with_counts(row, record_count, field_count)
}

fn row_to_table_summary_with_counts(
    row: &PgRow,
    record_count: i64,
    field_count: i64,
) -> Result<TableSummary, AppError> {
    let views_raw: Value = get_col(row, "views_json", "data_tables")?;
    let views: Vec<TableViewConfig> = match &views_raw {
        Value::Array(items) => items
            .iter()
            .filter_map(|item| serde_json::from_value::<TableViewConfig>(item.clone()).ok())
            .collect(),
        _ => Vec::new(),
    };
    Ok(TableSummary {
        id: TableId::from_uuid(get_col(row, "id", "data_tables")?),
        org_id: OrgId::from_uuid(get_col(row, "org_id", "data_tables")?),
        space_id: SpaceId::from_uuid(get_col(row, "space_id", "data_tables")?),
        slug: get_col(row, "slug", "data_tables")?,
        name: get_col(row, "name", "data_tables")?,
        description: get_col(row, "description", "data_tables")?,
        icon: get_col(row, "icon", "data_tables")?,
        views,
        views_json: views_raw,
        record_count,
        field_count,
        created_by: get_col::<Option<Uuid>>(row, "created_by", "data_tables")?
            .map(UserId::from_uuid),
        created_at: get_col::<DateTime<Utc>>(row, "created_at", "data_tables")?,
        updated_at: get_col::<DateTime<Utc>>(row, "updated_at", "data_tables")?,
    })
}

fn row_to_field_view(row: &PgRow) -> Result<TableFieldView, AppError> {
    let field_type_raw: String = get_col(row, "field_type", "table_fields")?;
    Ok(TableFieldView {
        id: FieldId::from_uuid(get_col(row, "id", "table_fields")?),
        table_id: TableId::from_uuid(get_col(row, "table_id", "table_fields")?),
        org_id: OrgId::from_uuid(get_col(row, "org_id", "table_fields")?),
        space_id: SpaceId::from_uuid(get_col(row, "space_id", "table_fields")?),
        key: get_col(row, "key", "table_fields")?,
        name: get_col(row, "name", "table_fields")?,
        field_type: field_type_raw.parse()?,
        required: get_col(row, "required", "table_fields")?,
        options_json: get_col(row, "options_json", "table_fields")?,
        position: get_col(row, "position", "table_fields")?,
        width_px: get_col(row, "width_px", "table_fields")?,
        created_at: get_col::<DateTime<Utc>>(row, "created_at", "table_fields")?,
    })
}

fn row_to_record_view(row: &PgRow) -> Result<TableRecordView, AppError> {
    Ok(TableRecordView {
        id: RecordId::from_uuid(get_col(row, "id", "table_records")?),
        table_id: TableId::from_uuid(get_col(row, "table_id", "table_records")?),
        space_id: SpaceId::from_uuid(get_col(row, "space_id", "table_records")?),
        data: get_col(row, "data_json", "table_records")?,
        body_markdown: get_col(row, "body_markdown", "table_records")?,
        created_by: get_col::<Option<Uuid>>(row, "created_by", "table_records")?
            .map(UserId::from_uuid),
        updated_by: get_col::<Option<Uuid>>(row, "updated_by", "table_records")?
            .map(UserId::from_uuid),
        created_at: get_col::<DateTime<Utc>>(row, "created_at", "table_records")?,
        updated_at: get_col::<DateTime<Utc>>(row, "updated_at", "table_records")?,
    })
}
