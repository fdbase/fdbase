//! Multi-dimensional table aggregation (`POST /api/v1/tables/{id}/aggregate`).
//!
//! Enforces strict schema whitelisting against `table_fields` (plus `created_at` / `updated_at`),
//! type-safe numeric/date constraints, hard limit caps, and zero SQL identifier interpolation.

use std::collections::{BTreeMap, HashSet};

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::tables::{
    AggregateFilter, AggregateFilterOp, AggregateGroupBy, AggregateMetric, AggregateMetricOp,
    AggregateSortDir, AggregateTimeBucket, TableAggregateRequest, TableAggregateResponse,
    TableAggregateRow, TableFieldView,
};
use fdbase_proto::{AppError, FieldType, OrgId, TableId};
use serde_json::{Number, Value};
use sqlx::{Postgres, QueryBuilder, Row};

use crate::fields::StrongFieldType;

/// Default group limit when omitted.
pub const DEFAULT_AGGREGATE_LIMIT: i64 = 20;

/// Hard upper bound on returned aggregate groups.
pub const MAX_AGGREGATE_LIMIT: i64 = 100;

const MAX_AGGREGATE_FILTERS: usize = 32;
const MAX_AGGREGATE_METRICS: usize = 16;

/// PostgreSQL regex matching finite JSON numbers including scientific notation (`1e5`, `-2.5E-3`).
pub(crate) const PG_NUMERIC_REGEX: &str = "^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$";

/// Resolved, schema-whitelisted field reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ResolvedField {
    SystemCreatedAt,
    SystemUpdatedAt,
    Custom {
        key: String,
        field_type: FieldType,
        strong_type: StrongFieldType,
    },
}

impl ResolvedField {
    pub(crate) const fn is_date_or_timestamp(&self) -> bool {
        matches!(
            self,
            Self::SystemCreatedAt
                | Self::SystemUpdatedAt
                | Self::Custom {
                    strong_type: StrongFieldType::Date
                        | StrongFieldType::DateRange
                        | StrongFieldType::CreatedTime
                        | StrongFieldType::UpdatedTime,
                    ..
                }
        )
    }

    pub(crate) const fn is_number(&self) -> bool {
        matches!(
            self,
            Self::Custom {
                strong_type: StrongFieldType::Number
                    | StrongFieldType::Currency
                    | StrongFieldType::Progress
                    | StrongFieldType::Rating,
                ..
            }
        )
    }

    const fn is_multi_select(&self) -> bool {
        matches!(
            self,
            Self::Custom {
                strong_type: StrongFieldType::MultiSelect,
                ..
            }
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ValidatedFilter {
    pub(crate) field: ResolvedField,
    pub(crate) op: AggregateFilterOp,
    pub(crate) value: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedGroupBy {
    pub(crate) field: ResolvedField,
    pub(crate) time_bucket: Option<AggregateTimeBucket>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedMetric {
    pub(crate) alias: String,
    pub(crate) op: AggregateMetricOp,
    pub(crate) field: Option<ResolvedField>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ValidatedSortBy {
    Group,
    MetricIndex(usize),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedSort {
    pub(crate) by: ValidatedSortBy,
    pub(crate) dir: AggregateSortDir,
}

/// Fully validated table aggregation query ready for parameterized SQL execution.
#[derive(Debug, Clone, PartialEq)]
pub struct ValidatedAggregateQuery {
    pub(crate) filters: Vec<ValidatedFilter>,
    pub(crate) group_by: Option<ValidatedGroupBy>,
    pub(crate) metrics: Vec<ValidatedMetric>,
    pub(crate) sort: Option<ValidatedSort>,
    pub(crate) limit: i64,
}

impl ValidatedAggregateQuery {
    /// Returns the effective group row limit (clamped to `1..=100`).
    #[must_use]
    pub const fn limit(&self) -> i64 {
        self.limit
    }
}

pub(crate) fn resolve_whitelisted_field(
    fields: &[TableFieldView],
    raw_name: &str,
) -> Result<ResolvedField, AppError> {
    let key = raw_name.trim();
    if key.is_empty() {
        return Err(AppError::BadRequest(
            "aggregate field name must not be empty".into(),
        ));
    }
    match key {
        "created_at" => Ok(ResolvedField::SystemCreatedAt),
        "updated_at" => Ok(ResolvedField::SystemUpdatedAt),
        _ => fields
            .iter()
            .find(|f| f.key == key)
            .map(|f| match StrongFieldType::from_field(f) {
                StrongFieldType::CreatedTime => ResolvedField::SystemCreatedAt,
                StrongFieldType::UpdatedTime => ResolvedField::SystemUpdatedAt,
                strong_type => ResolvedField::Custom {
                    key: f.key.clone(),
                    field_type: f.field_type,
                    strong_type,
                },
            })
            .ok_or_else(|| {
                AppError::BadRequest(format!(
                    "unknown aggregate field '{key}': must be a declared table field or 'created_at'/'updated_at'"
                ))
            }),
    }
}

fn is_valid_metric_alias(alias: &str) -> bool {
    !alias.is_empty()
        && alias.len() <= 64
        && alias != "group"
        && alias
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(crate) fn validate_filters_list(
    fields: &[TableFieldView],
    filters: Vec<AggregateFilter>,
) -> Result<Vec<ValidatedFilter>, AppError> {
    if filters.len() > MAX_AGGREGATE_FILTERS {
        return Err(AppError::BadRequest(format!(
            "aggregate supports at most {MAX_AGGREGATE_FILTERS} filters"
        )));
    }
    let mut validated_filters = Vec::with_capacity(filters.len());
    for AggregateFilter { field, op, value } in filters {
        let resolved = resolve_whitelisted_field(fields, &field)?;
        if matches!(
            op,
            AggregateFilterOp::Gt
                | AggregateFilterOp::Gte
                | AggregateFilterOp::Lt
                | AggregateFilterOp::Lte
        ) && value.is_null()
        {
            return Err(AppError::BadRequest(format!(
                "comparison operator requires a non-null value for field '{field}'"
            )));
        }
        if op == AggregateFilterOp::Contains && !value.is_string() {
            return Err(AppError::BadRequest(format!(
                "'contains' filter requires a string value for field '{field}'"
            )));
        }
        validated_filters.push(ValidatedFilter {
            field: resolved,
            op,
            value,
        });
    }
    Ok(validated_filters)
}

/// Validates a [`TableAggregateRequest`] against the table's declared `table_fields`.
pub fn validate_aggregate_request(
    fields: &[TableFieldView],
    req: TableAggregateRequest,
) -> Result<ValidatedAggregateQuery, AppError> {
    let validated_filters = validate_filters_list(fields, req.filters)?;

    let validated_group_by = match req.group_by {
        Some(AggregateGroupBy { field, time_bucket }) => {
            let resolved = resolve_whitelisted_field(fields, &field)?;
            if time_bucket.is_some() && !resolved.is_date_or_timestamp() {
                return Err(AppError::BadRequest(format!(
                    "time_bucket is only allowed on date or system timestamp fields (got '{field}')"
                )));
            }
            Some(ValidatedGroupBy {
                field: resolved,
                time_bucket,
            })
        }
        None => None,
    };

    let raw_metrics = if req.metrics.is_empty() {
        vec![AggregateMetric {
            alias: "count".to_string(),
            op: AggregateMetricOp::Count,
            field: None,
        }]
    } else {
        req.metrics
    };

    if raw_metrics.len() > MAX_AGGREGATE_METRICS {
        return Err(AppError::BadRequest(format!(
            "aggregate supports at most {MAX_AGGREGATE_METRICS} metrics"
        )));
    }

    let mut seen_aliases = HashSet::with_capacity(raw_metrics.len());
    let mut validated_metrics = Vec::with_capacity(raw_metrics.len());
    for AggregateMetric { alias, op, field } in raw_metrics {
        let trimmed_alias = alias.trim().to_string();
        if !is_valid_metric_alias(&trimmed_alias) {
            return Err(AppError::BadRequest(format!(
                "invalid metric alias '{alias}': must match ^[a-zA-Z0-9_-]{{1,64}}$ and not be 'group'"
            )));
        }
        if !seen_aliases.insert(trimmed_alias.clone()) {
            return Err(AppError::BadRequest(format!(
                "duplicate metric alias '{trimmed_alias}'"
            )));
        }

        let resolved_field = match op {
            AggregateMetricOp::Count => match field {
                Some(ref raw) if !raw.trim().is_empty() => {
                    Some(resolve_whitelisted_field(fields, raw)?)
                }
                _ => None,
            },
            AggregateMetricOp::Sum
            | AggregateMetricOp::Avg
            | AggregateMetricOp::Min
            | AggregateMetricOp::Max => {
                let raw = field.as_deref().ok_or_else(|| {
                    AppError::BadRequest(format!(
                        "metric '{trimmed_alias}' requires a numeric 'field'"
                    ))
                })?;
                let resolved = resolve_whitelisted_field(fields, raw)?;
                if !resolved.is_number() {
                    return Err(AppError::BadRequest(format!(
                        "metric '{trimmed_alias}' only supports numeric fields (field '{raw}' is not a number)"
                    )));
                }
                Some(resolved)
            }
        };

        validated_metrics.push(ValidatedMetric {
            alias: trimmed_alias,
            op,
            field: resolved_field,
        });
    }

    let validated_sort = match req.sort {
        Some(sort) => {
            let by_trimmed = sort.by.trim();
            let by = if by_trimmed == "group" {
                ValidatedSortBy::Group
            } else if let Some(idx) = validated_metrics.iter().position(|m| m.alias == by_trimmed) {
                ValidatedSortBy::MetricIndex(idx)
            } else {
                return Err(AppError::BadRequest(format!(
                    "invalid sort.by '{by_trimmed}': must be 'group' or a declared metric alias"
                )));
            };
            Some(ValidatedSort {
                by,
                dir: sort.dir.unwrap_or_default(),
            })
        }
        None => None,
    };

    let limit = match req.limit {
        Some(n) if n <= 0 => {
            return Err(AppError::BadRequest(
                "aggregate limit must be greater than 0".into(),
            ));
        }
        Some(n) => n.min(MAX_AGGREGATE_LIMIT),
        None => DEFAULT_AGGREGATE_LIMIT,
    };

    Ok(ValidatedAggregateQuery {
        filters: validated_filters,
        group_by: validated_group_by,
        metrics: validated_metrics,
        sort: validated_sort,
        limit,
    })
}

/// Builds the parameterized PostgreSQL aggregate query for `table_records`.
///
/// Uses positional `GROUP BY 1` so custom-field `data_json ->> $N` expressions are bound only
/// once in the `SELECT` list (preventing PG17 from rejecting distinct `$1` vs `$N` parameters).
fn build_aggregate_query_builder<'a>(
    org_id: OrgId,
    table_id: TableId,
    query: &'a ValidatedAggregateQuery,
) -> QueryBuilder<'a, Postgres> {
    let mut qb = QueryBuilder::<Postgres>::new("SELECT ");

    // 1. Group column (`grp`) — unnest multi_select arrays into one bucket per tag.
    let multi_select_group_key = query.group_by.as_ref().and_then(|gb| {
        if gb.time_bucket.is_none() && gb.field.is_multi_select() {
            if let ResolvedField::Custom { key, .. } = &gb.field {
                return Some(key.clone());
            }
        }
        None
    });

    if multi_select_group_key.is_some() {
        qb.push("COALESCE(__ms_tag.tag, '') AS grp");
    } else if let Some(ref gb) = query.group_by {
        push_group_expr(&mut qb, gb);
        qb.push(" AS grp");
    } else {
        qb.push("'all'::text AS grp");
    }

    // 2. Metric columns (`m_0`, `m_1`, ... — fixed safe positional SQL aliases)
    for (idx, metric) in query.metrics.iter().enumerate() {
        qb.push(", ");
        push_metric_expr(&mut qb, metric);
        qb.push(format!(" AS m_{idx}"));
    }

    // 3. Total group count window column
    qb.push(", COUNT(*) OVER()::BIGINT AS __total_groups");

    // 4. FROM + optional multi_select lateral unnest + tenant/table isolation + filters
    qb.push(" FROM table_records");
    if let Some(ms_key) = multi_select_group_key {
        qb.push(
            " LEFT JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(data_json -> ",
        );
        qb.push_bind(ms_key.clone());
        qb.push(") = 'array' THEN data_json -> ");
        qb.push_bind(ms_key);
        qb.push(" ELSE '[]'::jsonb END) AS __ms_tag(tag) ON TRUE");
    }
    qb.push(" WHERE table_id = ");
    qb.push_bind(table_id.as_uuid());
    qb.push(" AND org_id = ");
    qb.push_bind(org_id.as_uuid());

    for filter in &query.filters {
        push_filter_clause(&mut qb, filter);
    }

    // 5. GROUP BY (positional reference to `grp` avoids duplicate `$N` bind params in PG17)
    if query.group_by.is_some() {
        qb.push(" GROUP BY 1");
    }

    // 6. ORDER BY
    if let Some(ref sort) = query.sort {
        qb.push(" ORDER BY ");
        match sort.by {
            ValidatedSortBy::Group => qb.push("grp"),
            ValidatedSortBy::MetricIndex(idx) => qb.push(format!("m_{idx}")),
        };
        match sort.dir {
            AggregateSortDir::Asc => qb.push(" ASC NULLS LAST"),
            AggregateSortDir::Desc => qb.push(" DESC NULLS LAST"),
        };
    } else if query.group_by.is_some() {
        qb.push(" ORDER BY grp ASC NULLS LAST");
    }

    // 7. LIMIT
    qb.push(" LIMIT ");
    qb.push_bind(query.limit);

    qb
}

/// Executes a validated multi-dimensional aggregation query against `table_records`.
pub(crate) async fn run_aggregate_query(
    db: &DbPool,
    org_id: OrgId,
    table_id: TableId,
    query: &ValidatedAggregateQuery,
) -> Result<TableAggregateResponse, AppError> {
    let mut qb = build_aggregate_query_builder(org_id, table_id, query);

    let rows =
        qb.build().fetch_all(db.pool()).await.map_err(|err| {
            AppError::Internal(format!("failed executing table aggregate: {err}"))
        })?;

    let mut total_groups: i64 = 0;
    let mut out_rows = Vec::with_capacity(rows.len());

    for row in &rows {
        total_groups = row.try_get::<i64, _>("__total_groups").map_err(|err| {
            AppError::Internal(format!("invalid aggregate __total_groups: {err}"))
        })?;

        let grp: Option<String> = row
            .try_get("grp")
            .map_err(|err| AppError::Internal(format!("invalid aggregate grp: {err}")))?;
        let group_val = match grp {
            Some(s) if !s.is_empty() => Value::String(s),
            _ => Value::Null,
        };

        let mut metric_map = BTreeMap::new();
        for (idx, metric) in query.metrics.iter().enumerate() {
            let col_name = format!("m_{idx}");
            let val = match metric.op {
                AggregateMetricOp::Count => {
                    let count: i64 = row.try_get(col_name.as_str()).map_err(|err| {
                        AppError::Internal(format!("invalid aggregate {col_name}: {err}"))
                    })?;
                    Value::Number(Number::from(count))
                }
                AggregateMetricOp::Sum
                | AggregateMetricOp::Avg
                | AggregateMetricOp::Min
                | AggregateMetricOp::Max => {
                    let num: Option<f64> = row.try_get(col_name.as_str()).map_err(|err| {
                        AppError::Internal(format!("invalid aggregate {col_name}: {err}"))
                    })?;
                    match num.and_then(Number::from_f64) {
                        Some(n) => Value::Number(n),
                        None => Value::Null,
                    }
                }
            };
            metric_map.insert(metric.alias.clone(), val);
        }

        out_rows.push(TableAggregateRow {
            group: group_val,
            metrics: metric_map,
        });
    }

    Ok(TableAggregateResponse {
        table_id,
        rows: out_rows,
        total_groups,
        scatter_points: None,
        word_frequencies: None,
    })
}

const fn bucket_sql_unit(bucket: AggregateTimeBucket) -> &'static str {
    match bucket {
        AggregateTimeBucket::Day => "day",
        AggregateTimeBucket::Week => "week",
        AggregateTimeBucket::Month => "month",
    }
}

fn push_custom_text_expr(
    qb: &mut QueryBuilder<'_, Postgres>,
    key: &str,
    strong_type: StrongFieldType,
) {
    if strong_type == StrongFieldType::DateRange {
        qb.push("(CASE WHEN jsonb_typeof(data_json -> ");
        qb.push_bind(key.to_string());
        qb.push(") = 'object' THEN data_json -> ");
        qb.push_bind(key.to_string());
        qb.push(" ->> 'start' ELSE data_json ->> ");
        qb.push_bind(key.to_string());
        qb.push(" END)");
    } else {
        qb.push("(data_json ->> ");
        qb.push_bind(key.to_string());
        qb.push(")");
    }
}

fn push_group_expr(qb: &mut QueryBuilder<'_, Postgres>, gb: &ValidatedGroupBy) {
    match (&gb.field, gb.time_bucket) {
        (ResolvedField::SystemCreatedAt, Some(bucket)) => {
            let unit = bucket_sql_unit(bucket);
            qb.push(format!(
                "to_char(date_trunc('{unit}', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD')"
            ));
        }
        (ResolvedField::SystemUpdatedAt, Some(bucket)) => {
            let unit = bucket_sql_unit(bucket);
            qb.push(format!(
                "to_char(date_trunc('{unit}', updated_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD')"
            ));
        }
        (
            ResolvedField::Custom {
                key, strong_type, ..
            },
            Some(bucket),
        ) => {
            let unit = bucket_sql_unit(bucket);
            qb.push("CASE WHEN ");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])' AND NOT (substring(");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" from 6 for 2) IN ('04','06','09','11') AND substring(");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" from 9 for 2) = '31') AND NOT (substring(");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" from 6 for 2) = '02' AND (substring(");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" from 9 for 2) IN ('30','31') OR (substring(");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" from 9 for 2) = '29' AND NOT ((substring(");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" from 1 for 4)::int % 4 = 0 AND substring(");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" from 1 for 4)::int % 100 != 0) OR (substring(");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" from 1 for 4)::int % 400 = 0))))) THEN to_char(date_trunc('");
            qb.push(unit);
            qb.push("', substring(");
            push_custom_text_expr(qb, key, *strong_type);
            qb.push(" from 1 for 10)::date::timestamp), 'YYYY-MM-DD') ELSE '' END");
        }
        (ResolvedField::SystemCreatedAt, None) => {
            qb.push("to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')");
        }
        (ResolvedField::SystemUpdatedAt, None) => {
            qb.push("to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')");
        }
        (
            ResolvedField::Custom {
                key,
                strong_type: StrongFieldType::DateRange,
                ..
            },
            None,
        ) => {
            qb.push("COALESCE(");
            push_custom_text_expr(qb, key, StrongFieldType::DateRange);
            qb.push(", '')");
        }
        (ResolvedField::Custom { key, .. }, None) => {
            qb.push("COALESCE(data_json ->> ");
            qb.push_bind(key.clone());
            qb.push(", '')");
        }
    }
}

fn push_metric_expr(qb: &mut QueryBuilder<'_, Postgres>, metric: &ValidatedMetric) {
    match metric.op {
        AggregateMetricOp::Count => match &metric.field {
            None => {
                qb.push("COUNT(*)::BIGINT");
            }
            Some(ResolvedField::SystemCreatedAt) => {
                qb.push("COUNT(created_at)::BIGINT");
            }
            Some(ResolvedField::SystemUpdatedAt) => {
                qb.push("COUNT(updated_at)::BIGINT");
            }
            Some(ResolvedField::Custom {
                key, strong_type, ..
            }) => {
                qb.push("COUNT(NULLIF(");
                push_custom_text_expr(qb, key, *strong_type);
                qb.push(", ''))::BIGINT");
            }
        },
        AggregateMetricOp::Sum
        | AggregateMetricOp::Avg
        | AggregateMetricOp::Min
        | AggregateMetricOp::Max => {
            let sql_fn = match metric.op {
                AggregateMetricOp::Sum => "SUM",
                AggregateMetricOp::Avg => "AVG",
                AggregateMetricOp::Min => "MIN",
                AggregateMetricOp::Max => "MAX",
                AggregateMetricOp::Count => "COUNT",
            };
            if let Some(ResolvedField::Custom { key, .. }) = &metric.field {
                qb.push(sql_fn);
                qb.push("(CASE WHEN (data_json ->> ");
                qb.push_bind(key.clone());
                qb.push(format!(") ~ '{PG_NUMERIC_REGEX}' THEN (data_json ->> "));
                qb.push_bind(key.clone());
                qb.push(")::double precision END)");
            } else {
                qb.push("NULL::double precision");
            }
        }
    }
}

fn value_as_filter_text(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

pub(crate) fn push_filter_clause(qb: &mut QueryBuilder<'_, Postgres>, filter: &ValidatedFilter) {
    let op_sym = match filter.op {
        AggregateFilterOp::Eq => "=",
        AggregateFilterOp::Neq => "!=",
        AggregateFilterOp::Gt => ">",
        AggregateFilterOp::Gte => ">=",
        AggregateFilterOp::Lt => "<",
        AggregateFilterOp::Lte => "<=",
        AggregateFilterOp::Contains => "ILIKE",
    };

    match &filter.field {
        ResolvedField::SystemCreatedAt | ResolvedField::SystemUpdatedAt => {
            let col = if matches!(filter.field, ResolvedField::SystemCreatedAt) {
                "created_at"
            } else {
                "updated_at"
            };
            let text_val = value_as_filter_text(&filter.value);
            if filter.op == AggregateFilterOp::Contains {
                qb.push(format!(" AND {col}::text ILIKE '%' || "));
                qb.push_bind(text_val);
                qb.push(" || '%'");
            } else {
                qb.push(format!(
                    " AND to_char({col} AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') {op_sym} "
                ));
                qb.push_bind(text_val);
            }
        }
        ResolvedField::Custom {
            key,
            field_type,
            strong_type,
        } => {
            if filter.value.is_null() {
                match filter.op {
                    AggregateFilterOp::Eq => {
                        qb.push(" AND (NOT (data_json ? ");
                        qb.push_bind(key.clone());
                        qb.push(") OR jsonb_typeof(data_json -> ");
                        qb.push_bind(key.clone());
                        qb.push(") = 'null')");
                    }
                    AggregateFilterOp::Neq => {
                        qb.push(" AND ((data_json ? ");
                        qb.push_bind(key.clone());
                        qb.push(") AND jsonb_typeof(data_json -> ");
                        qb.push_bind(key.clone());
                        qb.push(") != 'null')");
                    }
                    _ => {}
                }
                return;
            }

            if filter.op == AggregateFilterOp::Contains {
                qb.push(" AND ");
                push_custom_text_expr(qb, key, *strong_type);
                qb.push(" IS NOT NULL AND strpos(lower(");
                push_custom_text_expr(qb, key, *strong_type);
                qb.push("), lower(");
                qb.push_bind(value_as_filter_text(&filter.value));
                qb.push(")) > 0");
                return;
            }

            if *field_type == FieldType::Number
                && let Some(num) = filter.value.as_f64()
            {
                if filter.op == AggregateFilterOp::Neq {
                    qb.push(" AND ((CASE WHEN (data_json ->> ");
                    qb.push_bind(key.clone());
                    qb.push(format!(") ~ '{PG_NUMERIC_REGEX}' THEN (data_json ->> "));
                    qb.push_bind(key.clone());
                    qb.push(")::double precision END) IS DISTINCT FROM ");
                    qb.push_bind(num);
                    qb.push(")");
                } else {
                    qb.push(" AND (CASE WHEN (data_json ->> ");
                    qb.push_bind(key.clone());
                    qb.push(format!(") ~ '{PG_NUMERIC_REGEX}' THEN (data_json ->> "));
                    qb.push_bind(key.clone());
                    qb.push(format!(")::double precision END) {op_sym} "));
                    qb.push_bind(num);
                }
                return;
            }

            let text_val = value_as_filter_text(&filter.value);
            match filter.op {
                AggregateFilterOp::Eq => {
                    qb.push(" AND ");
                    push_custom_text_expr(qb, key, *strong_type);
                    qb.push(" = ");
                    qb.push_bind(text_val);
                }
                AggregateFilterOp::Neq => {
                    qb.push(" AND (");
                    push_custom_text_expr(qb, key, *strong_type);
                    qb.push(" IS NULL OR ");
                    push_custom_text_expr(qb, key, *strong_type);
                    qb.push(" != ");
                    qb.push_bind(text_val);
                    qb.push(")");
                }
                AggregateFilterOp::Gt
                | AggregateFilterOp::Gte
                | AggregateFilterOp::Lt
                | AggregateFilterOp::Lte => {
                    qb.push(" AND ");
                    push_custom_text_expr(qb, key, *strong_type);
                    qb.push(" IS NOT NULL AND ");
                    push_custom_text_expr(qb, key, *strong_type);
                    qb.push(format!(" {op_sym} "));
                    qb.push_bind(text_val);
                }
                AggregateFilterOp::Contains => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::dto::tables::AggregateSort;
    use fdbase_proto::{FieldId, OrgId, SpaceId, TableId};
    use serde_json::json;

    use super::*;

    fn sample_fields() -> Vec<TableFieldView> {
        let now = Utc::now();
        let make = |key: &str, name: &str, field_type: FieldType| TableFieldView {
            id: FieldId::new(),
            table_id: TableId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            key: key.to_string(),
            name: name.to_string(),
            field_type,
            required: false,
            options_json: json!({}),
            position: 0,
            width_px: 160,
            created_at: now,
        };
        vec![
            make("title", "Title", FieldType::Text),
            make("status", "Status", FieldType::Select),
            make("amount", "Amount", FieldType::Number),
            make("due_date", "Due Date", FieldType::Date),
        ]
    }

    #[test]
    fn aggregate_validation_accepts_valid_grouped_numeric_and_time_bucket_queries()
    -> Result<(), Box<dyn std::error::Error>> {
        let fields = sample_fields();

        // Grouped sum/avg on number field + status filter + limit cap
        let req = TableAggregateRequest {
            filters: vec![AggregateFilter {
                field: "status".to_string(),
                op: AggregateFilterOp::Eq,
                value: json!("open"),
            }],
            group_by: Some(AggregateGroupBy {
                field: "due_date".to_string(),
                time_bucket: Some(AggregateTimeBucket::Month),
            }),
            metrics: vec![
                AggregateMetric {
                    alias: "cnt".to_string(),
                    op: AggregateMetricOp::Count,
                    field: None,
                },
                AggregateMetric {
                    alias: "total_amount".to_string(),
                    op: AggregateMetricOp::Sum,
                    field: Some("amount".to_string()),
                },
                AggregateMetric {
                    alias: "avg_amount".to_string(),
                    op: AggregateMetricOp::Avg,
                    field: Some("amount".to_string()),
                },
            ],
            sort: Some(AggregateSort {
                by: "total_amount".to_string(),
                dir: Some(AggregateSortDir::Desc),
            }),
            limit: Some(500),
            ..Default::default()
        };
        let validated = validate_aggregate_request(&fields, req)?;
        assert_eq!(validated.limit(), MAX_AGGREGATE_LIMIT);
        assert_eq!(validated.metrics.len(), 3);

        // System timestamp created_at supports time_bucket
        let sys_req = TableAggregateRequest {
            group_by: Some(AggregateGroupBy {
                field: "created_at".to_string(),
                time_bucket: Some(AggregateTimeBucket::Day),
            }),
            ..Default::default()
        };
        let sys_validated = validate_aggregate_request(&fields, sys_req)?;
        assert_eq!(sys_validated.limit(), DEFAULT_AGGREGATE_LIMIT);
        assert_eq!(sys_validated.metrics.len(), 1);
        assert_eq!(sys_validated.metrics[0].alias, "count");
        Ok(())
    }

    #[test]
    fn aggregate_validation_rejects_non_whitelisted_fields_and_type_mismatches() {
        let fields = sample_fields();

        // Unknown field in filter (SQLi attempt)
        let sqli_filter = TableAggregateRequest {
            filters: vec![AggregateFilter {
                field: "status'; DROP TABLE table_records;--".to_string(),
                op: AggregateFilterOp::Eq,
                value: json!("open"),
            }],
            ..Default::default()
        };
        assert!(matches!(
            validate_aggregate_request(&fields, sqli_filter),
            Err(AppError::BadRequest(_))
        ));

        // Unknown field in group_by
        let bad_group = TableAggregateRequest {
            group_by: Some(AggregateGroupBy {
                field: "nonexistent".to_string(),
                time_bucket: None,
            }),
            ..Default::default()
        };
        assert!(matches!(
            validate_aggregate_request(&fields, bad_group),
            Err(AppError::BadRequest(_))
        ));

        // time_bucket on non-date field
        let bad_bucket = TableAggregateRequest {
            group_by: Some(AggregateGroupBy {
                field: "status".to_string(),
                time_bucket: Some(AggregateTimeBucket::Week),
            }),
            ..Default::default()
        };
        assert!(matches!(
            validate_aggregate_request(&fields, bad_bucket),
            Err(AppError::BadRequest(_))
        ));

        // sum on non-numeric field
        let bad_sum = TableAggregateRequest {
            metrics: vec![AggregateMetric {
                alias: "bad_sum".to_string(),
                op: AggregateMetricOp::Sum,
                field: Some("title".to_string()),
            }],
            ..Default::default()
        };
        assert!(matches!(
            validate_aggregate_request(&fields, bad_sum),
            Err(AppError::BadRequest(_))
        ));

        // sort.by referencing unknown alias
        let bad_sort = TableAggregateRequest {
            sort: Some(AggregateSort {
                by: "unknown_metric".to_string(),
                dir: None,
            }),
            ..Default::default()
        };
        assert!(matches!(
            validate_aggregate_request(&fields, bad_sort),
            Err(AppError::BadRequest(_))
        ));

        // limit <= 0 rejected
        let bad_limit = TableAggregateRequest {
            limit: Some(0),
            ..Default::default()
        };
        assert!(matches!(
            validate_aggregate_request(&fields, bad_limit),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn aggregate_sql_uses_positional_group_by_for_custom_fields()
    -> Result<(), Box<dyn std::error::Error>> {
        let fields = sample_fields();
        let org_id = OrgId::new();
        let table_id = TableId::new();

        // 1. Custom field group_by (`status`) must bind data_json ->> $1 only in SELECT and use GROUP BY 1
        let grouped_req = TableAggregateRequest {
            group_by: Some(AggregateGroupBy {
                field: "status".to_string(),
                time_bucket: None,
            }),
            metrics: vec![
                AggregateMetric {
                    alias: "row_count".to_string(),
                    op: AggregateMetricOp::Count,
                    field: None,
                },
                AggregateMetric {
                    alias: "total_amount".to_string(),
                    op: AggregateMetricOp::Sum,
                    field: Some("amount".to_string()),
                },
            ],
            ..Default::default()
        };
        let validated = validate_aggregate_request(&fields, grouped_req)?;
        let qb = build_aggregate_query_builder(org_id, table_id, &validated);
        let sql = qb.sql();
        assert!(
            sql.contains("SELECT COALESCE(data_json ->> $1, '') AS grp"),
            "unexpected SELECT grp SQL: {sql}"
        );
        assert!(
            sql.contains(" GROUP BY 1 "),
            "expected positional GROUP BY 1 to avoid PG17 distinct bind parameter error: {sql}"
        );
        let after_group_by = sql.split(" GROUP BY ").nth(1).unwrap_or("");
        assert!(
            !after_group_by.contains("data_json"),
            "GROUP BY clause must not re-bind data_json expression: {sql}"
        );

        // 2. Custom date field with time_bucket also uses positional GROUP BY 1
        let bucket_req = TableAggregateRequest {
            group_by: Some(AggregateGroupBy {
                field: "due_date".to_string(),
                time_bucket: Some(AggregateTimeBucket::Month),
            }),
            ..Default::default()
        };
        let bucket_validated = validate_aggregate_request(&fields, bucket_req)?;
        let bucket_qb = build_aggregate_query_builder(org_id, table_id, &bucket_validated);
        let bucket_sql = bucket_qb.sql();
        assert!(
            bucket_sql.contains(" GROUP BY 1 "),
            "unexpected bucket SQL: {bucket_sql}"
        );
        let bucket_after_gb = bucket_sql.split(" GROUP BY ").nth(1).unwrap_or("");
        assert!(!bucket_after_gb.contains("data_json"));

        // 3. Ungrouped query omits GROUP BY entirely
        let ungrouped = validate_aggregate_request(&fields, TableAggregateRequest::default())?;
        let ungrouped_qb = build_aggregate_query_builder(org_id, table_id, &ungrouped);
        assert!(!ungrouped_qb.sql().contains("GROUP BY"));

        Ok(())
    }

    #[test]
    fn aggregate_sql_handles_date_range_scientific_notation_null_vs_empty_and_balanced_parens()
    -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let mut fields = sample_fields();
        fields.push(TableFieldView {
            id: FieldId::new(),
            table_id: TableId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            key: "schedule".to_string(),
            name: "Schedule".to_string(),
            field_type: FieldType::Date,
            required: false,
            options_json: json!({ "semantic_type": "date_range" }),
            position: 4,
            width_px: 180,
            created_at: now,
        });

        let req = TableAggregateRequest {
            filters: vec![
                AggregateFilter {
                    field: "schedule".to_string(),
                    op: AggregateFilterOp::Gte,
                    value: json!("2026-01-01"),
                },
                AggregateFilter {
                    field: "status".to_string(),
                    op: AggregateFilterOp::Neq,
                    value: json!(""),
                },
                AggregateFilter {
                    field: "amount".to_string(),
                    op: AggregateFilterOp::Gt,
                    value: json!(1e3),
                },
            ],
            group_by: Some(AggregateGroupBy {
                field: "schedule".to_string(),
                time_bucket: Some(AggregateTimeBucket::Month),
            }),
            metrics: vec![AggregateMetric {
                alias: "total".to_string(),
                op: AggregateMetricOp::Sum,
                field: Some("amount".to_string()),
            }],
            ..Default::default()
        };

        let validated = validate_aggregate_request(&fields, req)?;
        let qb = build_aggregate_query_builder(OrgId::new(), TableId::new(), &validated);
        let sql = qb.sql();

        // DateRange extracts `->> 'start'`
        assert!(
            sql.contains("->> 'start'"),
            "missing date_range start extraction: {sql}"
        );
        // Scientific notation numeric regex
        assert!(
            sql.contains("[eE][+-]?[0-9]+"),
            "missing scientific notation regex: {sql}"
        );
        // NULL vs '' distinction (no COALESCE(..., '') in filter comparison)
        assert!(
            !sql.contains("COALESCE(data_json ->>"),
            "filter must not coalesce NULL to '' during comparisons: {sql}"
        );
        // Balanced parentheses check
        let open_parens = sql.bytes().filter(|&b| b == b'(').count();
        let close_parens = sql.bytes().filter(|&b| b == b')').count();
        assert_eq!(open_parens, close_parens, "unbalanced parens in SQL: {sql}");

        Ok(())
    }
}
