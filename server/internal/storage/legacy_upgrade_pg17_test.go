package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func createIsolatedTestPGDB(t *testing.T, prefix string) (*pgxpool.Pool, string) {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 integration test")
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	dbName := fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(rnd[:]))

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect admin PG: %v", err)
	}
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("CREATE DATABASE %s: %v", dbName, err)
	}
	adminPool.Close()

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanCancel()
		ap, err := pgxpool.New(cleanCtx, baseDSN)
		if err != nil {
			return
		}
		defer ap.Close()
		_, _ = ap.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse base DSN: %v", err)
	}
	u.Path = "/" + dbName
	dsn := u.String()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect isolated PG %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)
	return pool, dsn
}

func TestFreshCoreMigrations_ZeroL3Tables_ZeroPGVectorWarnings_PG17(t *testing.T) {
	pool, _ := createIsolatedTestPGDB(t, "fdbase_core_pure")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("core storage.Migrate failed: %v", err)
	}
	// Idempotent second run must succeed cleanly.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("second core storage.Migrate failed: %v", err)
	}

	// 1. Assert ZERO forbidden L3 tables exist in schema public.
	rows, err := pool.Query(ctx, `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)
	if err != nil {
		t.Fatalf("list pg_tables: %v", err)
	}
	defer rows.Close()
	existing := map[string]bool{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scan tablename: %v", err)
		}
		existing[name] = true
	}
	for _, tbl := range forbiddenCoreL3Tables {
		if existing[tbl] {
			t.Fatalf("fresh core migration must NOT create Layer 3 table %q (existing=%v)", tbl, existing)
		}
	}

	// 2. Assert ZERO pgvector extension created by core migrations.
	var hasVector bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'vector')`).Scan(&hasVector); err != nil {
		t.Fatalf("check pg_extension vector: %v", err)
	}
	if hasVector {
		t.Fatalf("fresh core migration must NOT install pgvector extension")
	}

	// 3. Assert MigrateCheck emits 0 pgvector warnings by default on bare kernel.
	rep, err := MigrateCheck(ctx, pool, MigrateCheckOptions{CurrentVersion: "0.3.0"})
	if err != nil {
		t.Fatalf("MigrateCheck failed: %v", err)
	}
	if !rep.OK {
		t.Fatalf("expected bare-kernel MigrateCheck OK=true, got %+v", rep)
	}
	for _, w := range rep.Warnings {
		if strings.Contains(strings.ToLower(w), "pgvector") || strings.Contains(strings.ToLower(w), "vector") {
			t.Fatalf("bare-kernel MigrateCheck emitted unexpected pgvector warning: %v", rep.Warnings)
		}
	}
	for _, c := range rep.Checks {
		if c.Name == "vector_extension" {
			t.Fatalf("bare-kernel MigrateCheck should skip vector_extension check unless CheckPGVector/RequirePGVector is set, got %+v", c)
		}
	}
}

func TestLegacyPreBoundaryUpgrade_ExpandAndContract_PG17(t *testing.T) {
	pool, _ := createIsolatedTestPGDB(t, "fdbase_legacy_upg")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// Step 1: Bootstrap schema then rewind 0008 and inject legacy pre-Issue-#17 L3 tables,
	// legacy physical FKs (approval_requests -> conversations/agent_runs), and legacy closed 5-kind CHECK.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("initial Migrate: %v", err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM schema_migrations WHERE version = '0008_core_boundaries_detach_fks.sql'`); err != nil {
		t.Fatalf("rewind 0008 migration record: %v", err)
	}

	legacyDDL := `
		CREATE TABLE IF NOT EXISTS im_channels (
			id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			slug TEXT NOT NULL,
			driver TEXT NOT NULL DEFAULT 'feishu',
			name TEXT NOT NULL DEFAULT 'Legacy Channel'
		);
		CREATE TABLE IF NOT EXISTS conversations (
			id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
			channel_id UUID REFERENCES im_channels(id) ON DELETE SET NULL,
			title TEXT NOT NULL DEFAULT 'Legacy Conv'
		);
		CREATE TABLE IF NOT EXISTS agent_runs (
			id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
			status TEXT NOT NULL DEFAULT 'completed'
		);
		ALTER TABLE approval_requests DROP CONSTRAINT IF EXISTS chk_approval_requests_kind_slug;
		ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_kind_check
			CHECK (kind IN ('extract_import', 'file_publish', 'destructive_tool', 'external_send', 'budget_override'));
		ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_conversation_id_fkey
			FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL;
		ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_run_id_fkey
			FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE SET NULL;
	`
	if _, err := pool.Exec(ctx, legacyDDL); err != nil {
		t.Fatalf("seed legacy pre-boundary schema: %v", err)
	}

	// Seed existing legacy rows that MUST survive the Expand-and-Contract upgrade intact.
	var orgID, spaceID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID); err != nil {
		t.Fatalf("lookup seeded org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces ORDER BY created_at ASC LIMIT 1`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup seeded space: %v", err)
	}
	convID := uuid.NewString()
	runID := uuid.NewString()
	apvID := uuid.NewString()
	if _, err := pool.Exec(ctx, `INSERT INTO conversations (id, org_id, space_id, title) VALUES ($1::uuid, $2::uuid, $3::uuid, 'Pre-Upgrade Thread')`, convID, orgID, spaceID); err != nil {
		t.Fatalf("seed legacy conversation: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO agent_runs (id, org_id, space_id, conversation_id, status) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'completed')`, runID, orgID, spaceID, convID); err != nil {
		t.Fatalf("seed legacy agent_run: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO approval_requests (id, org_id, space_id, conversation_id, run_id, kind, status)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'extract_import', 'pending')
	`, apvID, orgID, spaceID, convID, runID); err != nil {
		t.Fatalf("seed legacy approval_request: %v", err)
	}

	// Step 2: Run current core storage.Migrate (applies 0008_core_boundaries_detach_fks.sql).
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("Expand-and-Contract storage.Migrate failed: %v", err)
	}

	// Step 3: Verify legacy approval_requests row survived intact.
	var survivingKind string
	if err := pool.QueryRow(ctx, `SELECT kind FROM approval_requests WHERE id = $1::uuid`, apvID).Scan(&survivingKind); err != nil || survivingKind != "extract_import" {
		t.Fatalf("legacy approval_requests row lost or corrupted: kind=%q err=%v", survivingKind, err)
	}

	// Step 4: Verify ZERO physical FKs remain from approval_requests to conversations or agent_runs.
	var l3FKCount int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class rel ON rel.oid = c.conrelid
		JOIN pg_class frel ON frel.oid = c.confrelid
		WHERE c.contype = 'f'
		  AND rel.relname = 'approval_requests'
		  AND frel.relname IN ('conversations', 'agent_runs')
	`).Scan(&l3FKCount); err != nil {
		t.Fatalf("check remaining L1->L3 FKs: %v", err)
	}
	if l3FKCount != 0 {
		t.Fatalf("expected 0 physical FKs from approval_requests to L3 tables after 0008, got %d", l3FKCount)
	}

	// Step 5: Verify custom open namespaced kind inserts cleanly and unreferenced soft UUIDs succeed.
	customApvID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO approval_requests (id, org_id, space_id, conversation_id, run_id, kind, status)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'ext.billing.refund', 'pending')
	`, customApvID, orgID, spaceID, uuid.NewString(), uuid.NewString()); err != nil {
		t.Fatalf("expected open namespaced kind + soft UUID refs to succeed after 0008, got: %v", err)
	}
}
