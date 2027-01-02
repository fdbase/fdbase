//! Read-only PG17 SQL sandbox for `host.storage` (`PgIsolationMode::AppSchema`, ADR-0013 §2.4).
//!
//! Enforces single-statement `SELECT`/`WITH` allowlist validation (no DDL/DML, comments, stacked
//! queries, dollar quotes, `RECURSIVE`, `FOR UPDATE`, `INTO`, or unsafe PG functions), strict
//! unqualified allowlisted table references, mandatory `space_id = $1` CTE scope shadowing over
//! `"ext_<slug>"."<table>"`, `SET TRANSACTION READ ONLY`, empty `search_path`, statement timeout,
//! and row/byte circuit breakers (zero SQLite).

use std::collections::HashSet;

use fdbase_proto::serde_json::{self, Value};
use fdbase_proto::{AppError, SpaceId};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Row};

pub const MAX_SANDBOX_SQL_CHARS: usize = 16_384;
pub const DEFAULT_SANDBOX_MAX_ROWS: usize = 200;
pub const HARD_SANDBOX_MAX_ROWS: usize = 1_000;
pub const DEFAULT_SANDBOX_MAX_BYTES: usize = 256 * 1024;
pub const HARD_SANDBOX_MAX_BYTES: usize = 1024 * 1024;
pub const DEFAULT_SANDBOX_TIMEOUT_MS: u32 = 5_000;
pub const HARD_SANDBOX_TIMEOUT_MS: u32 = 15_000;

const FORBID_KW: &str = "insert update delete drop alter create truncate grant revoke copy \
    execute prepare deallocate vacuum analyze cluster lock set reset show do call begin commit \
    rollback savepoint merge reindex refresh listen notify load import into returning discard \
    security owner extension procedure function trigger recursive lateral only explain table \
    xmltable";
const FORBID_ID: &str = "information_schema dblink dblink_connect dblink_connect_u dblink_exec \
    dblink_open dblink_send_query lo_import lo_export lo_get lo_put lo_unlink lo_open lo_create \
    lo_from_bytea current_setting set_config inet_server_addr inet_client_addr version \
    query_to_xml table_to_xml cursor_to_xml database_to_xml schema_to_xml txid_current xmlparse \
    brin_summarize_new_values";
const SAFE_FN: &str =
    "jsonb_array_elements jsonb_array_elements_text jsonb_each jsonb_each_text unnest";
const FROM_END: &str =
    "where group having order limit offset union intersect except window fetch on using";
const SCALAR_FROM: &str = "extract trim substring overlay position";
const LOCK_NEXT: &str = "update share no key";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlSandboxConfig {
    pub plugin_slug: String,
    pub allowed_tables: Vec<String>,
    pub max_rows: usize,
    pub max_bytes: usize,
    pub statement_timeout_ms: u32,
}

impl SqlSandboxConfig {
    #[must_use]
    pub fn new(plugin_slug: impl Into<String>, allowed_tables: Vec<String>) -> Self {
        Self {
            plugin_slug: plugin_slug.into(),
            allowed_tables,
            max_rows: DEFAULT_SANDBOX_MAX_ROWS,
            max_bytes: DEFAULT_SANDBOX_MAX_BYTES,
            statement_timeout_ms: DEFAULT_SANDBOX_TIMEOUT_MS,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopedReadOnlySql {
    pub schema_name: String,
    pub rewritten_sql: String,
    pub max_rows: usize,
    pub max_bytes: usize,
    pub statement_timeout_ms: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlSandboxResult {
    pub rows: Vec<Value>,
    pub row_count: usize,
    pub total_bytes: usize,
    pub truncated: bool,
}

#[derive(PartialEq, Eq)]
enum Tok {
    Id(String, bool),
    Str,
    Num,
    Dot,
    Comma,
    LParen,
    RParen,
    Semi,
    Other,
}
struct Token {
    k: Tok,
    s: usize,
    e: usize,
}

fn has_w(list: &str, w: &str) -> bool {
    list.split(' ').any(|x| x == w)
}
fn bad(m: impl Into<String>) -> AppError {
    AppError::BadRequest(m.into())
}
fn forbid(m: impl Into<String>) -> AppError {
    AppError::Forbidden(m.into())
}
fn int_err(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}

pub fn derive_extension_schema_name(slug: &str) -> Result<String, AppError> {
    let norm = slug.trim().to_ascii_lowercase().replace('-', "_");
    validate_sql_identifier(&norm, "plugin_slug")?;
    let schema = format!("ext_{norm}");
    if schema.len() > 63 {
        return Err(bad("derived schema exceeds 63 bytes"));
    }
    Ok(schema)
}

pub fn validate_sql_identifier(ident: &str, label: &str) -> Result<(), AppError> {
    let b = ident.as_bytes();
    let ok = !b.is_empty()
        && b.len() <= 63
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
        && !ident.starts_with("pg_");
    if !ok {
        return Err(bad(format!("invalid {label} '{ident}'")));
    }
    Ok(())
}

/// Validates `user_sql` and wraps it with mandatory `space_id = $1` CTE scope shadowing.
pub fn rewrite_scoped_readonly_sql(
    cfg: &SqlSandboxConfig,
    user_sql: &str,
) -> Result<ScopedReadOnlySql, AppError> {
    let schema = derive_extension_schema_name(&cfg.plugin_slug)?;
    if cfg.allowed_tables.is_empty() {
        return Err(bad("allowed_tables must not be empty"));
    }
    let (mut allowed, mut tables) = (HashSet::new(), Vec::new());
    for raw in &cfg.allowed_tables {
        let t = raw.trim().to_ascii_lowercase();
        validate_sql_identifier(&t, "allowed_table")?;
        if allowed.insert(t.clone()) {
            tables.push(t);
        }
    }
    let trimmed = user_sql.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SANDBOX_SQL_CHARS {
        return Err(bad(format!(
            "SQL must be 1..={MAX_SANDBOX_SQL_CHARS} bytes"
        )));
    }
    let tokens = tokenize_sql(trimmed)?;
    let last = tokens
        .len()
        .checked_sub(1)
        .ok_or_else(|| bad("empty SQL"))?;
    if tokens[..last].iter().any(|t| t.k == Tok::Semi) {
        return Err(forbid("stacked SQL statements are forbidden"));
    }
    let (toks, clean) = if tokens[last].k == Tok::Semi {
        (&tokens[..last], trimmed[..tokens[last].s].trim_end())
    } else {
        (tokens.as_slice(), trimmed)
    };
    let first = toks.first().ok_or_else(|| bad("empty SQL"))?;
    let is_with = match &first.k {
        Tok::Id(v, false) if v == "select" => false,
        Tok::Id(v, false) if v == "with" => true,
        _ => return Err(forbid("sandboxed SQL must start with SELECT or WITH")),
    };
    validate_tokens(toks)?;
    let ctes = if is_with {
        collect_ctes(toks, &allowed)?
    } else {
        HashSet::new()
    };
    validate_tables(toks, &allowed, &ctes)?;

    let mut shadow_parts = Vec::with_capacity(tables.len());
    for t in &tables {
        shadow_parts.push(format!(
            r#""{t}" AS (SELECT * FROM "{schema}"."{t}" WHERE space_id = $1)"#
        ));
    }
    let shadow = shadow_parts.join(", ");
    let inner = if is_with {
        format!("WITH {shadow}, {}", clean[first.e..].trim_start())
    } else {
        format!("WITH {shadow} {clean}")
    };
    let max_rows = cfg.max_rows.clamp(1, HARD_SANDBOX_MAX_ROWS);
    let limit = max_rows.saturating_add(1);
    let rewritten_sql = format!(
        "SELECT row_to_json(_fdb_row)::text AS row_json FROM ({inner}) AS _fdb_row LIMIT {limit}"
    );
    Ok(ScopedReadOnlySql {
        schema_name: schema,
        rewritten_sql,
        max_rows,
        max_bytes: cfg.max_bytes.clamp(1024, HARD_SANDBOX_MAX_BYTES),
        statement_timeout_ms: cfg.statement_timeout_ms.clamp(100, HARD_SANDBOX_TIMEOUT_MS),
    })
}

pub fn enforce_result_caps(
    raw_rows: Vec<String>,
    max_rows: usize,
    max_bytes: usize,
) -> Result<SqlSandboxResult, AppError> {
    let (mut rows, mut total_bytes, mut truncated) = (Vec::new(), 0usize, false);
    for raw in raw_rows {
        if rows.len() >= max_rows {
            truncated = true;
            break;
        }
        let next = total_bytes.saturating_add(raw.len());
        if next > max_bytes {
            return Err(bad(format!("SQL result exceeded {max_bytes} bytes")));
        }
        rows.push(serde_json::from_str(&raw).map_err(int_err)?);
        total_bytes = next;
    }
    Ok(SqlSandboxResult {
        row_count: rows.len(),
        rows,
        total_bytes,
        truncated,
    })
}

pub async fn execute_scoped_readonly_sql(
    pool: &PgPool,
    space_id: SpaceId,
    config: &SqlSandboxConfig,
    user_sql: &str,
) -> Result<SqlSandboxResult, AppError> {
    let scoped = rewrite_scoped_readonly_sql(config, user_sql)?;
    let mut tx = pool.begin().await.map_err(int_err)?;
    let timeout = format!(
        "SET LOCAL statement_timeout = '{}ms'",
        scoped.statement_timeout_ms
    );
    for s in [
        "SET TRANSACTION READ ONLY",
        "SET LOCAL search_path = ''",
        timeout.as_str(),
    ] {
        sqlx::query(s).execute(&mut *tx).await.map_err(int_err)?;
    }
    let db_rows = sqlx::query(&scoped.rewritten_sql)
        .bind(space_id.as_uuid())
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| bad(format!("sandboxed SQL execution failed: {e}")))?;
    let _ = tx.rollback().await;
    let mut raw = Vec::with_capacity(db_rows.len());
    for r in db_rows {
        raw.push(r.try_get("row_json").map_err(int_err)?);
    }
    enforce_result_caps(raw, scoped.max_rows, scoped.max_bytes)
}

fn tokenize_sql(sql: &str) -> Result<Vec<Token>, AppError> {
    let (b, mut out, mut i) = (sql.as_bytes(), Vec::new(), 0usize);
    while i < b.len() {
        let (c, nx) = (b[i], b.get(i + 1).copied());
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if matches!(
            (c, nx),
            (b'-', Some(b'-')) | (b'/', Some(b'*')) | (b'*', Some(b'/'))
        ) {
            return Err(forbid("SQL comments are forbidden"));
        }
        if c == b'$' {
            return Err(forbid("dollar quotes and '$' params are forbidden"));
        }
        if matches!(c, b'e' | b'E' | b'u' | b'U') && matches!(nx, Some(b'\'' | b'&')) {
            return Err(forbid("escape/unicode string literals are forbidden"));
        }
        let s = i;
        if c == b'\'' || c == b'"' {
            i += 1;
            let (mut buf, mut closed) = (String::new(), false);
            while i < b.len() {
                if b[i] == c && b.get(i + 1) == Some(&c) {
                    if c == b'"' {
                        buf.push('"');
                    }
                    i += 2;
                } else if b[i] == c {
                    i += 1;
                    closed = true;
                    break;
                } else {
                    if c == b'"' {
                        buf.push(b[i] as char);
                    }
                    i += 1;
                }
            }
            if !closed || (c == b'"' && buf.is_empty()) {
                return Err(bad("unterminated or empty SQL literal/identifier"));
            }
            let k = if c == b'\'' {
                Tok::Str
            } else {
                Tok::Id(buf.to_ascii_lowercase(), true)
            };
            out.push(Token { k, s, e: i });
        } else if c.is_ascii_alphabetic() || c == b'_' {
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                i += 1;
            }
            out.push(Token {
                k: Tok::Id(sql[s..i].to_ascii_lowercase(), false),
                s,
                e: i,
            });
        } else if c.is_ascii_digit() {
            while i < b.len() && (b[i].is_ascii_digit() || b[i] == b'.') {
                i += 1;
            }
            out.push(Token {
                k: Tok::Num,
                s,
                e: i,
            });
        } else {
            let k = match c {
                b'.' => Tok::Dot,
                b',' => Tok::Comma,
                b'(' => Tok::LParen,
                b')' => Tok::RParen,
                b';' => Tok::Semi,
                _ => Tok::Other,
            };
            i += 1;
            out.push(Token { k, s, e: i });
        }
    }
    Ok(out)
}

fn validate_tokens(toks: &[Token]) -> Result<(), AppError> {
    let mut depth = 0i32;
    for (i, t) in toks.iter().enumerate() {
        let next = toks.get(i + 1).map(|x| &x.k);
        match &t.k {
            Tok::LParen => depth += 1,
            Tok::RParen => {
                depth -= 1;
                if depth < 0 {
                    return Err(bad("unbalanced ')'"));
                }
            }
            Tok::Id(v, q) => {
                if !q && has_w(FORBID_KW, v) {
                    return Err(forbid(format!("keyword '{v}' forbidden")));
                }
                if v.starts_with("pg_") || has_w(FORBID_ID, v) {
                    return Err(forbid(format!("identifier '{v}' forbidden")));
                }
                if !q && v == "for" && matches!(next, Some(Tok::Id(n, _)) if has_w(LOCK_NEXT, n)) {
                    return Err(forbid("FOR UPDATE/SHARE forbidden"));
                }
                if matches!(next, Some(Tok::Dot)) && (v == "public" || v.starts_with("ext_")) {
                    return Err(forbid(format!("schema qualifier '{v}.' forbidden")));
                }
            }
            _ => {}
        }
    }
    if depth != 0 {
        return Err(bad("unbalanced '('"));
    }
    Ok(())
}

fn collect_ctes(toks: &[Token], allowed: &HashSet<String>) -> Result<HashSet<String>, AppError> {
    let (mut ctes, mut i) = (HashSet::new(), 1usize);
    while i < toks.len() {
        let Tok::Id(name, _) = &toks[i].k else {
            return Err(bad("expected CTE name"));
        };
        if allowed.contains(name) {
            return Err(forbid(format!("CTE '{name}' shadows table")));
        }
        ctes.insert(name.clone());
        i += 1;
        if is_tok(toks, i, &Tok::LParen) {
            i = skip_parens(toks, i)?;
        }
        if !is_kw(toks, i, "as") {
            return Err(bad("expected AS in CTE"));
        }
        i += 1;
        if is_kw(toks, i, "not") {
            i += 1;
        }
        if is_kw(toks, i, "materialized") {
            i += 1;
        }
        if !is_tok(toks, i, &Tok::LParen) {
            return Err(bad("expected '(' in CTE"));
        }
        i = skip_parens(toks, i)?;
        if is_tok(toks, i, &Tok::Comma) {
            i += 1;
            continue;
        }
        break;
    }
    if is_kw(toks, i, "select") {
        Ok(ctes)
    } else {
        Err(forbid("WITH must end in SELECT"))
    }
}

fn is_tok(toks: &[Token], i: usize, expected: &Tok) -> bool {
    toks.get(i).is_some_and(|t| &t.k == expected)
}
fn is_kw(toks: &[Token], i: usize, kw: &str) -> bool {
    matches!(toks.get(i).map(|t| &t.k), Some(Tok::Id(v, false)) if v == kw)
}

fn skip_parens(toks: &[Token], mut i: usize) -> Result<usize, AppError> {
    let mut d = 0i32;
    while i < toks.len() {
        match toks[i].k {
            Tok::LParen => d += 1,
            Tok::RParen => {
                d -= 1;
                if d == 0 {
                    return Ok(i + 1);
                }
            }
            _ => {}
        }
        i += 1;
    }
    Err(bad("unterminated '('"))
}

fn validate_tables(
    toks: &[Token],
    allowed: &HashSet<String>,
    ctes: &HashSet<String>,
) -> Result<(), AppError> {
    let (mut depth, mut from_d, mut expect) = (0i32, Vec::<i32>::new(), false);
    for (i, t) in toks.iter().enumerate() {
        match &t.k {
            Tok::LParen => {
                expect = false;
                depth += 1;
            }
            Tok::RParen => {
                from_d.retain(|&d| d < depth);
                depth -= 1;
                expect = false;
            }
            Tok::Comma if from_d.last() == Some(&depth) => expect = true,
            Tok::Id(v, false) if v == "from" && !is_scalar_from(toks, i) => {
                from_d.push(depth);
                expect = true;
            }
            Tok::Id(v, false) if v == "join" => expect = true,
            Tok::Id(v, false) if has_w(FROM_END, v) => {
                if v != "on" && v != "using" && from_d.last() == Some(&depth) {
                    from_d.pop();
                }
                expect = false;
            }
            Tok::Id(v, _) if expect => {
                match toks.get(i + 1).map(|x| &x.k) {
                    Some(Tok::Dot) => return Err(forbid(format!("schema '{v}.*' forbidden"))),
                    Some(Tok::LParen) if !has_w(SAFE_FN, v) => {
                        return Err(forbid(format!("fn '{v}' forbidden")));
                    }
                    Some(Tok::LParen) => {}
                    _ if !allowed.contains(v) && !ctes.contains(v) => {
                        return Err(forbid(format!("table '{v}' disallowed")));
                    }
                    _ => {}
                }
                expect = false;
            }
            _ => {}
        }
    }
    Ok(())
}

fn is_scalar_from(toks: &[Token], idx: usize) -> bool {
    let mut d = 0i32;
    for j in (0..idx).rev() {
        match &toks[j].k {
            Tok::RParen => d += 1,
            Tok::LParen if d == 0 => {
                return matches!(j.checked_sub(1).and_then(|k| toks.get(k)).map(|t| &t.k), Some(Tok::Id(v, false)) if has_w(SCALAR_FROM, v));
            }
            Tok::LParen => d -= 1,
            _ => {}
        }
    }
    false
}

#[cfg(test)]
#[path = "host_sql_test.rs"]
mod tests;
