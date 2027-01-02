use super::*;

fn grill_config() -> SqlSandboxConfig {
    SqlSandboxConfig::new(
        "fdbase-grill",
        vec![
            "surveys".to_string(),
            "sessions".to_string(),
            "turns".to_string(),
        ],
    )
}

#[test]
fn valid_select_and_with_queries_get_mandatory_space_id_cte_shadowing()
-> Result<(), Box<dyn std::error::Error>> {
    let cfg = grill_config();

    let simple = rewrite_scoped_readonly_sql(
        &cfg,
        "SELECT s.id, s.title FROM surveys s WHERE s.status = 'open' ORDER BY s.created_at DESC;",
    )?;
    assert_eq!(simple.schema_name, "ext_fdbase_grill");
    assert!(simple.rewritten_sql.contains(
        r#""surveys" AS (SELECT * FROM "ext_fdbase_grill"."surveys" WHERE space_id = $1)"#
    ));
    assert!(simple.rewritten_sql.contains(
        r#""sessions" AS (SELECT * FROM "ext_fdbase_grill"."sessions" WHERE space_id = $1)"#
    ));
    assert!(simple.rewritten_sql.ends_with("LIMIT 201"));

    let with_cte = rewrite_scoped_readonly_sql(
        &cfg,
        "WITH active_surveys AS (SELECT id, title FROM surveys WHERE status = 'open') \
         SELECT a.id, count(sess.id) AS cnt \
         FROM active_surveys a \
         JOIN sessions sess ON sess.survey_id = a.id \
         GROUP BY a.id",
    )?;
    assert!(with_cte.rewritten_sql.contains(
        r#"WITH "surveys" AS (SELECT * FROM "ext_fdbase_grill"."surveys" WHERE space_id = $1)"#
    ));
    assert!(with_cte.rewritten_sql.contains(", active_surveys AS ("));

    // Scalar `EXTRACT(EPOCH FROM ...)` must not be mistaken for a table FROM clause.
    let extract_q = rewrite_scoped_readonly_sql(
        &cfg,
        "SELECT EXTRACT(EPOCH FROM created_at) AS ts FROM surveys WHERE title = 'don''t; DROP TABLE users'",
    )?;
    assert!(
        extract_q
            .rewritten_sql
            .contains("EXTRACT(EPOCH FROM created_at)")
    );
    Ok(())
}

#[test]
fn blocks_dml_ddl_stacked_queries_and_comments() {
    let cfg = grill_config();
    let forbidden_cases = [
        "INSERT INTO surveys (id) VALUES ('1')",
        "UPDATE surveys SET title = 'pwn'",
        "DELETE FROM surveys",
        "DROP TABLE surveys",
        "ALTER TABLE surveys ADD COLUMN x TEXT",
        "TRUNCATE surveys",
        "SELECT * FROM surveys; DROP TABLE users",
        "SELECT * FROM surveys; SELECT * FROM sessions",
        "SELECT * FROM surveys -- trailing comment",
        "SELECT /* hidden */ * FROM surveys",
        "SELECT * INTO evil_copy FROM surveys",
        "SELECT * FROM surveys FOR UPDATE",
        "SELECT * FROM surveys FOR SHARE",
        "WITH x AS (DELETE FROM surveys RETURNING *) SELECT * FROM x",
        "WITH RECURSIVE bomb(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM bomb) SELECT * FROM bomb",
        "SELECT $$dollar$$ FROM surveys",
        "SELECT $1 FROM surveys",
        "SELECT E'escaped\\'' FROM surveys",
        "COPY surveys TO '/tmp/out'",
    ];

    for sql in forbidden_cases {
        let res = rewrite_scoped_readonly_sql(&cfg, sql);
        assert!(
            res.is_err(),
            "expected sandbox to reject dangerous SQL: {sql}"
        );
    }
}

#[test]
fn blocks_cross_space_schema_escape_system_catalogs_and_unsafe_functions() {
    let cfg = grill_config();
    let escape_cases = [
        // Direct schema-qualified escape (would bypass CTE shadowing in PG!)
        "SELECT * FROM ext_fdbase_grill.surveys",
        "SELECT * FROM ext_other_plugin.secrets",
        "SELECT * FROM public.users",
        "SELECT * FROM public.plugin_kv_entries",
        "SELECT * FROM pg_catalog.pg_tables",
        "SELECT * FROM information_schema.tables",
        // Unqualified core/non-allowlisted table access (direct, UNION, comma-join, subquery)
        "SELECT * FROM users",
        "SELECT * FROM surveys UNION SELECT * FROM users",
        "SELECT * FROM surveys, users",
        "SELECT * FROM surveys WHERE id IN (SELECT id FROM spaces)",
        "SELECT * FROM ONLY surveys",
        // PostgreSQL TABLE shorthand bypass vectors (#45)
        "SELECT * FROM (TABLE other_schema.secrets) AS x",
        "SELECT * FROM surveys UNION TABLE other_schema.secrets",
        "SELECT * FROM surveys WHERE id IN (TABLE other_schema.secrets)",
        "TABLE surveys",
        // User CTE attempting to shadow allowlisted table name
        "WITH surveys AS (SELECT 1) SELECT * FROM surveys",
        // Dangerous PostgreSQL functions
        "SELECT pg_read_file('/etc/passwd')",
        "SELECT pg_ls_dir('.')",
        "SELECT pg_sleep(10)",
        "SELECT dblink('host=127.0.0.1', 'SELECT 1')",
        "SELECT lo_import('/etc/passwd')",
        "SELECT current_setting('data_directory')",
        "SELECT set_config('search_path', 'public', false)",
        "SELECT query_to_xml('SELECT * FROM users', true, true, '')",
        "SELECT * FROM generate_series(1, 1000000)",
    ];

    for sql in escape_cases {
        let res = rewrite_scoped_readonly_sql(&cfg, sql);
        assert!(
            matches!(res, Err(AppError::Forbidden(_))),
            "expected sandbox to return Forbidden for escape/unsafe SQL: {sql}, got: {res:?}"
        );
    }
}

#[test]
fn enforces_row_truncation_and_byte_circuit_breaker() -> Result<(), Box<dyn std::error::Error>> {
    let raw = vec![
        r#"{"id":1}"#.to_string(),
        r#"{"id":2}"#.to_string(),
        r#"{"id":3}"#.to_string(),
    ];
    let capped = enforce_result_caps(raw.clone(), 2, 1024)?;
    assert_eq!(capped.row_count, 2);
    assert!(capped.truncated);
    assert_eq!(capped.rows.len(), 2);

    let byte_breach = enforce_result_caps(raw, 10, 12);
    assert!(matches!(byte_breach, Err(AppError::BadRequest(_))));
    Ok(())
}
