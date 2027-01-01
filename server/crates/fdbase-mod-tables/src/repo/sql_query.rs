//! Parameterized PostgreSQL 17 SQL query compiler for record listing, recursive `FilterGroup`,
//! and multi-level `SortRule` queries.

use std::collections::HashMap;

use fdbase_proto::dto::tables::{QueryRecordsResponse, TableFieldView};
use fdbase_proto::{AppError, FieldType, OrgId, TableId};
use serde_json::Value;
use sqlx::{Postgres, QueryBuilder};

use crate::aggregate::PG_NUMERIC_REGEX;
use crate::domain::{SortSpec, ValidatedRecordQuery};
use crate::fields::StrongFieldType;
use crate::query_eval::{
    FilterCondition, FilterGroup, FilterLogicOp, FilterNode, FilterOperator, MAX_FILTER_DEPTH,
    SortDir, SortRule,
};

use super::{RECORD_COLS, TablesRepo, internal_err, row_to_record_view};

impl TablesRepo {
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
        Ok(QueryRecordsResponse {
            records,
            total,
            truncated: false,
        })
    }

    // reason: SQL view query compilation requires explicit tenant, schema, filter, sort, and page parameters
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn query_records_with_view_sql(
        &self,
        org_id: OrgId,
        table_id: TableId,
        fields: &[TableFieldView],
        search_q: Option<&str>,
        filter_group: Option<&FilterGroup>,
        sorts: &[SortRule],
        limit: i64,
        offset: i64,
    ) -> Result<QueryRecordsResponse, AppError> {
        let fields_by_key: HashMap<&str, &TableFieldView> =
            fields.iter().map(|f| (f.key.as_str(), f)).collect();

        let mut count_qb = QueryBuilder::<Postgres>::new(
            "SELECT COUNT(*)::BIGINT FROM table_records WHERE table_id = ",
        );
        count_qb.push_bind(table_id.as_uuid());
        count_qb.push(" AND org_id = ");
        count_qb.push_bind(org_id.as_uuid());
        push_view_search_and_filter(&mut count_qb, search_q, filter_group, &fields_by_key);

        let total: i64 = count_qb
            .build_query_scalar()
            .fetch_one(self.db.pool())
            .await
            .map_err(internal_err("failed counting filtered table records"))?;

        let mut select_qb = QueryBuilder::<Postgres>::new(format!(
            "SELECT {RECORD_COLS} FROM table_records WHERE table_id = "
        ));
        select_qb.push_bind(table_id.as_uuid());
        select_qb.push(" AND org_id = ");
        select_qb.push_bind(org_id.as_uuid());
        push_view_search_and_filter(&mut select_qb, search_q, filter_group, &fields_by_key);
        push_view_sorts(&mut select_qb, sorts, &fields_by_key);
        select_qb.push(" LIMIT ");
        select_qb.push_bind(limit);
        select_qb.push(" OFFSET ");
        select_qb.push_bind(offset);

        let rows = select_qb
            .build()
            .fetch_all(self.db.pool())
            .await
            .map_err(internal_err("failed querying filtered table records"))?;

        let records = rows
            .iter()
            .map(row_to_record_view)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(QueryRecordsResponse {
            records,
            total,
            truncated: false,
        })
    }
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
        SortSpec::RowSeq => {
            qb.push(" ORDER BY row_seq ");
            qb.push(query.sort_dir_sql);
            qb.push(" NULLS LAST, id ASC");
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
            qb.push(format!(") ~ '{PG_NUMERIC_REGEX}' THEN (data_json ->> "));
            qb.push_bind(key.clone());
            qb.push(")::double precision END) ");
            qb.push(query.sort_dir_sql);
            qb.push(" NULLS LAST, created_at DESC, id ASC");
        }
    }
}

fn push_view_search_and_filter(
    qb: &mut QueryBuilder<'_, Postgres>,
    search_q: Option<&str>,
    filter_group: Option<&FilterGroup>,
    fields_by_key: &HashMap<&str, &TableFieldView>,
) {
    if let Some(q) = search_q {
        qb.push(" AND (strpos(lower(data_json::text), lower(");
        qb.push_bind(q.to_string());
        qb.push(")) > 0 OR strpos(lower(body_markdown), lower(");
        qb.push_bind(q.to_string());
        qb.push(")) > 0)");
    }
    if let Some(group) = filter_group
        && !group.conditions.is_empty()
    {
        qb.push(" AND ");
        push_sql_filter_group(qb, group, fields_by_key, 0);
    }
}

fn push_sql_filter_group(
    qb: &mut QueryBuilder<'_, Postgres>,
    group: &FilterGroup,
    fields_by_key: &HashMap<&str, &TableFieldView>,
    depth: usize,
) {
    if depth > MAX_FILTER_DEPTH || group.conditions.is_empty() {
        qb.push("TRUE");
        return;
    }
    let joiner = match group.op {
        FilterLogicOp::And => " AND ",
        FilterLogicOp::Or => " OR ",
    };
    qb.push("(");
    for (idx, node) in group.conditions.iter().enumerate() {
        if idx > 0 {
            qb.push(joiner);
        }
        match node {
            FilterNode::Group(sub) => push_sql_filter_group(qb, sub, fields_by_key, depth + 1),
            FilterNode::Condition(cond) => push_sql_filter_condition(qb, cond, fields_by_key),
        }
    }
    qb.push(")");
}

fn push_sql_filter_condition(
    qb: &mut QueryBuilder<'_, Postgres>,
    cond: &FilterCondition,
    fields_by_key: &HashMap<&str, &TableFieldView>,
) {
    let key = cond.field.trim();
    if let Some(sys_expr) = system_field_sql_text_expr(key) {
        push_sql_system_condition(qb, sys_expr, cond);
        return;
    }

    let field_opt = fields_by_key.get(key).copied();
    if let Some(f) = field_opt {
        match StrongFieldType::from_field(f) {
            StrongFieldType::CreatedTime => {
                push_sql_system_condition(
                    qb,
                    "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')",
                    cond,
                );
                return;
            }
            StrongFieldType::UpdatedTime => {
                push_sql_system_condition(
                    qb,
                    "to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')",
                    cond,
                );
                return;
            }
            StrongFieldType::AutoNumber => {
                push_sql_system_condition(qb, "COALESCE(row_seq::text, '')", cond);
                return;
            }
            _ => {}
        }
    }
    let is_number_field = field_opt.is_some_and(|f| {
        StrongFieldType::from_field(f).is_numeric() || f.field_type == FieldType::Number
    });

    match cond.op {
        FilterOperator::IsEmpty => push_sql_is_empty(qb, key),
        FilterOperator::IsNotEmpty => {
            qb.push("(NOT ");
            push_sql_is_empty(qb, key);
            qb.push(")");
        }
        FilterOperator::Eq => {
            let target = cond.value.as_ref().unwrap_or(&Value::Null);
            push_sql_eq(qb, key, is_number_field, target);
        }
        FilterOperator::Neq => {
            let target = cond.value.as_ref().unwrap_or(&Value::Null);
            qb.push("(NOT COALESCE(");
            push_sql_eq(qb, key, is_number_field, target);
            qb.push(", FALSE))");
        }
        FilterOperator::Contains => {
            let Some(target) = cond.value.as_ref() else {
                qb.push("FALSE");
                return;
            };
            push_sql_contains(qb, key, target);
        }
        FilterOperator::NotContains => {
            let Some(target) = cond.value.as_ref() else {
                qb.push("TRUE");
                return;
            };
            qb.push("(NOT COALESCE(");
            push_sql_contains(qb, key, target);
            qb.push(", FALSE))");
        }
        FilterOperator::Gt | FilterOperator::Gte | FilterOperator::Lt | FilterOperator::Lte => {
            let op_sym = match cond.op {
                FilterOperator::Gt => ">",
                FilterOperator::Gte => ">=",
                FilterOperator::Lt => "<",
                FilterOperator::Lte => "<=",
                _ => "=",
            };
            push_sql_ordered_cmp(qb, key, is_number_field, op_sym, cond.value.as_ref());
        }
        FilterOperator::In => {
            push_sql_in(qb, key, is_number_field, cond.value.as_ref());
        }
    }
}

fn system_field_sql_text_expr(key: &str) -> Option<&'static str> {
    match key {
        "id" => Some("id::text"),
        "created_at" => {
            Some("to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')")
        }
        "updated_at" => {
            Some("to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')")
        }
        "body_markdown" => Some("body_markdown"),
        _ => None,
    }
}

fn push_sql_system_condition(
    qb: &mut QueryBuilder<'_, Postgres>,
    expr: &str,
    cond: &FilterCondition,
) {
    match cond.op {
        FilterOperator::IsEmpty => {
            qb.push(format!("(btrim(COALESCE({expr}, '')) = '')"));
        }
        FilterOperator::IsNotEmpty => {
            qb.push(format!("(btrim(COALESCE({expr}, '')) != '')"));
        }
        FilterOperator::Eq => {
            let target = cond.value.as_ref().unwrap_or(&Value::Null);
            if target.is_null() {
                qb.push("FALSE");
            } else {
                qb.push(format!("({expr} = "));
                qb.push_bind(json_scalar_to_text(target));
                qb.push(")");
            }
        }
        FilterOperator::Neq => {
            let target = cond.value.as_ref().unwrap_or(&Value::Null);
            if target.is_null() {
                qb.push("TRUE");
            } else {
                qb.push(format!("({expr} != "));
                qb.push_bind(json_scalar_to_text(target));
                qb.push(")");
            }
        }
        FilterOperator::Contains => {
            let Some(target) = cond.value.as_ref() else {
                qb.push("FALSE");
                return;
            };
            qb.push(format!("(strpos(lower({expr}), lower("));
            qb.push_bind(json_scalar_to_text(target));
            qb.push(")) > 0)");
        }
        FilterOperator::NotContains => {
            let Some(target) = cond.value.as_ref() else {
                qb.push("TRUE");
                return;
            };
            qb.push(format!("(strpos(lower({expr}), lower("));
            qb.push_bind(json_scalar_to_text(target));
            qb.push(")) = 0)");
        }
        FilterOperator::Gt | FilterOperator::Gte | FilterOperator::Lt | FilterOperator::Lte => {
            let Some(target) = cond.value.as_ref().filter(|v| !v.is_null()) else {
                qb.push("FALSE");
                return;
            };
            let op_sym = match cond.op {
                FilterOperator::Gt => ">",
                FilterOperator::Gte => ">=",
                FilterOperator::Lt => "<",
                FilterOperator::Lte => "<=",
                _ => "=",
            };
            qb.push(format!("({expr} {op_sym} "));
            qb.push_bind(json_scalar_to_text(target));
            qb.push(")");
        }
        FilterOperator::In => {
            let Some(target) = cond.value.as_ref() else {
                qb.push("FALSE");
                return;
            };
            let items: Vec<String> = match target {
                Value::Array(arr) => arr
                    .iter()
                    .filter(|v| !v.is_null())
                    .map(json_scalar_to_text)
                    .collect(),
                other if !other.is_null() => vec![json_scalar_to_text(other)],
                _ => Vec::new(),
            };
            if items.is_empty() {
                qb.push("FALSE");
            } else {
                qb.push(format!("({expr} = ANY("));
                qb.push_bind(items);
                qb.push("))");
            }
        }
    }
}

fn push_sql_is_empty(qb: &mut QueryBuilder<'_, Postgres>, key: &str) {
    qb.push("(NOT (data_json ? ");
    qb.push_bind(key.to_string());
    qb.push(") OR jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'null' OR (jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'string' AND btrim(data_json ->> ");
    qb.push_bind(key.to_string());
    qb.push(") = '') OR (jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'array' AND jsonb_array_length(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 0) OR (jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'object' AND (data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(" = '{}'::jsonb OR ((data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") ? 'start' AND btrim(COALESCE(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(" ->> 'start', '')) = ''))))");
}

fn push_sql_numeric_expr(qb: &mut QueryBuilder<'_, Postgres>, key: &str) {
    qb.push("(CASE WHEN (data_json ->> ");
    qb.push_bind(key.to_string());
    qb.push(format!(") ~ '{PG_NUMERIC_REGEX}' THEN (data_json ->> "));
    qb.push_bind(key.to_string());
    qb.push(")::double precision END)");
}

fn push_sql_scalar_or_obj_text_expr(qb: &mut QueryBuilder<'_, Postgres>, key: &str) {
    qb.push("(CASE WHEN jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'object' THEN COALESCE(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(" ->> 'start', data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(" ->> 'id', data_json ->> ");
    qb.push_bind(key.to_string());
    qb.push(") ELSE data_json ->> ");
    qb.push_bind(key.to_string());
    qb.push(" END)");
}

fn push_sql_eq(
    qb: &mut QueryBuilder<'_, Postgres>,
    key: &str,
    is_number_field: bool,
    target: &Value,
) {
    match target {
        Value::Null => {
            qb.push("(NOT (data_json ? ");
            qb.push_bind(key.to_string());
            qb.push(") OR jsonb_typeof(data_json -> ");
            qb.push_bind(key.to_string());
            qb.push(") = 'null')");
        }
        Value::Number(n) => {
            if let Some(num) = n.as_f64().filter(|x| x.is_finite()) {
                qb.push("(");
                push_sql_numeric_expr(qb, key);
                qb.push(" = ");
                qb.push_bind(num);
                qb.push(")");
            } else {
                qb.push("FALSE");
            }
        }
        Value::Bool(b) => {
            qb.push("(jsonb_typeof(data_json -> ");
            qb.push_bind(key.to_string());
            qb.push(") = 'boolean' AND (data_json ->> ");
            qb.push_bind(key.to_string());
            qb.push(")::boolean = ");
            qb.push_bind(*b);
            qb.push(")");
        }
        Value::String(s) => {
            if is_number_field
                && let Ok(num) = s.trim().parse::<f64>()
                && num.is_finite()
            {
                qb.push("(");
                push_sql_numeric_expr(qb, key);
                qb.push(" = ");
                qb.push_bind(num);
                qb.push(")");
                return;
            }
            qb.push("(");
            push_sql_scalar_or_obj_text_expr(qb, key);
            qb.push(" = ");
            qb.push_bind(s.clone());
            qb.push(")");
        }
        Value::Array(_) | Value::Object(_) => {
            qb.push("((data_json -> ");
            qb.push_bind(key.to_string());
            qb.push(") = ");
            qb.push_bind(target.clone());
            qb.push("::jsonb)");
        }
    }
}

fn push_sql_contains(qb: &mut QueryBuilder<'_, Postgres>, key: &str, target: &Value) {
    let needle = json_scalar_to_text(target);
    qb.push("((jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'string' AND strpos(lower(data_json ->> ");
    qb.push_bind(key.to_string());
    qb.push("), lower(");
    qb.push_bind(needle.clone());
    qb.push(")) > 0) OR (jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") elem WHERE lower(CASE WHEN jsonb_typeof(elem) = 'object' THEN COALESCE(elem ->> 'start', elem ->> 'id', elem #>> '{}') ELSE elem #>> '{}' END) = lower(");
    qb.push_bind(needle.clone());
    qb.push(") OR elem = ");
    qb.push_bind(target.clone());
    qb.push("::jsonb)) OR (jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'object' AND EXISTS (SELECT 1 FROM jsonb_each_text(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") kv WHERE strpos(lower(kv.value), lower(");
    qb.push_bind(needle);
    qb.push(")) > 0)))");
}

fn push_sql_ordered_cmp(
    qb: &mut QueryBuilder<'_, Postgres>,
    key: &str,
    is_number_field: bool,
    op_sym: &str,
    target_opt: Option<&Value>,
) {
    let Some(target) = target_opt.filter(|v| !v.is_null()) else {
        qb.push("FALSE");
        return;
    };

    let target_num = match target {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        Value::String(s) if is_number_field => {
            s.trim().parse::<f64>().ok().filter(|x| x.is_finite())
        }
        _ => None,
    };

    if let Some(num) = target_num {
        qb.push("(");
        push_sql_numeric_expr(qb, key);
        qb.push(format!(" {op_sym} "));
        qb.push_bind(num);
        qb.push(")");
        return;
    }

    let rhs = match target {
        Value::String(s) => s.clone(),
        Value::Object(map) => map
            .get("start")
            .or_else(|| map.get("name"))
            .or_else(|| map.get("id"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| target.to_string()),
        other => json_scalar_to_text(other),
    };

    qb.push("((CASE WHEN jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'object' THEN COALESCE(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(" ->> 'start', data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(" ->> 'name', data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(" ->> 'id') WHEN jsonb_typeof(data_json -> ");
    qb.push_bind(key.to_string());
    qb.push(") = 'string' THEN data_json ->> ");
    qb.push_bind(key.to_string());
    qb.push(format!(" END) {op_sym} "));
    qb.push_bind(rhs);
    qb.push(")");
}

fn push_sql_in(
    qb: &mut QueryBuilder<'_, Postgres>,
    key: &str,
    is_number_field: bool,
    target_opt: Option<&Value>,
) {
    let Some(target) = target_opt else {
        qb.push("FALSE");
        return;
    };
    let Some(items) = target.as_array() else {
        push_sql_eq(qb, key, is_number_field, target);
        return;
    };
    if items.is_empty() {
        qb.push("FALSE");
        return;
    }

    let mut has_null = false;
    let mut text_items: Vec<String> = Vec::new();
    let mut num_items: Vec<f64> = Vec::new();

    for item in items {
        match item {
            Value::Null => has_null = true,
            Value::Number(n) => {
                if let Some(num) = n.as_f64().filter(|x| x.is_finite()) {
                    num_items.push(num);
                }
                text_items.push(n.to_string());
            }
            Value::String(s) => {
                if is_number_field
                    && let Ok(num) = s.trim().parse::<f64>()
                    && num.is_finite()
                {
                    num_items.push(num);
                }
                text_items.push(s.clone());
            }
            Value::Bool(b) => text_items.push(b.to_string()),
            Value::Object(map) => {
                if let Some(s) = map
                    .get("start")
                    .or_else(|| map.get("id"))
                    .and_then(Value::as_str)
                {
                    text_items.push(s.to_string());
                } else {
                    text_items.push(item.to_string());
                }
            }
            Value::Array(_) => text_items.push(item.to_string()),
        }
    }

    qb.push("(");
    let mut wrote_clause = false;
    if has_null {
        qb.push("(NOT (data_json ? ");
        qb.push_bind(key.to_string());
        qb.push(") OR jsonb_typeof(data_json -> ");
        qb.push_bind(key.to_string());
        qb.push(") = 'null')");
        wrote_clause = true;
    }
    if !num_items.is_empty() {
        if wrote_clause {
            qb.push(" OR ");
        }
        qb.push("(");
        push_sql_numeric_expr(qb, key);
        qb.push(" = ANY(");
        qb.push_bind(num_items);
        qb.push("))");
        wrote_clause = true;
    }
    if !text_items.is_empty() {
        if wrote_clause {
            qb.push(" OR ");
        }
        qb.push("((jsonb_typeof(data_json -> ");
        qb.push_bind(key.to_string());
        qb.push(") = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(data_json -> ");
        qb.push_bind(key.to_string());
        qb.push(") elem WHERE (CASE WHEN jsonb_typeof(elem) = 'object' THEN COALESCE(elem ->> 'start', elem ->> 'id', elem #>> '{}') ELSE elem #>> '{}' END) = ANY(");
        qb.push_bind(text_items.clone());
        qb.push("))) OR (jsonb_typeof(data_json -> ");
        qb.push_bind(key.to_string());
        qb.push(") != 'array' AND ");
        push_sql_scalar_or_obj_text_expr(qb, key);
        qb.push(" = ANY(");
        qb.push_bind(text_items);
        qb.push(")))");
        wrote_clause = true;
    }
    if !wrote_clause {
        qb.push("FALSE");
    }
    qb.push(")");
}

fn push_view_sorts(
    qb: &mut QueryBuilder<'_, Postgres>,
    sorts: &[SortRule],
    fields_by_key: &HashMap<&str, &TableFieldView>,
) {
    if sorts.is_empty() {
        qb.push(" ORDER BY created_at DESC, id ASC");
        return;
    }
    qb.push(" ORDER BY ");
    for (idx, rule) in sorts.iter().enumerate() {
        if idx > 0 {
            qb.push(", ");
        }
        let dir_sql = match rule.dir {
            SortDir::Asc => "ASC",
            SortDir::Desc => "DESC",
        };
        let key = rule.field.trim();
        match key {
            "created_at" => {
                qb.push(format!("created_at {dir_sql} NULLS LAST"));
            }
            "updated_at" => {
                qb.push(format!("updated_at {dir_sql} NULLS LAST"));
            }
            "id" => {
                qb.push(format!("id {dir_sql} NULLS LAST"));
            }
            "body_markdown" => {
                qb.push(format!("body_markdown {dir_sql} NULLS LAST"));
            }
            "row_seq" => {
                qb.push(format!("row_seq {dir_sql} NULLS LAST"));
            }
            _ => {
                let strong_opt = fields_by_key
                    .get(key)
                    .map(|f| StrongFieldType::from_field(f));
                match strong_opt {
                    Some(StrongFieldType::CreatedTime) => {
                        qb.push(format!("created_at {dir_sql} NULLS LAST"));
                    }
                    Some(StrongFieldType::UpdatedTime) => {
                        qb.push(format!("updated_at {dir_sql} NULLS LAST"));
                    }
                    Some(StrongFieldType::AutoNumber) => {
                        qb.push(format!("row_seq {dir_sql} NULLS LAST"));
                    }
                    Some(st) if st.is_numeric() => {
                        push_sql_numeric_expr(qb, key);
                        qb.push(format!(" {dir_sql} NULLS LAST"));
                    }
                    _ => {
                        let is_num = fields_by_key
                            .get(key)
                            .is_some_and(|f| f.field_type == FieldType::Number);
                        if is_num {
                            push_sql_numeric_expr(qb, key);
                            qb.push(format!(" {dir_sql} NULLS LAST"));
                        } else {
                            qb.push("(CASE WHEN jsonb_typeof(data_json -> ");
                            qb.push_bind(key.to_string());
                            qb.push(") = 'object' THEN COALESCE(data_json -> ");
                            qb.push_bind(key.to_string());
                            qb.push(" ->> 'start', data_json -> ");
                            qb.push_bind(key.to_string());
                            qb.push(" ->> 'name', data_json -> ");
                            qb.push_bind(key.to_string());
                            qb.push(" ->> 'label', data_json -> ");
                            qb.push_bind(key.to_string());
                            qb.push(" ->> 'id', data_json ->> ");
                            qb.push_bind(key.to_string());
                            qb.push(") ELSE data_json ->> ");
                            qb.push_bind(key.to_string());
                            qb.push(format!(" END) {dir_sql} NULLS LAST"));
                        }
                    }
                }
            }
        }
    }
    qb.push(", created_at DESC, id ASC");
}

fn json_scalar_to_text(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(json_scalar_to_text)
            .collect::<Vec<_>>()
            .join(", "),
        Value::Object(_) => val.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{FieldId, OrgId, SpaceId, TableId};
    use serde_json::json;

    use super::*;

    fn mk_field(key: &str, field_type: FieldType, options_json: Value) -> TableFieldView {
        TableFieldView {
            id: FieldId::new(),
            table_id: TableId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            key: key.to_string(),
            name: key.to_string(),
            field_type,
            required: false,
            options_json,
            position: 0,
            width_px: 180,
            created_at: Utc::now(),
        }
    }

    #[test]
    fn sql_view_compiler_handles_recursive_filters_all_operators_and_multilevel_sorts() {
        let fields = [
            mk_field("title", FieldType::Text, json!({})),
            mk_field("status", FieldType::Select, json!({})),
            mk_field("score", FieldType::Number, json!({})),
            mk_field("tags", FieldType::MultiSelect, json!({})),
            mk_field(
                "schedule",
                FieldType::Date,
                json!({ "semantic_type": "date_range" }),
            ),
        ];
        let fields_by_key: HashMap<&str, &TableFieldView> =
            fields.iter().map(|f| (f.key.as_str(), f)).collect();

        let fg = FilterGroup {
            op: FilterLogicOp::And,
            conditions: vec![
                FilterNode::Condition(FilterCondition {
                    field: "status".to_string(),
                    op: FilterOperator::Neq,
                    value: Some(Value::Null),
                }),
                FilterNode::Condition(FilterCondition {
                    field: "tags".to_string(),
                    op: FilterOperator::In,
                    value: Some(json!(["P0", "Backend"])),
                }),
                FilterNode::Group(FilterGroup {
                    op: FilterLogicOp::Or,
                    conditions: vec![
                        FilterNode::Condition(FilterCondition {
                            field: "score".to_string(),
                            op: FilterOperator::Gte,
                            value: Some(json!(1e2)),
                        }),
                        FilterNode::Condition(FilterCondition {
                            field: "title".to_string(),
                            op: FilterOperator::Contains,
                            value: Some(json!("launch")),
                        }),
                        FilterNode::Condition(FilterCondition {
                            field: "schedule".to_string(),
                            op: FilterOperator::IsEmpty,
                            value: None,
                        }),
                    ],
                }),
                FilterNode::Condition(FilterCondition {
                    field: "title".to_string(),
                    op: FilterOperator::NotContains,
                    value: Some(json!("archive")),
                }),
                FilterNode::Condition(FilterCondition {
                    field: "schedule".to_string(),
                    op: FilterOperator::Lte,
                    value: Some(json!("2026-12-31")),
                }),
            ],
        };
        let sorts = vec![
            SortRule {
                field: "score".to_string(),
                dir: SortDir::Desc,
            },
            SortRule {
                field: "schedule".to_string(),
                dir: SortDir::Asc,
            },
        ];

        let mut qb = QueryBuilder::<Postgres>::new(format!(
            "SELECT {RECORD_COLS} FROM table_records WHERE table_id = "
        ));
        qb.push_bind(TableId::new().as_uuid());
        qb.push(" AND org_id = ");
        qb.push_bind(OrgId::new().as_uuid());
        push_view_search_and_filter(&mut qb, Some("needle"), Some(&fg), &fields_by_key);
        push_view_sorts(&mut qb, &sorts, &fields_by_key);
        qb.push(" LIMIT ");
        qb.push_bind(50_i64);
        qb.push(" OFFSET ");
        qb.push_bind(0_i64);

        let sql = qb.sql();
        assert!(
            sql.contains("NOT COALESCE("),
            "missing Neq complement: {sql}"
        );
        assert!(
            sql.contains("strpos(lower("),
            "missing literal strpos search: {sql}"
        );
        assert!(
            sql.contains("[eE][+-]?[0-9]+"),
            "missing scientific regex: {sql}"
        );
        assert!(sql.contains("DESC NULLS LAST"), "missing desc sort: {sql}");
        assert!(sql.contains("ASC NULLS LAST"), "missing asc sort: {sql}");
        assert!(
            sql.contains("LIMIT $"),
            "missing parameterized LIMIT: {sql}"
        );
        assert!(
            sql.contains("OFFSET $"),
            "missing parameterized OFFSET: {sql}"
        );

        let open_parens = sql.bytes().filter(|&b| b == b'(').count();
        let close_parens = sql.bytes().filter(|&b| b == b')').count();
        assert_eq!(open_parens, close_parens, "unbalanced parens in SQL: {sql}");
    }
}
