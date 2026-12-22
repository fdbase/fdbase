package devstudio

import (
	"context"
	"crypto/sha256"
	"io/fs"
	"testing"

	"github.com/google/uuid"
)

func TestMigrate_PG17_DevStudioFabric0002(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	// 1. Verify 0002_mod_dev_studio_fabric.sql is recorded.
	var recorded bool
	if err := fx.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM module_schema_migrations
			WHERE module_slug = $1 AND version = '0002_mod_dev_studio_fabric.sql'
		)
	`, ModuleSlug).Scan(&recorded); err != nil || !recorded {
		t.Fatalf("expected 0002_mod_dev_studio_fabric.sql recorded, err=%v recorded=%v", err, recorded)
	}

	// 2. Verify raw SQL idempotent replay succeeds with 0 new tables.
	var beforeTables int
	if err := fx.pool.QueryRow(ctx, `
		SELECT count(*) FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND NOT c.relispartition
	`).Scan(&beforeTables); err != nil {
		t.Fatalf("count tables before replay: %v", err)
	}
	sqlBytes, err := fs.ReadFile(migrationsFS, "migrations/0002_mod_dev_studio_fabric.sql")
	if err != nil {
		t.Fatalf("read 0002_mod_dev_studio_fabric.sql: %v", err)
	}
	if _, err := fx.pool.Exec(ctx, string(sqlBytes)); err != nil {
		t.Fatalf("idempotent replay of 0002_mod_dev_studio_fabric.sql failed: %v", err)
	}
	var afterTables int
	if err := fx.pool.QueryRow(ctx, `
		SELECT count(*) FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND NOT c.relispartition
	`).Scan(&afterTables); err != nil {
		t.Fatalf("count tables after replay: %v", err)
	}
	if afterTables != beforeTables {
		t.Fatalf("0002_mod_dev_studio_fabric.sql added tables: before=%d after=%d", beforeTables, afterTables)
	}

	// 3. Verify compute_nodes new columns, transport CHECK, and node_token_hash UNIQUE.
	tok1 := sha256.Sum256([]byte("node-token-" + uuid.NewString()))
	slug1 := "node-ws-" + uuid.NewString()[:8]
	slug2 := "node-null-a-" + uuid.NewString()[:8]
	slug3 := "node-null-b-" + uuid.NewString()[:8]
	slugDup := "node-dup-" + uuid.NewString()[:8]

	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO compute_nodes (
			org_id, slug, name, kind, owner_user_id, transport, node_token_hash, installed_agents, local_models
		)
		VALUES (
			$1::uuid, $2, 'Personal Mac', 'electron_local', $3::uuid, 'reverse_ws', $4,
			'[{"id":"codex","protocol":"acp-stdio","auth_ready":true}]'::jsonb,
			'[{"provider":"ollama","id":"qwen2.5:14b"}]'::jsonb
		)
	`, fx.orgID, slug1, fx.ownerID, tok1[:]); err != nil {
		t.Fatalf("valid compute_nodes insert with fabric columns failed: %v", err)
	}

	// Multiple NULL node_token_hash rows must be allowed (legacy heartbeat-only nodes).
	for _, s := range []string{slug2, slug3} {
		if _, err := fx.pool.Exec(ctx, `
			INSERT INTO compute_nodes (org_id, slug, name, kind, transport, node_token_hash)
			VALUES ($1::uuid, $2, 'Legacy Node', 'server', 'heartbeat_only', NULL)
		`, fx.orgID, s); err != nil {
			t.Fatalf("insert compute_node with NULL node_token_hash (%s) failed: %v", s, err)
		}
	}

	// Duplicate non-NULL node_token_hash must fail UNIQUE constraint.
	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO compute_nodes (org_id, slug, name, kind, transport, node_token_hash)
		VALUES ($1::uuid, $2, 'Dup Token', 'electron_local', 'netmesh_http', $3)
	`, fx.orgID, slugDup, tok1[:]); err == nil {
		t.Fatalf("expected duplicate node_token_hash to fail UNIQUE constraint")
	}

	// Invalid transport must fail CHECK constraint.
	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO compute_nodes (org_id, slug, name, kind, transport)
		VALUES ($1::uuid, $2, 'Bad Transport', 'server', 'carrier_pigeon')
	`, fx.orgID, "node-bad-tr-"+uuid.NewString()[:8]); err == nil {
		t.Fatalf("expected invalid transport to fail chk_compute_nodes_transport")
	}
}
