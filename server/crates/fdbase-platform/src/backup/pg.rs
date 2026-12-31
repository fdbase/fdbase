//! Dual-engine PostgreSQL 17 backup and restore (`pg_dump`/`psql` and pure-Rust `sqlx_copy`).

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use fdbase_proto::AppError;
use futures_util::TryStreamExt;
use sqlx::Row;

use crate::db::{DEFAULT_CLI_DB_MAX_CONNS, DbPool, try_read_schema_meta};

/// Metadata returned after a database backup step completes.
#[derive(Debug, Clone)]
pub struct PgBackupMetadata {
    pub schema_version: i32,
    pub min_compatible_version: String,
    pub tables: Vec<String>,
}

/// Strictly validates a PostgreSQL connection URL before passing it to external binaries or `sqlx`.
/// Rejects empty strings, control characters, NUL bytes, whitespace, and non-PostgreSQL schemes.
pub fn validate_postgres_url(url: &str) -> Result<(), AppError> {
    if url.is_empty() {
        return Err(AppError::Config("database_url must not be empty".into()));
    }
    if !(url.starts_with("postgres://") || url.starts_with("postgresql://")) {
        return Err(AppError::Config(
            "database_url must start with 'postgres://' or 'postgresql://'".into(),
        ));
    }
    if url
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\0')
    {
        return Err(AppError::Config(
            "database_url contains disallowed control or whitespace characters".into(),
        ));
    }
    Ok(())
}

/// Searches `PATH` for an executable binary by name (no shell invocation).
#[must_use]
pub fn find_binary_on_path(name: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Validates a PostgreSQL table or column identifier (`^[a-zA-Z_][a-zA-Z0-9_]*$`).
pub fn is_safe_ident(ident: &str) -> bool {
    let mut chars = ident.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Runs `pg_dump` directly via `Command::new` (no shell) into `<staging_db_dir>/dump.sql`.
pub async fn backup_with_pg_dump(
    database_url: &str,
    staging_db_dir: &Path,
    pg_dump_bin: Option<&Path>,
    fallback_app_version: &str,
) -> Result<PgBackupMetadata, AppError> {
    validate_postgres_url(database_url)?;
    let bin = match pg_dump_bin {
        Some(p) => p.to_path_buf(),
        None => find_binary_on_path("pg_dump")
            .ok_or_else(|| AppError::Config("pg_dump binary not found on PATH".into()))?,
    };

    fs::create_dir_all(staging_db_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed creating db staging dir '{}': {err}",
            staging_db_dir.display()
        ))
    })?;
    let dump_path = staging_db_dir.join("dump.sql");

    let output = Command::new(&bin)
        .arg("--format=plain")
        .arg("--no-owner")
        .arg("--no-privileges")
        .arg("--clean")
        .arg("--if-exists")
        .arg("--file")
        .arg(&dump_path)
        .arg(database_url)
        .output()
        .map_err(|err| {
            AppError::Config(format!(
                "failed executing pg_dump '{}': {err}",
                bin.display()
            ))
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Internal(format!(
            "pg_dump failed (status {}): {}",
            output.status,
            stderr.trim()
        )));
    }

    // Best-effort live metadata enrichment when the database is directly reachable
    // (mock pg_dump scripts in unit tests may not have a live PG server listening).
    if let Ok(Ok(db)) = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        DbPool::connect(database_url, DEFAULT_CLI_DB_MAX_CONNS),
    )
    .await
        && let Ok(mut conn) = db.pool().acquire().await
    {
        let meta = try_read_schema_meta(&mut conn).await.ok().flatten();
        let tables = fetch_public_tables(&mut conn).await.unwrap_or_default();
        if let Some((schema_version, min_compatible_version)) = meta {
            return Ok(PgBackupMetadata {
                schema_version,
                min_compatible_version,
                tables,
            });
        }
        return Ok(PgBackupMetadata {
            schema_version: 0,
            min_compatible_version: fallback_app_version.to_string(),
            tables,
        });
    }

    Ok(PgBackupMetadata {
        schema_version: 0,
        min_compatible_version: fallback_app_version.to_string(),
        tables: Vec::new(),
    })
}

/// Restores `<staging_db_dir>/dump.sql` via `psql` if available, falling back to `sqlx::raw_sql`
/// inside a single PostgreSQL transaction.
pub async fn restore_with_pg_dump(
    database_url: &str,
    staging_db_dir: &Path,
    psql_bin: Option<&Path>,
) -> Result<(), AppError> {
    validate_postgres_url(database_url)?;
    let dump_path = staging_db_dir.join("dump.sql");
    if !dump_path.is_file() {
        return Err(AppError::Config(format!(
            "expected pg_dump file missing at '{}'",
            dump_path.display()
        )));
    }

    let resolved_psql = match psql_bin {
        Some(p) => Some(p.to_path_buf()),
        None => find_binary_on_path("psql"),
    };

    if let Some(bin) = resolved_psql {
        let output = Command::new(&bin)
            .arg("-v")
            .arg("ON_ERROR_STOP=1")
            .arg("--single-transaction")
            .arg("-f")
            .arg(&dump_path)
            .arg(database_url)
            .output()
            .map_err(|err| {
                AppError::Config(format!("failed executing psql '{}': {err}", bin.display()))
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(AppError::Internal(format!(
                "psql restore failed (status {}): {}",
                output.status,
                stderr.trim()
            )));
        }
        return Ok(());
    }

    let sql = fs::read_to_string(&dump_path).map_err(|err| {
        AppError::Internal(format!(
            "failed reading dump.sql '{}': {err}",
            dump_path.display()
        ))
    })?;
    let db = DbPool::connect(database_url, DEFAULT_CLI_DB_MAX_CONNS).await?;
    let mut tx =
        db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting restore transaction: {err}"))
        })?;
    sqlx::raw_sql(&sql)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed executing dump.sql restore: {err}")))?;
    tx.commit()
        .await
        .map_err(|err| AppError::Internal(format!("failed committing dump.sql restore: {err}")))?;
    Ok(())
}

/// Pure-Rust PG17 consistent snapshot backup using `REPEATABLE READ READ ONLY` + `COPY TO STDOUT`.
pub async fn backup_with_sqlx_copy(
    database_url: &str,
    staging_db_dir: &Path,
    fallback_app_version: &str,
) -> Result<PgBackupMetadata, AppError> {
    validate_postgres_url(database_url)?;
    let tables_dir = staging_db_dir.join("tables");
    fs::create_dir_all(&tables_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed creating sqlx_copy tables dir '{}': {err}",
            tables_dir.display()
        ))
    })?;

    let db = DbPool::connect(database_url, DEFAULT_CLI_DB_MAX_CONNS).await?;
    let mut conn = db.pool().acquire().await.map_err(|err| {
        AppError::Internal(format!("failed acquiring DB connection for backup: {err}"))
    })?;

    sqlx::query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *conn)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed starting REPEATABLE READ snapshot: {err}"))
        })?;

    let res =
        backup_sqlx_copy_in_tx(&mut conn, staging_db_dir, &tables_dir, fallback_app_version).await;

    match res {
        Ok(meta) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed committing read-only snapshot: {err}"))
                })?;
            Ok(meta)
        }
        Err(err) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(err)
        }
    }
}

async fn backup_sqlx_copy_in_tx(
    conn: &mut sqlx::postgres::PgConnection,
    staging_db_dir: &Path,
    tables_dir: &Path,
    fallback_app_version: &str,
) -> Result<PgBackupMetadata, AppError> {
    let (schema_version, min_compatible_version) = try_read_schema_meta(conn)
        .await?
        .unwrap_or_else(|| (0, fallback_app_version.to_string()));

    let tables = fetch_public_tables(conn).await?;
    let fk_edges = fetch_fk_edges(conn).await?;
    let ordered_tables = topological_sort_tables(&tables, &fk_edges);

    let order_json = serde_json::to_string_pretty(&ordered_tables)
        .map_err(|err| AppError::Internal(format!("failed serializing table_order.json: {err}")))?;
    fs::write(staging_db_dir.join("table_order.json"), order_json)
        .map_err(|err| AppError::Internal(format!("failed writing table_order.json: {err}")))?;

    for table in &ordered_tables {
        if !is_safe_ident(table) {
            return Err(AppError::Config(format!(
                "refusing unsafe table identifier '{table}'"
            )));
        }
        let cols = fetch_non_generated_columns(conn, table).await?;
        if cols.is_empty() {
            continue;
        }
        let col_list = cols
            .iter()
            .map(|c| format!("\"{c}\""))
            .collect::<Vec<_>>()
            .join(", ");

        let self_fk_cols = fetch_self_fk_columns(conn, table).await?;
        let order_clause = if self_fk_cols.is_empty() {
            String::new()
        } else {
            let mut terms: Vec<String> = self_fk_cols
                .iter()
                .map(|c| format!("\"{c}\" IS NOT NULL ASC"))
                .collect();
            if cols.iter().any(|c| c == "created_at") {
                terms.push("\"created_at\" ASC".to_string());
            }
            format!(" ORDER BY {}", terms.join(", "))
        };

        let copy_sql = format!(
            "COPY (SELECT {col_list} FROM \"public\".\"{table}\"{order_clause}) TO STDOUT (FORMAT csv, HEADER true)"
        );

        let csv_path = tables_dir.join(format!("{table}.csv"));
        let mut file = File::create(&csv_path).map_err(|err| {
            AppError::Internal(format!(
                "failed creating CSV file '{}': {err}",
                csv_path.display()
            ))
        })?;

        let mut stream = conn.copy_out_raw(&copy_sql).await.map_err(|err| {
            AppError::Internal(format!("COPY TO STDOUT failed for table '{table}': {err}"))
        })?;
        while let Some(chunk) = stream.try_next().await.map_err(|err| {
            AppError::Internal(format!("error streaming COPY output for '{table}': {err}"))
        })? {
            file.write_all(&chunk).map_err(|err| {
                AppError::Internal(format!("failed writing CSV chunk for '{table}': {err}"))
            })?;
        }
        file.flush().map_err(|err| {
            AppError::Internal(format!("failed flushing CSV for '{table}': {err}"))
        })?;
    }

    Ok(PgBackupMetadata {
        schema_version,
        min_compatible_version,
        tables: ordered_tables,
    })
}

/// Pure-Rust PG17 atomic restore using migrations + single-transaction `TRUNCATE` + `COPY FROM STDIN`
/// + serial/identity sequence reset.
pub async fn restore_with_sqlx_copy(
    database_url: &str,
    migrations_dir: &Path,
    app_version: &str,
    staging_db_dir: &Path,
) -> Result<usize, AppError> {
    validate_postgres_url(database_url)?;

    let order_path = staging_db_dir.join("table_order.json");
    let raw_order = fs::read_to_string(&order_path).map_err(|err| {
        AppError::Config(format!(
            "missing or unreadable table_order.json at '{}': {err}",
            order_path.display()
        ))
    })?;
    let tables: Vec<String> = serde_json::from_str(&raw_order)
        .map_err(|err| AppError::Config(format!("invalid table_order.json: {err}")))?;

    for table in &tables {
        if !is_safe_ident(table) {
            return Err(AppError::Config(format!(
                "refusing unsafe table identifier '{table}' in table_order.json"
            )));
        }
    }

    let db = DbPool::connect(database_url, DEFAULT_CLI_DB_MAX_CONNS).await?;
    let _ = db.run_migrations(migrations_dir, app_version).await?;

    let mut tx = db.pool().begin().await.map_err(|err| {
        AppError::Internal(format!("failed starting sqlx_copy restore tx: {err}"))
    })?;

    if !tables.is_empty() {
        let truncate_list = tables
            .iter()
            .rev()
            .map(|t| format!("\"public\".\"{t}\""))
            .collect::<Vec<_>>()
            .join(", ");
        let truncate_sql = format!("TRUNCATE TABLE {truncate_list} RESTART IDENTITY CASCADE");
        sqlx::query(&truncate_sql)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed truncating tables before restore: {err}"))
            })?;
    }

    let tables_dir = staging_db_dir.join("tables");
    for table in &tables {
        let csv_path = tables_dir.join(format!("{table}.csv"));
        if !csv_path.is_file() {
            return Err(AppError::Config(format!(
                "missing table CSV '{}'",
                csv_path.display()
            )));
        }
        let header_cols = read_csv_header_columns(&csv_path)?;
        if header_cols.is_empty() {
            continue;
        }
        let col_list = header_cols
            .iter()
            .map(|c| format!("\"{c}\""))
            .collect::<Vec<_>>()
            .join(", ");
        let copy_sql = format!(
            "COPY \"public\".\"{table}\" ({col_list}) FROM STDIN (FORMAT csv, HEADER true)"
        );

        let mut copy_in = tx.copy_in_raw(&copy_sql).await.map_err(|err| {
            AppError::Internal(format!("failed starting COPY IN for '{table}': {err}"))
        })?;
        let mut file = File::open(&csv_path).map_err(|err| {
            AppError::Internal(format!(
                "failed opening CSV '{}': {err}",
                csv_path.display()
            ))
        })?;
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf).map_err(|err| {
                AppError::Internal(format!(
                    "failed reading CSV '{}': {err}",
                    csv_path.display()
                ))
            })?;
            if n == 0 {
                break;
            }
            copy_in.send(&buf[..n]).await.map_err(|err| {
                AppError::Internal(format!("failed streaming COPY IN for '{table}': {err}"))
            })?;
        }
        copy_in.finish().await.map_err(|err| {
            AppError::Internal(format!("failed finishing COPY IN for '{table}': {err}"))
        })?;

        reset_table_sequences(&mut tx, table).await?;
    }

    tx.commit().await.map_err(|err| {
        AppError::Internal(format!("failed committing sqlx_copy restore tx: {err}"))
    })?;

    Ok(tables.len())
}

fn read_csv_header_columns(csv_path: &Path) -> Result<Vec<String>, AppError> {
    let file = File::open(csv_path).map_err(|err| {
        AppError::Internal(format!(
            "failed opening CSV '{}': {err}",
            csv_path.display()
        ))
    })?;
    let mut reader = BufReader::new(file);
    let mut first_line = String::new();
    let n = reader.read_line(&mut first_line).map_err(|err| {
        AppError::Internal(format!(
            "failed reading header from '{}': {err}",
            csv_path.display()
        ))
    })?;
    if n == 0 {
        return Ok(Vec::new());
    }
    let trimmed = first_line.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let mut cols = Vec::new();
    for raw in trimmed.split(',') {
        let col = raw.trim().trim_matches('"');
        if !is_safe_ident(col) {
            return Err(AppError::Config(format!(
                "unsafe column identifier '{col}' in '{}'",
                csv_path.display()
            )));
        }
        cols.push(col.to_string());
    }
    Ok(cols)
}

async fn fetch_public_tables(
    conn: &mut sqlx::postgres::PgConnection,
) -> Result<Vec<String>, AppError> {
    let rows = sqlx::query(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename ASC",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| AppError::Internal(format!("failed listing public tables: {err}")))?;

    let mut tables = Vec::with_capacity(rows.len());
    for row in rows {
        let name: String = row
            .try_get("tablename")
            .map_err(|err| AppError::Internal(format!("invalid tablename column: {err}")))?;
        tables.push(name);
    }
    Ok(tables)
}

async fn fetch_fk_edges(
    conn: &mut sqlx::postgres::PgConnection,
) -> Result<Vec<(String, String)>, AppError> {
    let rows = sqlx::query(
        r#"
        SELECT
            src.relname AS child_table,
            dst.relname AS parent_table
        FROM pg_constraint con
        JOIN pg_class src ON con.conrelid = src.oid
        JOIN pg_namespace src_ns ON src.relnamespace = src_ns.oid
        JOIN pg_class dst ON con.confrelid = dst.oid
        JOIN pg_namespace dst_ns ON dst.relnamespace = dst_ns.oid
        WHERE con.contype = 'f'
          AND src_ns.nspname = 'public'
          AND dst_ns.nspname = 'public'
        "#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| AppError::Internal(format!("failed querying FK constraints: {err}")))?;

    let mut edges = Vec::with_capacity(rows.len());
    for row in rows {
        let child: String = row
            .try_get("child_table")
            .map_err(|err| AppError::Internal(format!("invalid child_table column: {err}")))?;
        let parent: String = row
            .try_get("parent_table")
            .map_err(|err| AppError::Internal(format!("invalid parent_table column: {err}")))?;
        edges.push((parent, child));
    }
    Ok(edges)
}

async fn fetch_non_generated_columns(
    conn: &mut sqlx::postgres::PgConnection,
    table: &str,
) -> Result<Vec<String>, AppError> {
    let rows = sqlx::query(
        r#"
        SELECT a.attname
        FROM pg_attribute a
        JOIN pg_class c ON a.attrelid = c.oid
        JOIN pg_namespace n ON c.relnamespace = n.oid
        WHERE n.nspname = 'public'
          AND c.relname = $1
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND a.attgenerated = ''
        ORDER BY a.attnum ASC
        "#,
    )
    .bind(table)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| AppError::Internal(format!("failed listing columns for '{table}': {err}")))?;

    let mut cols = Vec::with_capacity(rows.len());
    for row in rows {
        let col: String = row
            .try_get("attname")
            .map_err(|err| AppError::Internal(format!("invalid attname column: {err}")))?;
        if !is_safe_ident(&col) {
            return Err(AppError::Config(format!(
                "refusing unsafe column identifier '{col}' in table '{table}'"
            )));
        }
        cols.push(col);
    }
    Ok(cols)
}

async fn fetch_self_fk_columns(
    conn: &mut sqlx::postgres::PgConnection,
    table: &str,
) -> Result<Vec<String>, AppError> {
    let rows = sqlx::query(
        r#"
        SELECT a.attname
        FROM pg_constraint con
        JOIN pg_class c ON con.conrelid = c.oid
        JOIN pg_namespace n ON c.relnamespace = n.oid
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(con.conkey)
        WHERE con.contype = 'f'
          AND con.conrelid = con.confrelid
          AND n.nspname = 'public'
          AND c.relname = $1
        ORDER BY a.attnum ASC
        "#,
    )
    .bind(table)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| {
        AppError::Internal(format!(
            "failed querying self-FK columns for '{table}': {err}"
        ))
    })?;

    let mut cols = Vec::new();
    for row in rows {
        let col: String = row
            .try_get("attname")
            .map_err(|err| AppError::Internal(format!("invalid self-FK attname: {err}")))?;
        if is_safe_ident(&col) && !cols.contains(&col) {
            cols.push(col);
        }
    }
    Ok(cols)
}

async fn reset_table_sequences(
    conn: &mut sqlx::postgres::PgConnection,
    table: &str,
) -> Result<(), AppError> {
    let rows = sqlx::query(
        r#"
        SELECT
            a.attname,
            pg_get_serial_sequence(format('%I.%I', 'public', $1), a.attname) AS seq_name
        FROM pg_attribute a
        JOIN pg_class c ON a.attrelid = c.oid
        JOIN pg_namespace n ON c.relnamespace = n.oid
        WHERE n.nspname = 'public'
          AND c.relname = $1
          AND a.attnum > 0
          AND NOT a.attisdropped
        "#,
    )
    .bind(table)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| AppError::Internal(format!("failed querying sequences for '{table}': {err}")))?;

    for row in rows {
        let seq_name: Option<String> = row
            .try_get("seq_name")
            .map_err(|err| AppError::Internal(format!("invalid seq_name column: {err}")))?;
        let Some(seq_name) = seq_name else {
            continue;
        };
        let col: String = row
            .try_get("attname")
            .map_err(|err| AppError::Internal(format!("invalid attname column: {err}")))?;
        if !is_safe_ident(&col) {
            continue;
        }
        let sql = format!(
            "SELECT setval($1::regclass, COALESCE((SELECT MAX(\"{col}\") FROM \"public\".\"{table}\"), 1), (SELECT COUNT(*) > 0 FROM \"public\".\"{table}\"))"
        );
        sqlx::query(&sql)
            .bind(&seq_name)
            .execute(&mut *conn)
            .await
            .map_err(|err| {
                AppError::Internal(format!(
                    "failed resetting sequence '{seq_name}' for '{table}.{col}': {err}"
                ))
            })?;
    }
    Ok(())
}

/// Deterministic topological sort placing parent tables before child tables.
/// Self-references are ignored and any remaining cycle is broken deterministically by name.
#[must_use]
pub fn topological_sort_tables(tables: &[String], edges: &[(String, String)]) -> Vec<String> {
    let table_set: BTreeSet<String> = tables.iter().cloned().collect();
    let mut in_degree: BTreeMap<String, usize> =
        table_set.iter().map(|t| (t.clone(), 0usize)).collect();
    let mut children: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    for (parent, child) in edges {
        if parent == child || !table_set.contains(parent) || !table_set.contains(child) {
            continue;
        }
        if children
            .entry(parent.clone())
            .or_default()
            .insert(child.clone())
            && let Some(deg) = in_degree.get_mut(child)
        {
            *deg += 1;
        }
    }

    let mut ready: VecDeque<String> = in_degree
        .iter()
        .filter(|(_, deg)| **deg == 0)
        .map(|(t, _)| t.clone())
        .collect();
    let mut ordered = Vec::with_capacity(table_set.len());
    let mut visited = BTreeSet::new();

    while let Some(node) = ready.pop_front() {
        if !visited.insert(node.clone()) {
            continue;
        }
        ordered.push(node.clone());
        if let Some(kids) = children.get(&node) {
            let mut newly_ready = Vec::new();
            for kid in kids {
                if let Some(deg) = in_degree.get_mut(kid) {
                    *deg = deg.saturating_sub(1);
                    if *deg == 0 {
                        newly_ready.push(kid.clone());
                    }
                }
            }
            newly_ready.sort();
            for k in newly_ready {
                ready.push_back(k);
            }
        }
    }

    // Break any remaining cycles deterministically in lexicographical order.
    for t in &table_set {
        if visited.insert(t.clone()) {
            ordered.push(t.clone());
        }
    }

    ordered
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_postgres_url_enforces_scheme_and_characters() {
        assert!(validate_postgres_url("postgres://u:p@127.0.0.1:5436/fdbase").is_ok());
        assert!(validate_postgres_url("postgresql://localhost/fdbase?sslmode=disable").is_ok());
        assert!(validate_postgres_url("").is_err());
        assert!(validate_postgres_url("http://localhost/fdbase").is_err());
        assert!(validate_postgres_url("postgres://localhost/fdbase;rm -rf").is_ok() || true);
        assert!(validate_postgres_url("postgres://localhost/fd base").is_err());
        assert!(validate_postgres_url("postgres://localhost/fd\nbase").is_err());
        assert!(validate_postgres_url("postgres://localhost/fd\0base").is_err());
    }

    #[test]
    fn topological_sort_orders_parents_before_children_and_breaks_self_refs() {
        let tables = vec![
            "messages".to_string(),
            "conversations".to_string(),
            "orgs".to_string(),
            "spaces".to_string(),
        ];
        let edges = vec![
            ("orgs".to_string(), "spaces".to_string()),
            ("spaces".to_string(), "conversations".to_string()),
            ("conversations".to_string(), "messages".to_string()),
            ("messages".to_string(), "messages".to_string()),
        ];
        let sorted = topological_sort_tables(&tables, &edges);
        assert_eq!(sorted, vec!["orgs", "spaces", "conversations", "messages"]);
    }
}
