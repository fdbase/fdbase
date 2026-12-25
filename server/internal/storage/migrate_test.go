package storage

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

var kernelTables26 = []string{
	// 1. Auth & Organization (6)
	"organizations",
	"departments",
	"users",
	"auth_sessions",
	"api_tokens",
	"user_identities",
	// 2. Spaces, Polymorphic Search & Share Links (6)
	"spaces",
	"space_grants",
	"space_files",
	"space_file_versions",
	"document_chunks",
	"share_links",
	// 3. Model Gateway & Partitioned Usage Ledger (3)
	"model_providers",
	"model_aliases",
	"llm_usage_logs",
	// 4. Multi-Dimensional Tables (7)
	"tables",
	"table_fields",
	"table_views",
	"table_records",
	"table_record_revisions",
	"table_record_links",
	"table_sequences",
	// 5. Core Agent Runs (1; conversations/participants/messages moved to external workspace-hub-chat plugin in ADR-0006 Stage 3A)
	"agent_runs",
	// 6. Approvals, Channels & Partitioned Audit (3)
	"approval_requests",
	"im_channels",
	"audit_logs",
}

func openTestPG(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping failed: %v", err)
	}
	return pool
}

func TestMigrate_PG17_MicrokernelSchema(t *testing.T) {
	pool := openTestPG(t)
	ctx := context.Background()

	// 1. Idempotent migration: running Migrate twice must succeed without error.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("first Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("second (idempotent) Migrate failed: %v", err)
	}

	// Verify squashed baseline migration is recorded.
	var exists bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = '0001_init.sql')`).Scan(&exists); err != nil {
		t.Fatalf("check schema_migrations 0001_init.sql: %v", err)
	}
	if !exists {
		t.Errorf("migration 0001_init.sql not recorded in schema_migrations")
	}

	// 2. Verify all 26 core+retained microkernel tables plus additive kernel tables exist (and legacy agent_sessions is gone).
	if len(kernelTables26) != 26 {
		t.Fatalf("expected 26 kernel tables in test list, got %d", len(kernelTables26))
	}
	for _, tbl := range append(append([]string{}, kernelTables26...), "auth_challenges", "space_folders", "table_staged_batches") {
		var reg *string
		if err := pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, "public."+tbl).Scan(&reg); err != nil {
			t.Fatalf("check table %s: %v", tbl, err)
		}
		if reg == nil || *reg == "" {
			t.Errorf("expected table public.%s to exist, but it does not", tbl)
		}
	}

	// Lookup seeded default org, admin user, and org-all space for integration subtests.
	var orgID, userID, spaceID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations WHERE slug = 'default'`).Scan(&orgID); err != nil {
		t.Fatalf("lookup seeded org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM users WHERE username = 'admin'`).Scan(&userID); err != nil {
		t.Fatalf("lookup seeded admin user: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = 'org-all'`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup seeded space: %v", err)
	}

	// 3. space_files soft-delete partial unique index test.
	t.Run("space_files_soft_delete_reinsert", func(t *testing.T) {
		relPath := fmt.Sprintf("test/soft-delete-%s.md", uuid.NewString())
		t.Cleanup(func() {
			_, _ = pool.Exec(ctx, `DELETE FROM space_files WHERE space_id = $1 AND rel_path = $2`, spaceID, relPath)
		})

		var firstID string
		if err := pool.QueryRow(ctx, `
			INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, sha256, refinery_tier, refinery_status)
			VALUES ($1, $2, 128, 'text/markdown', 'abc123', 'meta_only', 'done')
			RETURNING id::text
		`, spaceID, relPath).Scan(&firstID); err != nil {
			t.Fatalf("first insert into space_files failed: %v", err)
		}

		// Second active insert with the same (space_id, rel_path) must fail.
		var dupID string
		err := pool.QueryRow(ctx, `
			INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type)
			VALUES ($1, $2, 256, 'text/markdown')
			RETURNING id::text
		`, spaceID, relPath).Scan(&dupID)
		if err == nil {
			t.Fatalf("expected unique violation on duplicate active space_files row, got id=%s", dupID)
		}

		// Soft-delete the first row.
		if _, err := pool.Exec(ctx, `UPDATE space_files SET deleted_at = now() WHERE id = $1`, firstID); err != nil {
			t.Fatalf("soft delete space_files failed: %v", err)
		}

		// Re-inserting the same (space_id, rel_path) after soft-delete must succeed.
		var secondID string
		if err := pool.QueryRow(ctx, `
			INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, refinery_tier)
			VALUES ($1, $2, 512, 'text/markdown', 'full')
			RETURNING id::text
		`, spaceID, relPath).Scan(&secondID); err != nil {
			t.Fatalf("re-insert after soft delete failed: %v", err)
		}
		if secondID == firstID {
			t.Fatalf("expected distinct UUID for reinserted row, got same id %s", secondID)
		}
	})

	// 4. Monthly partitions for audit_logs and llm_usage_logs.
	t.Run("monthly_partitions_audit_and_llm_usage", func(t *testing.T) {
		now := time.Now().UTC()
		if err := EnsureMonthlyPartitions(ctx, pool, now); err != nil {
			t.Fatalf("EnsureMonthlyPartitions failed: %v", err)
		}
		// Idempotent re-call.
		if err := EnsureMonthlyPartitions(ctx, pool, now); err != nil {
			t.Fatalf("EnsureMonthlyPartitions second call failed: %v", err)
		}

		baseMonth := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
		for _, parent := range PartitionedTables {
			var relkind string
			if err := pool.QueryRow(ctx, `
				SELECT c.relkind::text
				FROM pg_class c
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public' AND c.relname = $1
			`, parent).Scan(&relkind); err != nil {
				t.Fatalf("check relkind for %s: %v", parent, err)
			}
			if relkind != "p" {
				t.Fatalf("expected %s to be partitioned table (relkind='p'), got %q", parent, relkind)
			}

			// Default partition + current month + next 3 months must all exist.
			expectedParts := []string{parent + "_default"}
			for offset := 0; offset <= MonthlyPartitionLookaheadMonths; offset++ {
				expectedParts = append(expectedParts, MonthlyPartitionName(parent, baseMonth.AddDate(0, offset, 0)))
			}
			for _, part := range expectedParts {
				var reg *string
				if err := pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, "public."+part).Scan(&reg); err != nil {
					t.Fatalf("check partition %s: %v", part, err)
				}
				if reg == nil || *reg == "" {
					t.Errorf("expected partition %s to exist", part)
				}
			}
		}

		// Verify audit_logs write routes to the current month partition.
		var auditID int64
		var auditPart string
		action := "test.partition." + uuid.NewString()
		t.Cleanup(func() {
			_, _ = pool.Exec(ctx, `DELETE FROM audit_logs WHERE id = $1`, auditID)
		})
		if err := pool.QueryRow(ctx, `
			INSERT INTO audit_logs (created_at, org_id, space_id, actor_type, actor_id, action, target_type, target_id, impact_metrics, detail)
			VALUES ($1, $2, $3::uuid, 'user', $4, $5, 'space', $6, '{"saved_minutes":5}'::jsonb, '{"ok":true}'::jsonb)
			RETURNING id, tableoid::regclass::text
		`, now, orgID, spaceID, userID, action, spaceID).Scan(&auditID, &auditPart); err != nil {
			t.Fatalf("insert into audit_logs failed: %v", err)
		}
		wantAuditPart := MonthlyPartitionName("audit_logs", baseMonth)
		if auditPart != wantAuditPart {
			t.Errorf("audit_logs row routed to %q, want %q", auditPart, wantAuditPart)
		}

		// Verify llm_usage_logs write routes to the current month partition.
		var usageID int64
		var usagePart string
		t.Cleanup(func() {
			_, _ = pool.Exec(ctx, `DELETE FROM llm_usage_logs WHERE id = $1`, usageID)
		})
		if err := pool.QueryRow(ctx, `
			INSERT INTO llm_usage_logs (
				created_at, org_id, user_id, space_id, model, source,
				prompt_tokens, completion_tokens, cached_tokens,
				original_currency, fx_rate_snapshot, estimated_cost_cents, is_estimated, latency_ms
			)
			VALUES ($1, $2, $3, $4, 'gpt-5', 'gateway', 1000, 250, 400, 'USD', 1.0, 12, false, 320)
			RETURNING id, tableoid::regclass::text
		`, now, orgID, userID, spaceID).Scan(&usageID, &usagePart); err != nil {
			t.Fatalf("insert into llm_usage_logs failed: %v", err)
		}
		wantUsagePart := MonthlyPartitionName("llm_usage_logs", baseMonth)
		if usagePart != wantUsagePart {
			t.Errorf("llm_usage_logs row routed to %q, want %q", usagePart, wantUsagePart)
		}

		// Verify far-future timestamp routes to DEFAULT fallback partition (and delete immediately).
		farFuture := baseMonth.AddDate(10, 0, 0)
		var fallbackID int64
		var fallbackPart string
		t.Cleanup(func() {
			_, _ = pool.Exec(ctx, `DELETE FROM llm_usage_logs WHERE id = $1`, fallbackID)
		})
		if err := pool.QueryRow(ctx, `
			INSERT INTO llm_usage_logs (created_at, org_id, source)
			VALUES ($1, $2, 'test_fallback')
			RETURNING id, tableoid::regclass::text
		`, farFuture, orgID).Scan(&fallbackID, &fallbackPart); err != nil {
			t.Fatalf("insert into llm_usage_logs default partition failed: %v", err)
		}
		if fallbackPart != "llm_usage_logs_default" {
			t.Errorf("far-future llm_usage_logs row routed to %q, want llm_usage_logs_default", fallbackPart)
		}
	})

	// 5. Pure SQL IMMUTABLE JSONB cast helpers.
	t.Run("immutable_jsonb_functions", func(t *testing.T) {
		for _, fn := range []string{"fdbase_jsonb_num", "fdbase_jsonb_text", "fdbase_jsonb_iso_utc"} {
			var provolatile, proparallel, lanname string
			var proisstrict bool
			if err := pool.QueryRow(ctx, `
				SELECT p.provolatile::text, p.proisstrict, p.proparallel::text, l.lanname
				FROM pg_proc p
				JOIN pg_namespace n ON n.oid = p.pronamespace
				JOIN pg_language l ON l.oid = p.prolang
				WHERE n.nspname = 'public' AND p.proname = $1
			`, fn).Scan(&provolatile, &proisstrict, &proparallel, &lanname); err != nil {
				t.Fatalf("inspect function %s: %v", fn, err)
			}
			if provolatile != "i" || !proisstrict || proparallel != "s" || lanname != "sql" {
				t.Errorf("function %s attributes = (volatile=%s strict=%v parallel=%s lang=%s), want (i, true, s, sql)",
					fn, provolatile, proisstrict, proparallel, lanname)
			}
		}

		// fdbase_jsonb_num checks
		var num1, num2 *string
		var numInvalid, numBool *string
		if err := pool.QueryRow(ctx, `
			SELECT
				fdbase_jsonb_num('123.45'::jsonb)::text,
				fdbase_jsonb_num('" -42.5 "'::jsonb)::text,
				fdbase_jsonb_num('"not-a-num"'::jsonb)::text,
				fdbase_jsonb_num('true'::jsonb)::text
		`).Scan(&num1, &num2, &numInvalid, &numBool); err != nil {
			t.Fatalf("query fdbase_jsonb_num: %v", err)
		}
		if num1 == nil || *num1 != "123.45" {
			t.Errorf("fdbase_jsonb_num(123.45) = %v, want 123.45", num1)
		}
		if num2 == nil || *num2 != "-42.5" {
			t.Errorf("fdbase_jsonb_num(' -42.5 ') = %v, want -42.5", num2)
		}
		if numInvalid != nil || numBool != nil {
			t.Errorf("expected NULL for non-numeric inputs, got %v / %v", numInvalid, numBool)
		}

		// fdbase_jsonb_text checks (including 512 char truncation)
		var txtStr, txtNum, txtBool, txtObj *string
		var truncLen int
		if err := pool.QueryRow(ctx, `
			SELECT
				fdbase_jsonb_text('"hello"'::jsonb),
				fdbase_jsonb_text('42'::jsonb),
				fdbase_jsonb_text('true'::jsonb),
				fdbase_jsonb_text('{"a":1}'::jsonb),
				length(fdbase_jsonb_text(to_jsonb(repeat('x', 600))))
		`).Scan(&txtStr, &txtNum, &txtBool, &txtObj, &truncLen); err != nil {
			t.Fatalf("query fdbase_jsonb_text: %v", err)
		}
		if txtStr == nil || *txtStr != "hello" || txtNum == nil || *txtNum != "42" || txtBool == nil || *txtBool != "true" {
			t.Errorf("unexpected fdbase_jsonb_text results: str=%v num=%v bool=%v", txtStr, txtNum, txtBool)
		}
		if txtObj != nil {
			t.Errorf("expected NULL for object in fdbase_jsonb_text, got %q", *txtObj)
		}
		if truncLen != 512 {
			t.Errorf("expected fdbase_jsonb_text to truncate to 512 chars, got %d", truncLen)
		}

		// fdbase_jsonb_iso_utc checks
		var isoDate, isoTS, isoOffset, isoBad *string
		if err := pool.QueryRow(ctx, `
			SELECT
				fdbase_jsonb_iso_utc('"2026-12-17"'::jsonb),
				fdbase_jsonb_iso_utc('"2026-12-17T08:30:00.123Z"'::jsonb),
				fdbase_jsonb_iso_utc('"2026-12-17T08:30:00+08:00"'::jsonb),
				fdbase_jsonb_iso_utc('"yesterday"'::jsonb)
		`).Scan(&isoDate, &isoTS, &isoOffset, &isoBad); err != nil {
			t.Fatalf("query fdbase_jsonb_iso_utc: %v", err)
		}
		if isoDate == nil || *isoDate != "2026-12-17" {
			t.Errorf("fdbase_jsonb_iso_utc(date) = %v, want 2026-12-17", isoDate)
		}
		if isoTS == nil || *isoTS != "2026-12-17T08:30:00.123Z" {
			t.Errorf("fdbase_jsonb_iso_utc(ts) = %v, want 2026-12-17T08:30:00.123Z", isoTS)
		}
		if isoOffset != nil || isoBad != nil {
			t.Errorf("expected NULL for non-UTC/invalid date, got %v / %v", isoOffset, isoBad)
		}
	})

	// 6. table_records LZ4 compression, autovacuum tuning, and insert/revision/sequence checks.
	t.Run("table_records_lz4_and_crud", func(t *testing.T) {
		for _, col := range []string{"data", "computed", "cell_sources"} {
			var comp string
			if err := pool.QueryRow(ctx, `
				SELECT a.attcompression::text
				FROM pg_attribute a
				JOIN pg_class c ON c.oid = a.attrelid
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public' AND c.relname = 'table_records' AND a.attname = $1
			`, col).Scan(&comp); err != nil {
				t.Fatalf("check attcompression for table_records.%s: %v", col, err)
			}
			if comp != "l" {
				t.Errorf("table_records.%s compression = %q, want 'l' (lz4)", col, comp)
			}
		}

		// Verify autovacuum_vacuum_scale_factor=0.05 on table_records and document_chunks.
		for _, tbl := range []string{"table_records", "document_chunks"} {
			var opts []string
			if err := pool.QueryRow(ctx, `
				SELECT COALESCE(c.reloptions, '{}')
				FROM pg_class c
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public' AND c.relname = $1
			`, tbl).Scan(&opts); err != nil {
				t.Fatalf("check reloptions for %s: %v", tbl, err)
			}
			found := false
			for _, o := range opts {
				if o == "autovacuum_vacuum_scale_factor=0.05" {
					found = true
				}
			}
			if !found {
				t.Errorf("table %s reloptions = %v, missing autovacuum_vacuum_scale_factor=0.05", tbl, opts)
			}
		}

		tableSlug := "test-orders-" + uuid.NewString()[:8]
		var tableID string
		t.Cleanup(func() {
			if tableID != "" {
				_, _ = pool.Exec(ctx, `DELETE FROM tables WHERE id = $1`, tableID)
			}
		})
		if err := pool.QueryRow(ctx, `
			INSERT INTO tables (org_id, space_id, slug, name, description, created_by)
			VALUES ($1, $2, $3, 'Test Orders', 'Integration test table', $4)
			RETURNING id::text
		`, orgID, spaceID, tableSlug, userID).Scan(&tableID); err != nil {
			t.Fatalf("insert into tables failed: %v", err)
		}

		if _, err := pool.Exec(ctx, `INSERT INTO table_sequences (table_id, last_value) VALUES ($1, 1)`, tableID); err != nil {
			t.Fatalf("insert into table_sequences failed: %v", err)
		}

		var recID string
		if err := pool.QueryRow(ctx, `
			INSERT INTO table_records (table_id, space_id, auto_number, data, computed, cell_sources, recalc_status, data_version, created_by, updated_by)
			VALUES (
				$1, $2, 1,
				'{"fld_sku":"SKU-001","fld_amount":199.5,"fld_currency":"USD"}'::jsonb,
				'{"fld_amount_cny":1436.4}'::jsonb,
				'{"fld_amount":{"source_uri":"fdb://org-all/vfs/file/demo#page=1","confidence":0.98}}'::jsonb,
				'idle', 1, $3, $3
			)
			RETURNING id::text
		`, tableID, spaceID, userID).Scan(&recID); err != nil {
			t.Fatalf("insert into table_records failed: %v", err)
		}

		var amount string
		if err := pool.QueryRow(ctx, `
			SELECT fdbase_jsonb_num(data -> 'fld_amount')::text
			FROM table_records
			WHERE id = $1
		`, recID).Scan(&amount); err != nil {
			t.Fatalf("query table_records with fdbase_jsonb_num failed: %v", err)
		}
		if amount != "199.5" {
			t.Errorf("queried fld_amount = %q, want 199.5", amount)
		}
	})

	// 7. document_chunks pure polymorphic source_uri writes (multi-provider, 0 ALTER TABLE).
	t.Run("document_chunks_polymorphic_source_uri", func(t *testing.T) {
		runTag := uuid.NewString()[:8]
		vfsURI := fmt.Sprintf("fdb://org-all/vfs/file/doc-%s", runTag)
		gitURI := fmt.Sprintf("fdb://org-all/ext:git-kb/code/repo@main:server/main.go?t=%s", runTag)
		jiraURI := fmt.Sprintf("fdb://org-all/ext:jira/issue/PROJ-%s", runTag)

		t.Cleanup(func() {
			_, _ = pool.Exec(ctx, `DELETE FROM document_chunks WHERE space_id = $1 AND source_uri = ANY($2)`,
				spaceID, []string{vfsURI, gitURI, jiraURI})
		})

		samples := []struct {
			provider string
			kind     string
			uri      string
			rev      string
			anchor   string
			content  string
		}{
			{"vfs", "file", vfsURI, "sha256:aaa", `{"page":3,"bbox":[10,20,300,40]}`, "Export invoice price quote"},
			{"ext:git-kb", "code", gitURI, "commit:deadbeef", `{"line_start":12,"line_end":45,"lang":"go"}`, "func main() { startServer() }"},
			{"ext:jira", "issue", jiraURI, "rev:42", `{"issue_key":"PROJ-1"}`, "Fix payment webhook idempotency"},
		}

		for _, s := range samples {
			if _, err := pool.Exec(ctx, `
				INSERT INTO document_chunks (
					space_id, source_provider, source_kind, source_uri, source_rev,
					chunk_index, heading_path, content, anchor_meta,
					embedding, embedding_dim, embedding_model, search_tokens
				)
				VALUES (
					$1, $2, $3, $4, $5,
					0, 'root', $6, $7::jsonb,
					'[0.1, 0.2, 0.3]'::vector, 3, 'test-embed-v1', to_tsvector('english', $6)
				)
			`, spaceID, s.provider, s.kind, s.uri, s.rev, s.content, s.anchor); err != nil {
				t.Fatalf("insert polymorphic document_chunk (%s/%s) failed: %v", s.provider, s.kind, err)
			}
		}

		// Duplicate (space_id, source_provider, source_uri, chunk_index) must fail.
		_, dupErr := pool.Exec(ctx, `
			INSERT INTO document_chunks (space_id, source_provider, source_kind, source_uri, chunk_index, content)
			VALUES ($1, 'ext:git-kb', 'code', $2, 0, 'duplicate')
		`, spaceID, gitURI)
		if dupErr == nil {
			t.Fatalf("expected unique violation on duplicate (space_id, source_provider, source_uri, chunk_index)")
		}

		// Verify FTS search_tokens GIN query matches inserted polymorphic chunk.
		var matchedURI string
		if err := pool.QueryRow(ctx, `
			SELECT source_uri
			FROM document_chunks
			WHERE space_id = $1
			  AND source_provider = 'ext:jira'
			  AND search_tokens @@ plainto_tsquery('english', 'webhook idempotency')
		`, spaceID).Scan(&matchedURI); err != nil {
			t.Fatalf("FTS lookup on polymorphic document_chunks failed: %v", err)
		}
		if matchedURI != jiraURI {
			t.Errorf("matched source_uri = %q, want %q", matchedURI, jiraURI)
		}
	})
}
