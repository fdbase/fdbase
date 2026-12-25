package ops

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAuditChain16Shards_PG17_V1LegacyCompatibilityAndV2Upgrade(t *testing.T) {
	pool, orgID := openTempAuditPG(t)
	ctx := context.Background()

	// 1. Seed 3 legacy v1 rows on chain_shard = 0 (simulating pre-0013 upgraded database).
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs DISABLE TRIGGER ALL`); err != nil {
		t.Fatalf("disable triggers: %v", err)
	}
	prevHash := AuditChainGenesisHash
	var lastID int64
	var lastCreated time.Time
	for seq := int64(1); seq <= 3; seq++ {
		var (
			id           int64
			createdAt    time.Time
			createdAtUTC string
		)
		action := fmt.Sprintf("legacy.v1.step_%d", seq)
		if err := pool.QueryRow(ctx, `
			INSERT INTO audit_logs (
				created_at, org_id, actor_type, actor_id, action,
				chain_shard, chain_seq, prev_hash, entry_hash
			) VALUES (
				now() - make_interval(mins => $4), $1::uuid, 'system', 'legacy-bot', $2,
				0, $3, $5, 'pending'
			)
			RETURNING id, created_at, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
		`, orgID, action, seq, int(10-seq), prevHash).Scan(&id, &createdAt, &createdAtUTC); err != nil {
			t.Fatalf("seed legacy v1 row %d: %v", seq, err)
		}
		entryHash := computeAuditEntryHashV1(
			seq, prevHash, id, createdAtUTC, orgID, "",
			"system", "legacy-bot", action, "", "", "", "", "",
		)
		if _, err := pool.Exec(ctx, `UPDATE audit_logs SET entry_hash = $1 WHERE id = $2`, entryHash, id); err != nil {
			t.Fatalf("set legacy v1 entry_hash %d: %v", seq, err)
		}
		prevHash = entryHash
		lastID = id
		lastCreated = createdAt
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO audit_log_chain_heads (org_id, chain_shard, last_seq, last_id, last_created_at, last_entry_hash)
		VALUES ($1::uuid, 0, 3, $2, $3, $4)
	`, orgID, lastID, lastCreated, prevHash); err != nil {
		t.Fatalf("seed legacy shard 0 head: %v", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs ENABLE TRIGGER ALL`); err != nil {
		t.Fatalf("re-enable triggers: %v", err)
	}

	// Verify pure v1 chain passes cleanly.
	verV1, err := VerifyAuditChain(ctx, pool, orgID)
	if err != nil || !verV1.Valid || verV1.CheckedEntries != 3 || verV1.ActiveShards != 1 {
		t.Fatalf("expected valid legacy v1 chain, got ver=%+v err=%v", verV1, err)
	}
	if len(verV1.Shards) != 1 || verV1.Shards[0].V1Entries != 3 || verV1.Shards[0].V2Entries != 0 {
		t.Fatalf("expected shard 0 with 3 v1 entries, got %+v", verV1.Shards)
	}

	// 2. Append 64 concurrent v2 entries across 16 workers -> must distribute across multiple shards
	//    and seamlessly continue shard 0 from seq 4 with v2 format.
	const workers = 16
	const perWorker = 4
	var wg sync.WaitGroup
	errCh := make(chan error, workers*perWorker)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(wid int) {
			defer wg.Done()
			for j := 0; j < perWorker; j++ {
				errCh <- RecordAudit(ctx, pool, AuditWriteInput{
					OrgID:     orgID,
					ActorType: "user",
					ActorID:   fmt.Sprintf("worker-%d", wid),
					Action:    fmt.Sprintf("v2.concurrent.%d.%d", wid, j),
					Detail:    map[string]any{"w": wid, "j": j},
				})
			}
		}(w)
	}
	wg.Wait()
	close(errCh)
	for e := range errCh {
		if e != nil {
			t.Fatalf("concurrent v2 RecordAudit failed: %v", e)
		}
	}

	verMixed, err := VerifyAuditChain(ctx, pool, orgID)
	if err != nil {
		t.Fatalf("VerifyAuditChain mixed v1+v2 error: %v", err)
	}
	if !verMixed.Valid {
		t.Fatalf("expected valid mixed v1+v2 sharded chain, got %+v", verMixed)
	}
	if verMixed.CheckedEntries != 3+workers*perWorker {
		t.Fatalf("CheckedEntries = %d, want %d", verMixed.CheckedEntries, 3+workers*perWorker)
	}
	if verMixed.ActiveShards < 8 {
		t.Fatalf("expected wide 16-shard distribution (>= 8 active shards for 64 inserts), got %d", verMixed.ActiveShards)
	}
	if verMixed.MerkleRoot == "" {
		t.Fatalf("expected non-empty MerkleRoot")
	}

	// Verify shard 0 has preserved v1 entries and any new entries on shard 0 are v2.
	foundShard0 := false
	for _, st := range verMixed.Shards {
		if st.ChainShard == 0 {
			foundShard0 = true
			if st.V1Entries != 3 {
				t.Fatalf("shard 0 V1Entries = %d, want 3", st.V1Entries)
			}
		} else if st.V1Entries != 0 {
			t.Fatalf("non-zero shard %d must never accept v1 entries, got %d", st.ChainShard, st.V1Entries)
		}
	}
	if !foundShard0 {
		t.Fatalf("expected shard 0 in verification report")
	}

	// 3. Downgrade attack test: forge a v1 hash on a non-zero shard -> MUST be rejected!
	var targetShard int16
	var targetID int64
	var targetSeq int64
	var targetPrev, targetCreatedUTC, targetActorType, targetActorID, targetAction, targetDetail string
	if err := pool.QueryRow(ctx, `
		SELECT id, chain_shard, chain_seq, prev_hash,
		       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
		       actor_type, actor_id, action, COALESCE(detail::text, '')
		FROM audit_logs
		WHERE org_id = $1::uuid AND chain_shard > 0 AND chain_seq = 1
		LIMIT 1
	`, orgID).Scan(&targetID, &targetShard, &targetSeq, &targetPrev, &targetCreatedUTC, &targetActorType, &targetActorID, &targetAction, &targetDetail); err != nil {
		t.Fatalf("find non-zero shard row: %v", err)
	}
	forgedV1Hash := computeAuditEntryHashV1(
		targetSeq, targetPrev, targetID, targetCreatedUTC, orgID, "",
		targetActorType, targetActorID, targetAction, "", "", "", targetDetail, "",
	)
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs DISABLE TRIGGER trg_audit_logs_immutable`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE audit_logs SET entry_hash = $1 WHERE id = $2`, forgedV1Hash, targetID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs ENABLE TRIGGER trg_audit_logs_immutable`); err != nil {
		t.Fatal(err)
	}

	verDowngrade, err := VerifyAuditChain(ctx, pool, orgID)
	if err != nil || verDowngrade.Valid || verDowngrade.BrokenEntryID != targetID || verDowngrade.BrokenChainShard != targetShard {
		t.Fatalf("SECURITY: expected v1 hash downgrade on shard %d to fail verification, got ver=%+v err=%v", targetShard, verDowngrade, err)
	}
}

func TestAuditMerkleEpochs_PG17_AnchorVerifyLoopAndRollbackDetection(t *testing.T) {
	pool, orgID := openTempAuditPG(t)
	ctx := context.Background()
	svc := NewAuditService(pool)

	// Empty org anchor is a clean no-op.
	emptyEp, err := svc.AnchorMerkleEpoch(ctx, orgID)
	if err != nil || emptyEp.EpochSeq != 0 {
		t.Fatalf("expected empty epoch for org with no logs, got ep=%+v err=%v", emptyEp, err)
	}

	// Write 12 entries and anchor epoch 1.
	for i := 0; i < 12; i++ {
		if err := svc.RecordStrict(ctx, AuditWriteInput{
			OrgID:     orgID,
			ActorType: "system",
			ActorID:   "merkle-test",
			Action:    fmt.Sprintf("merkle.step_%d", i),
		}); err != nil {
			t.Fatalf("RecordStrict %d: %v", i, err)
		}
	}

	ep1, err := svc.AnchorMerkleEpoch(ctx, orgID)
	if err != nil || ep1.EpochSeq != 1 || ep1.TotalEntries != 12 || ep1.MerkleRoot == "" {
		t.Fatalf("AnchorMerkleEpoch #1 unexpected: ep=%+v err=%v", ep1, err)
	}

	// Re-anchoring with no new entries is idempotent (does not create epoch 2).
	ep1Dup, err := svc.AnchorMerkleEpoch(ctx, orgID)
	if err != nil || ep1Dup.EpochSeq != 1 || ep1Dup.MerkleRoot != ep1.MerkleRoot {
		t.Fatalf("expected idempotent epoch 1, got ep=%+v err=%v", ep1Dup, err)
	}

	// Write 5 more entries and let periodic loop anchor epoch 2.
	for i := 12; i < 17; i++ {
		if err := svc.RecordStrict(ctx, AuditWriteInput{
			OrgID:     orgID,
			ActorType: "system",
			ActorID:   "merkle-test",
			Action:    fmt.Sprintf("merkle.step_%d", i),
		}); err != nil {
			t.Fatalf("RecordStrict %d: %v", i, err)
		}
	}

	stopLoop := svc.StartMerkleEpochLoop(ctx, 25*time.Millisecond)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		ev, err := svc.VerifyMerkleEpochs(ctx, orgID)
		if err == nil && ev.Valid && ev.CheckedEpochs >= 2 && ev.LastEpochSeq == 2 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	stopLoop()

	ev, err := svc.VerifyMerkleEpochs(ctx, orgID)
	if err != nil || !ev.Valid || ev.CheckedEpochs != 2 || ev.LastEpochSeq != 2 {
		t.Fatalf("VerifyMerkleEpochs expected 2 valid epochs, got ev=%+v err=%v", ev, err)
	}

	// Coordinated rollback attack: delete ALL rows of one anchored shard AND its chain head ->
	// VerifyAuditMerkleEpochs MUST still detect missing anchored entry!
	var victimShard int16
	if err := pool.QueryRow(ctx, `
		SELECT chain_shard FROM audit_log_chain_heads WHERE org_id = $1::uuid ORDER BY chain_shard ASC LIMIT 1
	`, orgID).Scan(&victimShard); err != nil {
		t.Fatalf("pick victim shard: %v", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs DISABLE TRIGGER trg_audit_logs_immutable`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM audit_logs WHERE org_id = $1::uuid AND chain_shard = $2`, orgID, victimShard); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM audit_log_chain_heads WHERE org_id = $1::uuid AND chain_shard = $2`, orgID, victimShard); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs ENABLE TRIGGER trg_audit_logs_immutable`); err != nil {
		t.Fatal(err)
	}

	evBroken, err := svc.VerifyMerkleEpochs(ctx, orgID)
	if err != nil || evBroken.Valid || !strings.Contains(evBroken.BrokenReason, "anchored entry missing") {
		t.Fatalf("SECURITY: expected Merkle epoch to detect coordinated rollback on shard %d, got ev=%+v err=%v", victimShard, evBroken, err)
	}
}

func TestMetricsCollector_PG17_ReadsBudgetRollupsWithoutScan(t *testing.T) {
	pool, orgID := openTempAuditPG(t)
	ctx := context.Background()

	// Seed ONLY llm_budget_rollups (0 rows in llm_usage_logs) to prove MetricsCollector reads rollups.
	if _, err := pool.Exec(ctx, `
		INSERT INTO llm_budget_rollups (
			org_id, scope_type, scope_key, period_key,
			request_count, prompt_tokens, completion_tokens, cached_tokens,
			cost_micros, cost_cents
		) VALUES ($1::uuid, 'org_total', $1, 'all', 42, 12345, 6789, 1111, 550000, 55)
	`, orgID); err != nil {
		t.Fatalf("seed llm_budget_rollups: %v", err)
	}

	mc := NewMetricsCollector(MetricsConfig{
		Pool:    pool,
		DataDir: t.TempDir(),
	})
	body := mc.Render(ctx)
	for _, want := range []string{
		`fdbase_gateway_tokens_total{kind="prompt"} 12345`,
		`fdbase_gateway_tokens_total{kind="completion"} 6789`,
		`fdbase_gateway_tokens_total{kind="cached"} 1111`,
		`fdbase_gateway_cost_cents_total 55`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("expected %q in Prometheus metrics from llm_budget_rollups, got:\n%s", want, body)
		}
	}
}

func BenchmarkAuditLogs_PG17_16ShardConcurrentWrites(b *testing.B) {
	pool, orgID := openTempAuditPGTB(b)
	ctx := context.Background()
	var seq atomic.Int64

	b.SetParallelism(16)
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			n := seq.Add(1)
			if err := RecordAudit(ctx, pool, AuditWriteInput{
				OrgID:     orgID,
				ActorType: "system",
				ActorID:   fmt.Sprintf("bench-%d", n%16),
				Action:    "bench.audit.write",
				Detail:    map[string]any{"n": n},
			}); err != nil {
				b.Fatalf("RecordAudit: %v", err)
			}
		}
	})
	b.StopTimer()
	elapsed := b.Elapsed().Seconds()
	if elapsed > 0 {
		b.ReportMetric(float64(b.N)/elapsed, "TPS")
	}
}
