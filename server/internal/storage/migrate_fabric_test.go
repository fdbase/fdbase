package storage

import (
	"context"
	"io/fs"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestMigrate_PG17_IntelligenceFabric0005(t *testing.T) {
	pool := openTestPG(t)
	ctx := context.Background()

	// 1. Run Migrate twice to ensure idempotent application of squashed 0001_init.sql.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("first Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("second Migrate failed: %v", err)
	}

	// Verify 0001_init.sql is recorded.
	var recorded bool
	if err := pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = '0001_init.sql')`,
	).Scan(&recorded); err != nil {
		t.Fatalf("check schema_migrations 0001: %v", err)
	}
	if !recorded {
		t.Fatalf("0001_init.sql was not recorded in schema_migrations")
	}

	// 2. Verify raw SQL idempotency: executing 0001_init.sql directly a second time
	// inside a transaction must succeed with zero errors and add 0 new tables.
	var beforeTableCount int
	if err := pool.QueryRow(ctx, `
		SELECT count(*)
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = current_schema()
		  AND c.relkind IN ('r', 'p')
		  AND NOT c.relispartition
	`).Scan(&beforeTableCount); err != nil {
		t.Fatalf("count tables before raw replay: %v", err)
	}

	sqlBytes, err := fs.ReadFile(migrationsFS, "migrations/0001_init.sql")
	if err != nil {
		t.Fatalf("read embedded 0001_init.sql: %v", err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin replay tx: %v", err)
	}
	if _, err := tx.Exec(ctx, string(sqlBytes)); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("direct idempotent replay of 0001_init.sql failed: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit replay tx: %v", err)
	}

	var afterTableCount int
	if err := pool.QueryRow(ctx, `
		SELECT count(*)
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = current_schema()
		  AND c.relkind IN ('r', 'p')
		  AND NOT c.relispartition
	`).Scan(&afterTableCount); err != nil {
		t.Fatalf("count tables after raw replay: %v", err)
	}
	if afterTableCount != beforeTableCount {
		t.Fatalf("0001_init.sql changed table count: before=%d after=%d", beforeTableCount, afterTableCount)
	}

	// 3. Verify all expected columns exist across the 4 evolved tables.
	expectedCols := map[string][]string{
		"model_providers": {
			"auth_mode",
			"extra_headers_enc",
			"compat_flags",
			"request_options",
			"health_status",
			"last_probe_at",
			"last_probe_latency_ms",
			"last_probe_error",
			"discovered_models",
			"revision",
		},
		"model_aliases": {
			"fallback_chain",
			"routing_strategy",
			"rate_limit_rpm",
			"rate_limit_tpm",
			"daily_budget_micros",
			"pricing_currency",
			"pricing_overrides",
			"model_capabilities",
		},
		"llm_usage_logs": {
			"reasoning_tokens",
			"cache_write_5m_tokens",
			"cache_write_1h_tokens",
			"cost_micros",
		},
		"agent_runs": {
			"execution_locality",
			"billing_mode",
			"external_session_id",
			"runner_meta",
		},
	}
	for tbl, cols := range expectedCols {
		for _, col := range cols {
			var exists bool
			if err := pool.QueryRow(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM information_schema.columns
					WHERE table_schema = current_schema()
					  AND table_name = $1
					  AND column_name = $2
				)
			`, tbl, col).Scan(&exists); err != nil {
				t.Fatalf("check column %s.%s: %v", tbl, col, err)
			}
			if !exists {
				t.Errorf("missing expected column %s.%s", tbl, col)
			}
		}
	}

	// 4. Verify idx_agent_runs_compute_node exists.
	var idxExists bool
	if err := pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM pg_indexes
			WHERE schemaname = current_schema()
			  AND tablename = 'agent_runs'
			  AND indexname = 'idx_agent_runs_compute_node'
		)
	`).Scan(&idxExists); err != nil {
		t.Fatalf("check idx_agent_runs_compute_node: %v", err)
	}
	if !idxExists {
		t.Fatalf("expected index idx_agent_runs_compute_node to exist")
	}

	// Lookup seeded org/space for constraint tests.
	var orgID, spaceID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations WHERE slug = 'default'`).Scan(&orgID); err != nil {
		t.Fatalf("lookup default org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = 'org-all'`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup org-all space: %v", err)
	}

	// 5. Verify model_providers protocol/auth_mode/health_status constraints.
	t.Run("model_providers_constraints", func(t *testing.T) {
		slug := "fabric-prov-" + uuid.NewString()[:8]
		var providerID string
		t.Cleanup(func() {
			_, _ = pool.Exec(ctx, `DELETE FROM model_providers WHERE org_id = $1::uuid AND slug LIKE $2`, orgID, slug+"%")
		})

		for _, proto := range []string{"openai", "openai_responses", "anthropic", "gemini", "bedrock", "vertex"} {
			s := slug + "-" + proto
			if err := pool.QueryRow(ctx, `
				INSERT INTO model_providers (org_id, slug, name, protocol, base_url, auth_mode, health_status, compat_flags, request_options, discovered_models)
				VALUES ($1::uuid, $2, 'Fabric Test', $3, 'https://example.invalid/v1', 'api_key', 'healthy', '{"supportsStore":true}'::jsonb, '{"timeoutMs":20000}'::jsonb, '[{"id":"m1"}]'::jsonb)
				RETURNING id::text
			`, orgID, s, proto).Scan(&providerID); err != nil {
				t.Fatalf("expected protocol %q to be accepted, got err: %v", proto, err)
			}
		}

		// Invalid protocol rejected.
		if _, err := pool.Exec(ctx, `
			INSERT INTO model_providers (org_id, slug, protocol, base_url)
			VALUES ($1::uuid, $2, 'invalid_proto', 'https://example.invalid')
		`, orgID, slug+"-bad-proto"); err == nil {
			t.Fatalf("expected invalid protocol to fail CHECK constraint")
		}

		// Invalid auth_mode rejected.
		if _, err := pool.Exec(ctx, `
			INSERT INTO model_providers (org_id, slug, protocol, base_url, auth_mode)
			VALUES ($1::uuid, $2, 'openai', 'https://example.invalid', 'bad_auth')
		`, orgID, slug+"-bad-auth"); err == nil {
			t.Fatalf("expected invalid auth_mode to fail CHECK constraint")
		}

		// Invalid health_status rejected.
		if _, err := pool.Exec(ctx, `
			INSERT INTO model_providers (org_id, slug, protocol, base_url, health_status)
			VALUES ($1::uuid, $2, 'openai', 'https://example.invalid', 'broken')
		`, orgID, slug+"-bad-health"); err == nil {
			t.Fatalf("expected invalid health_status to fail CHECK constraint")
		}

		// model_aliases constraints using last inserted providerID.
		aliasName := "fabric-alias-" + uuid.NewString()[:8]
		t.Cleanup(func() {
			_, _ = pool.Exec(ctx, `DELETE FROM model_aliases WHERE org_id = $1::uuid AND alias LIKE $2`, orgID, aliasName+"%")
		})
		if _, err := pool.Exec(ctx, `
			INSERT INTO model_aliases (
				org_id, alias, provider_id, upstream_model,
				fallback_chain, routing_strategy, rate_limit_rpm, rate_limit_tpm,
				daily_budget_micros, pricing_currency, pricing_overrides, model_capabilities
			)
			VALUES (
				$1::uuid, $2, $3::uuid, 'claude-sonnet-4',
				'[{"provider_id":"p2","model":"gpt-5"}]'::jsonb, 'failover', 60, 100000,
				5000000, 'CNY', '{"input_per_1m_micros":2000000}'::jsonb, '{"reasoning":true}'::jsonb
			)
		`, orgID, aliasName, providerID); err != nil {
			t.Fatalf("valid model_aliases insert failed: %v", err)
		}

		if _, err := pool.Exec(ctx, `
			INSERT INTO model_aliases (org_id, alias, provider_id, upstream_model, routing_strategy)
			VALUES ($1::uuid, $2, $3::uuid, 'm', 'unknown_strategy')
		`, orgID, aliasName+"-bad-strat", providerID); err == nil {
			t.Fatalf("expected invalid routing_strategy to fail CHECK constraint")
		}

		if _, err := pool.Exec(ctx, `
			INSERT INTO model_aliases (org_id, alias, provider_id, upstream_model, pricing_currency)
			VALUES ($1::uuid, $2, $3::uuid, 'm', 'EUR')
		`, orgID, aliasName+"-bad-curr", providerID); err == nil {
			t.Fatalf("expected invalid pricing_currency to fail CHECK constraint")
		}
	})

	// 6. Verify llm_usage_logs 6-dim tokens + cost_micros + currency check on partitioned table.
	t.Run("llm_usage_logs_6dim_and_currency", func(t *testing.T) {
		now := time.Now().UTC()
		var usageID int64
		t.Cleanup(func() {
			if usageID != 0 {
				_, _ = pool.Exec(ctx, `DELETE FROM llm_usage_logs WHERE id = $1`, usageID)
			}
		})
		if err := pool.QueryRow(ctx, `
			INSERT INTO llm_usage_logs (
				created_at, org_id, model, source,
				prompt_tokens, completion_tokens, cached_tokens,
				reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
				original_currency, fx_rate_snapshot, estimated_cost_cents, cost_micros
			)
			VALUES ($1, $2::uuid, 'deepseek-reasoner', 'gateway', 1000, 300, 200, 450, 100, 50, 'CNY', 7.25000000, 5, 51250)
			RETURNING id
		`, now, orgID).Scan(&usageID); err != nil {
			t.Fatalf("insert 6-dim llm_usage_logs failed: %v", err)
		}

		if _, err := pool.Exec(ctx, `
			INSERT INTO llm_usage_logs (created_at, org_id, original_currency)
			VALUES ($1, $2::uuid, 'GBP')
		`, now, orgID); err == nil {
			t.Fatalf("expected invalid original_currency 'GBP' to fail CHECK constraint")
		}
	})

	// 7. Verify agent_runs locality & billing_mode constraints.
	t.Run("agent_runs_fabric_constraints", func(t *testing.T) {
		convSlug := "fabric-conv-" + uuid.NewString()[:8]
		var convID string
		if err := pool.QueryRow(ctx, `
			INSERT INTO conversations (org_id, space_id, slug, title)
			VALUES ($1::uuid, $2::uuid, $3, 'Fabric Test Conv')
			RETURNING id::text
		`, orgID, spaceID, convSlug).Scan(&convID); err != nil {
			t.Fatalf("seed conversation: %v", err)
		}
		t.Cleanup(func() {
			_, _ = pool.Exec(ctx, `DELETE FROM agent_runs WHERE conversation_id = $1::uuid`, convID)
			_, _ = pool.Exec(ctx, `DELETE FROM conversations WHERE id = $1::uuid`, convID)
		})

		nodeID := uuid.NewString()
		if _, err := pool.Exec(ctx, `
			INSERT INTO agent_runs (
				org_id, space_id, conversation_id, compute_node_id, engine,
				execution_locality, billing_mode, external_session_id, runner_meta
			)
			VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'acp:opencode', 'remote_node', 'byos_subscription', 'sess-ext-1', '{"protocol":"acp-stdio"}'::jsonb)
		`, orgID, spaceID, convID, nodeID); err != nil {
			t.Fatalf("valid agent_runs insert failed: %v", err)
		}

		if _, err := pool.Exec(ctx, `
			INSERT INTO agent_runs (org_id, space_id, conversation_id, execution_locality)
			VALUES ($1::uuid, $2::uuid, $3::uuid, 'desktop_local')
		`, orgID, spaceID, convID); err != nil {
			t.Fatalf("expected execution_locality 'desktop_local' to be accepted, got: %v", err)
		}

		if _, err := pool.Exec(ctx, `
			INSERT INTO agent_runs (org_id, space_id, conversation_id, execution_locality)
			VALUES ($1::uuid, $2::uuid, $3::uuid, 'moon_base')
		`, orgID, spaceID, convID); err == nil {
			t.Fatalf("expected invalid execution_locality to fail CHECK constraint")
		}

		if _, err := pool.Exec(ctx, `
			INSERT INTO agent_runs (org_id, space_id, conversation_id, billing_mode)
			VALUES ($1::uuid, $2::uuid, $3::uuid, 'free_lunch')
		`, orgID, spaceID, convID); err == nil {
			t.Fatalf("expected invalid billing_mode to fail CHECK constraint")
		}
	})
}
