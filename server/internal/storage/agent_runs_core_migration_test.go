package storage

import (
	"context"
	"testing"

	"github.com/google/uuid"
)

// TestAgentRunsCoreMigration_DetachesLegacyFKsAndAllowsHeadlessPG17 verifies that
// 0013_agent_runs_core.sql:
//  1. Creates public.agent_runs in core migrations without any Layer 3 conversations tables.
//  2. Has ZERO physical foreign keys pointing to conversations or conversation_participants.
//  3. Allows NULL conversation_id for headless agent runs (workflows & /api/v1/agent/runs).
//  4. Cleanly drops legacy physical FKs and NOT NULL constraints on upgraded databases.
func TestAgentRunsCoreMigration_DetachesLegacyFKsAndAllowsHeadlessPG17(t *testing.T) {
	pool, _ := createIsolatedTestPGDB(t, "fdbase_agent_runs_core")
	ctx := context.Background()

	// Fresh core-only migration (no Layer 3 conversations tables exist).
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("Migrate fresh DB: %v", err)
	}

	var agentRunsExists, convsExists bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.agent_runs') IS NOT NULL, to_regclass('public.conversations') IS NOT NULL`).Scan(&agentRunsExists, &convsExists); err != nil {
		t.Fatalf("probe tables: %v", err)
	}
	if !agentRunsExists {
		t.Fatalf("expected public.agent_runs to be created by core migrations")
	}
	if convsExists {
		t.Fatalf("expected public.conversations NOT to exist on core-only DB")
	}

	// Verify zero FKs to conversations or conversation_participants.
	var badFKCount int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class rel ON rel.oid = c.conrelid
		JOIN pg_class ref ON ref.oid = c.confrelid
		JOIN pg_namespace n ON n.oid = rel.relnamespace
		WHERE n.nspname = 'public'
		  AND rel.relname = 'agent_runs'
		  AND c.contype = 'f'
		  AND ref.relname IN ('conversations', 'conversation_participants')
	`).Scan(&badFKCount); err != nil {
		t.Fatalf("query agent_runs FKs: %v", err)
	}
	if badFKCount != 0 {
		t.Fatalf("expected 0 physical FKs from agent_runs to conversations tables, got %d", badFKCount)
	}

	// Verify headless insert with conversation_id = NULL succeeds.
	var orgID, spaceID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations WHERE slug = 'default'`).Scan(&orgID); err != nil {
		t.Fatalf("lookup default org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = 'org-all'`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup org-all space: %v", err)
	}
	var headlessRunID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO agent_runs (org_id, space_id, conversation_id, engine, model_alias, mode, status)
		VALUES ($1::uuid, $2::uuid, NULL, 'pi', 'default', 'execute', 'queued')
		RETURNING id::text
	`, orgID, spaceID).Scan(&headlessRunID); err != nil {
		t.Fatalf("insert headless agent_run with NULL conversation_id failed: %v", err)
	}
	if headlessRunID == "" {
		t.Fatalf("expected non-empty headless run ID")
	}

	// Simulate an upgraded legacy DB where agent_runs had physical FKs to conversations &
	// conversation_participants and NOT NULL on conversation_id, then re-run 0013 migration.
	upgradePool, _ := createIsolatedTestPGDB(t, "fdbase_agent_runs_upgrade")
	if err := Migrate(ctx, upgradePool); err != nil {
		t.Fatalf("Migrate upgrade DB: %v", err)
	}
	// Reset migration 0013 and recreate legacy FKs to prove idempotent detach on upgrade.
	if _, err := upgradePool.Exec(ctx, `
		DELETE FROM schema_migrations WHERE version = '0013_agent_runs_core.sql';
		CREATE TABLE IF NOT EXISTS conversations (id UUID PRIMARY KEY DEFAULT gen_random_uuid());
		CREATE TABLE IF NOT EXISTS conversation_participants (id UUID PRIMARY KEY DEFAULT gen_random_uuid());
		ALTER TABLE agent_runs ALTER COLUMN conversation_id SET NOT NULL;
		ALTER TABLE agent_runs ADD CONSTRAINT fk_legacy_agent_runs_conv FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE;
		ALTER TABLE agent_runs ADD CONSTRAINT fk_legacy_agent_runs_part FOREIGN KEY (participant_id) REFERENCES conversation_participants(id) ON DELETE SET NULL;
	`); err != nil {
		t.Fatalf("simulate legacy agent_runs FKs: %v", err)
	}
	if err := Migrate(ctx, upgradePool); err != nil {
		t.Fatalf("re-run Migrate to apply 0013 upgrade: %v", err)
	}
	if err := upgradePool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class rel ON rel.oid = c.conrelid
		JOIN pg_class ref ON ref.oid = c.confrelid
		JOIN pg_namespace n ON n.oid = rel.relnamespace
		WHERE n.nspname = 'public'
		  AND rel.relname = 'agent_runs'
		  AND c.contype = 'f'
		  AND ref.relname IN ('conversations', 'conversation_participants')
	`).Scan(&badFKCount); err != nil {
		t.Fatalf("query upgraded agent_runs FKs: %v", err)
	}
	if badFKCount != 0 {
		t.Fatalf("expected 0 legacy physical FKs remaining after 0013 upgrade, got %d", badFKCount)
	}

	// Verify headless insert with arbitrary external conversation_id (not in conversations table) AND NULL both succeed.
	var upgOrgID, upgSpaceID string
	if err := upgradePool.QueryRow(ctx, `SELECT id::text FROM organizations WHERE slug = 'default'`).Scan(&upgOrgID); err != nil {
		t.Fatalf("lookup upgrade default org: %v", err)
	}
	if err := upgradePool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = 'org-all'`).Scan(&upgSpaceID); err != nil {
		t.Fatalf("lookup upgrade org-all space: %v", err)
	}
	if _, err := upgradePool.Exec(ctx, `
		INSERT INTO agent_runs (org_id, space_id, conversation_id, status)
		VALUES ($1::uuid, $2::uuid, NULL, 'queued'),
		       ($1::uuid, $2::uuid, $3::uuid, 'running')
	`, upgOrgID, upgSpaceID, uuid.NewString()); err != nil {
		t.Fatalf("expected NULL and detached conversation_id inserts after upgrade, got: %v", err)
	}
}
