package agentrooms

import (
	"context"
	"io/fs"
	"testing"

	"github.com/google/uuid"
)

func TestMigrate_PG17_AgentRoomsFabric0002(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	// 1. Verify 0002_mod_agent_rooms_fabric.sql is recorded.
	var recorded bool
	if err := fx.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM module_schema_migrations
			WHERE module_slug = $1 AND version = '0002_mod_agent_rooms_fabric.sql'
		)
	`, ModuleSlug).Scan(&recorded); err != nil || !recorded {
		t.Fatalf("expected 0002_mod_agent_rooms_fabric.sql recorded, err=%v recorded=%v", err, recorded)
	}

	// 2. Verify raw SQL idempotent replay succeeds with 0 new tables.
	// Scope table check to agentrooms-owned tables (agent_*) so parallel package
	// migrations on a shared test database cannot race with the table count.
	var beforeTables int
	if err := fx.pool.QueryRow(ctx, `
		SELECT count(*) FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = current_schema()
		  AND c.relkind IN ('r', 'p')
		  AND NOT c.relispartition
		  AND c.relname LIKE 'agent_%'
	`).Scan(&beforeTables); err != nil {
		t.Fatalf("count tables before replay: %v", err)
	}
	sqlBytes, err := fs.ReadFile(migrationsFS, "migrations/0002_mod_agent_rooms_fabric.sql")
	if err != nil {
		t.Fatalf("read 0002_mod_agent_rooms_fabric.sql: %v", err)
	}
	if _, err := fx.pool.Exec(ctx, string(sqlBytes)); err != nil {
		t.Fatalf("idempotent replay of 0002_mod_agent_rooms_fabric.sql failed: %v", err)
	}
	var afterTables int
	if err := fx.pool.QueryRow(ctx, `
		SELECT count(*) FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = current_schema()
		  AND c.relkind IN ('r', 'p')
		  AND NOT c.relispartition
		  AND c.relname LIKE 'agent_%'
	`).Scan(&afterTables); err != nil {
		t.Fatalf("count tables after replay: %v", err)
	}
	if afterTables != beforeTables {
		t.Fatalf("0002_mod_agent_rooms_fabric.sql added tables: before=%d after=%d", beforeTables, afterTables)
	}

	// 3. Verify engine regex accepts legacy + new ACP/CLI engines and rejects invalid ones.
	validEngines := []string{
		"pi",
		"mcp",
		"webhook",
		"acp:opencode",
		"acp:codex",
		"acp:omp",
		"acp:claude",
		"acp:dsh",
		"acp:goose",
		"acp:gemini",
		"acp:qwen",
		"acp:agy",
		"cli:codex_local-1",
	}
	for _, eng := range validEngines {
		slug := "eng-" + uuid.NewString()[:8]
		if _, err := fx.pool.Exec(ctx, `
			INSERT INTO agent_profiles (org_id, space_id, slug, name, kind, engine, billing_mode, node_selector)
			VALUES ($1::uuid, $2::uuid, $3, 'Test', 'external_acp', $4, 'byos_subscription', '{"node_slug":"mac-studio"}'::jsonb)
		`, fx.orgID, fx.spaceID, slug, eng); err != nil {
			t.Fatalf("expected engine %q to be accepted, got err: %v", eng, err)
		}
	}

	invalidEngines := []string{
		"",
		"acp:",
		"acp:UPPER",
		"acp:bad;cmd",
		"ssh:root",
		"cli:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", // 33 chars (>32)
	}
	for _, eng := range invalidEngines {
		slug := "bad-eng-" + uuid.NewString()[:8]
		if _, err := fx.pool.Exec(ctx, `
			INSERT INTO agent_profiles (org_id, space_id, slug, name, kind, engine)
			VALUES ($1::uuid, $2::uuid, $3, 'Bad', 'external_acp', $4)
		`, fx.orgID, fx.spaceID, slug, eng); err == nil {
			t.Fatalf("expected invalid engine %q to be rejected by chk_agent_profiles_engine", eng)
		}
	}

	// 4. Verify billing_mode CHECK constraint.
	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO agent_profiles (org_id, space_id, slug, name, kind, engine, billing_mode)
		VALUES ($1::uuid, $2::uuid, $3, 'BadBilling', 'internal', 'pi', 'invalid_billing')
	`, fx.orgID, fx.spaceID, "bad-bill-"+uuid.NewString()[:8]); err == nil {
		t.Fatalf("expected invalid billing_mode to be rejected by chk_agent_profiles_billing_mode")
	}
}
