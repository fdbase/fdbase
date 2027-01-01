//! Dashboard BI aggregation modes: `scatter` `(x, y, label)` points (max 500) and
//! `wordcloud` token frequency analysis (top 60).

use std::collections::{HashMap, HashSet};

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::tables::{
    AggregateScatterPoint, AggregateWordFrequency, TableAggregateRequest, TableAggregateResponse,
    TableFieldView,
};
use fdbase_proto::{AppError, OrgId, TableId};
use serde_json::Value;
use sqlx::{Postgres, QueryBuilder, Row};

use crate::aggregate::{
    PG_NUMERIC_REGEX, ResolvedField, ValidatedFilter, push_filter_clause,
    resolve_whitelisted_field, validate_filters_list,
};

/// Maximum scatter plot points returned per request.
pub const MAX_SCATTER_POINTS: i64 = 500;
/// Maximum rows scanned for wordcloud frequency extraction.
const MAX_WORDCLOUD_SCAN_ROWS: i64 = 2000;
/// Maximum word frequency entries returned for wordcloud mode.
pub const MAX_WORDCLOUD_TOKENS: usize = 60;

/// Validated `scatter` aggregation query.
#[derive(Debug, Clone)]
pub(crate) struct ValidatedScatterQuery {
    pub(crate) filters: Vec<ValidatedFilter>,
    pub(crate) x_field: ResolvedField,
    pub(crate) y_field: ResolvedField,
    pub(crate) label_field: Option<ResolvedField>,
    pub(crate) limit: i64,
}

/// Validated `wordcloud` aggregation query.
#[derive(Debug, Clone)]
pub(crate) struct ValidatedWordcloudQuery {
    pub(crate) filters: Vec<ValidatedFilter>,
    pub(crate) text_field: ResolvedField,
    pub(crate) limit: usize,
}

pub(crate) fn validate_scatter_request(
    fields: &[TableFieldView],
    req: TableAggregateRequest,
) -> Result<ValidatedScatterQuery, AppError> {
    let filters = validate_filters_list(fields, req.filters)?;
    let x_raw = req
        .x_field
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("scatter mode requires 'x_field'".into()))?;
    let y_raw = req
        .y_field
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("scatter mode requires 'y_field'".into()))?;

    let x_field = resolve_whitelisted_field(fields, x_raw)?;
    let y_field = resolve_whitelisted_field(fields, y_raw)?;
    if !x_field.is_number() {
        return Err(AppError::BadRequest(format!(
            "scatter 'x_field' ('{x_raw}') must be a numeric field"
        )));
    }
    if !y_field.is_number() {
        return Err(AppError::BadRequest(format!(
            "scatter 'y_field' ('{y_raw}') must be a numeric field"
        )));
    }

    let label_field = match req
        .label_field
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(resolve_whitelisted_field(fields, raw)?),
        None => None,
    };

    let limit = match req.limit {
        Some(n) if n <= 0 => {
            return Err(AppError::BadRequest(
                "aggregate limit must be greater than 0".into(),
            ));
        }
        Some(n) => n.min(MAX_SCATTER_POINTS),
        None => MAX_SCATTER_POINTS,
    };

    Ok(ValidatedScatterQuery {
        filters,
        x_field,
        y_field,
        label_field,
        limit,
    })
}

pub(crate) fn validate_wordcloud_request(
    fields: &[TableFieldView],
    req: TableAggregateRequest,
) -> Result<ValidatedWordcloudQuery, AppError> {
    let filters = validate_filters_list(fields, req.filters)?;
    let field_raw = req
        .text_field
        .as_deref()
        .or_else(|| req.group_by.as_ref().map(|gb| gb.field.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("wordcloud mode requires 'text_field' or 'group_by.field'".into())
        })?;
    let text_field = resolve_whitelisted_field(fields, field_raw)?;
    let limit = match req.limit {
        Some(n) if n <= 0 => {
            return Err(AppError::BadRequest(
                "aggregate limit must be greater than 0".into(),
            ));
        }
        Some(n) => (n as usize).min(MAX_WORDCLOUD_TOKENS),
        None => MAX_WORDCLOUD_TOKENS,
    };
    Ok(ValidatedWordcloudQuery {
        filters,
        text_field,
        limit,
    })
}

pub(crate) async fn run_scatter_query(
    db: &DbPool,
    org_id: OrgId,
    table_id: TableId,
    query: &ValidatedScatterQuery,
) -> Result<TableAggregateResponse, AppError> {
    let x_key = match &query.x_field {
        ResolvedField::Custom { key, .. } => key.clone(),
        _ => {
            return Err(AppError::BadRequest(
                "scatter x_field must be a custom numeric field".into(),
            ));
        }
    };
    let y_key = match &query.y_field {
        ResolvedField::Custom { key, .. } => key.clone(),
        _ => {
            return Err(AppError::BadRequest(
                "scatter y_field must be a custom numeric field".into(),
            ));
        }
    };

    let mut qb = QueryBuilder::<Postgres>::new("SELECT (data_json ->> ");
    qb.push_bind(x_key.clone());
    qb.push(")::double precision AS x_val, (data_json ->> ");
    qb.push_bind(y_key.clone());
    qb.push(")::double precision AS y_val, ");
    match &query.label_field {
        Some(ResolvedField::Custom { key, .. }) => {
            qb.push("data_json ->> ");
            qb.push_bind(key.clone());
            qb.push(" AS lbl");
        }
        Some(ResolvedField::SystemCreatedAt) => {
            qb.push(
                "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS lbl",
            );
        }
        Some(ResolvedField::SystemUpdatedAt) => {
            qb.push(
                "to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS lbl",
            );
        }
        None => {
            qb.push("NULL::text AS lbl");
        }
    }

    qb.push(" FROM table_records WHERE table_id = ");
    qb.push_bind(table_id.as_uuid());
    qb.push(" AND org_id = ");
    qb.push_bind(org_id.as_uuid());
    qb.push(" AND (data_json ->> ");
    qb.push_bind(x_key);
    qb.push(format!(") ~ '{PG_NUMERIC_REGEX}' AND (data_json ->> "));
    qb.push_bind(y_key);
    qb.push(format!(") ~ '{PG_NUMERIC_REGEX}'"));

    for filter in &query.filters {
        push_filter_clause(&mut qb, filter);
    }

    qb.push(" ORDER BY created_at DESC, id ASC LIMIT ");
    qb.push_bind(query.limit);

    let rows =
        qb.build().fetch_all(db.pool()).await.map_err(|err| {
            AppError::Internal(format!("failed executing scatter aggregate: {err}"))
        })?;

    let mut points = Vec::with_capacity(rows.len());
    for row in &rows {
        let x: f64 = row
            .try_get("x_val")
            .map_err(|err| AppError::Internal(format!("invalid scatter x_val: {err}")))?;
        let y: f64 = row
            .try_get("y_val")
            .map_err(|err| AppError::Internal(format!("invalid scatter y_val: {err}")))?;
        let label: Option<String> = row
            .try_get("lbl")
            .map_err(|err| AppError::Internal(format!("invalid scatter lbl: {err}")))?;
        if x.is_finite() && y.is_finite() {
            points.push(AggregateScatterPoint {
                x,
                y,
                label: label.filter(|s| !s.trim().is_empty()),
            });
        }
    }

    let total_groups = points.len() as i64;
    Ok(TableAggregateResponse {
        table_id,
        rows: Vec::new(),
        total_groups,
        scatter_points: Some(points),
        word_frequencies: None,
    })
}

pub(crate) async fn run_wordcloud_query(
    db: &DbPool,
    org_id: OrgId,
    table_id: TableId,
    query: &ValidatedWordcloudQuery,
) -> Result<TableAggregateResponse, AppError> {
    let mut qb = QueryBuilder::<Postgres>::new("SELECT ");
    match &query.text_field {
        ResolvedField::Custom { key, .. } => {
            qb.push("data_json -> ");
            qb.push_bind(key.clone());
            qb.push(" AS cell_val");
        }
        ResolvedField::SystemCreatedAt => {
            qb.push("to_jsonb(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')) AS cell_val");
        }
        ResolvedField::SystemUpdatedAt => {
            qb.push("to_jsonb(to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')) AS cell_val");
        }
    }

    qb.push(" FROM table_records WHERE table_id = ");
    qb.push_bind(table_id.as_uuid());
    qb.push(" AND org_id = ");
    qb.push_bind(org_id.as_uuid());

    for filter in &query.filters {
        push_filter_clause(&mut qb, filter);
    }

    qb.push(" ORDER BY created_at DESC, id ASC LIMIT ");
    qb.push_bind(MAX_WORDCLOUD_SCAN_ROWS);

    let rows = qb.build().fetch_all(db.pool()).await.map_err(|err| {
        AppError::Internal(format!("failed executing wordcloud aggregate: {err}"))
    })?;

    let mut texts = Vec::with_capacity(rows.len());
    for row in &rows {
        let val: Option<Value> = row
            .try_get("cell_val")
            .map_err(|err| AppError::Internal(format!("invalid wordcloud cell_val: {err}")))?;
        if let Some(v) = val {
            collect_cell_texts(&v, &mut texts);
        }
    }

    let freqs = compute_wordcloud_frequencies(&texts, query.limit);
    let total_groups = freqs.len() as i64;
    Ok(TableAggregateResponse {
        table_id,
        rows: Vec::new(),
        total_groups,
        scatter_points: None,
        word_frequencies: Some(freqs),
    })
}

fn collect_cell_texts(val: &Value, out: &mut Vec<String>) {
    match val {
        Value::String(s) if !s.trim().is_empty() => out.push(s.clone()),
        Value::Array(arr) => {
            for item in arr {
                collect_cell_texts(item, out);
            }
        }
        Value::Object(obj) => {
            for k in ["label", "name", "address"] {
                if let Some(s) = obj.get(k).and_then(Value::as_str)
                    && !s.trim().is_empty()
                {
                    out.push(s.to_string());
                }
            }
        }
        _ => {}
    }
}

/// Pure-Rust token frequency extractor supporting Latin/alphanumeric tokens and CJK runs.
#[must_use]
pub fn compute_wordcloud_frequencies(
    texts: &[String],
    limit: usize,
) -> Vec<AggregateWordFrequency> {
    let stopwords: HashSet<&str> = [
        "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have", "has",
        "had", "not", "but", "you", "your", "our", "all", "can", "will", "into", "about",
    ]
    .into_iter()
    .collect();

    let mut counts: HashMap<String, i64> = HashMap::new();

    for text in texts {
        let mut ascii_buf = String::new();
        let mut cjk_buf = Vec::<char>::new();

        let flush_ascii = |buf: &mut String, counts: &mut HashMap<String, i64>| {
            if buf.len() >= 2 {
                let lower = buf.to_ascii_lowercase();
                if !stopwords.contains(lower.as_str()) {
                    *counts.entry(lower).or_insert(0) += 1;
                }
            }
            buf.clear();
        };

        let flush_cjk = |buf: &mut Vec<char>, counts: &mut HashMap<String, i64>| {
            if buf.len() >= 2 {
                if buf.len() <= 4 {
                    let word: String = buf.iter().collect();
                    *counts.entry(word).or_insert(0) += 1;
                } else {
                    for win in buf.windows(2) {
                        let bigram: String = win.iter().collect();
                        *counts.entry(bigram).or_insert(0) += 1;
                    }
                }
            }
            buf.clear();
        };

        for ch in text.chars() {
            if ch.is_ascii_alphanumeric() || ch == '_' {
                flush_cjk(&mut cjk_buf, &mut counts);
                ascii_buf.push(ch);
            } else if is_cjk(ch) {
                flush_ascii(&mut ascii_buf, &mut counts);
                cjk_buf.push(ch);
            } else {
                flush_ascii(&mut ascii_buf, &mut counts);
                flush_cjk(&mut cjk_buf, &mut counts);
            }
        }
        flush_ascii(&mut ascii_buf, &mut counts);
        flush_cjk(&mut cjk_buf, &mut counts);
    }

    let mut items: Vec<AggregateWordFrequency> = counts
        .into_iter()
        .map(|(word, count)| AggregateWordFrequency { word, count })
        .collect();
    items.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.word.cmp(&b.word)));
    items.truncate(limit.min(MAX_WORDCLOUD_TOKENS));
    items
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF
    )
}
