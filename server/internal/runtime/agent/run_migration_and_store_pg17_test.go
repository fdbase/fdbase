package agent

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestCoreAgentRunsMigration_FreshAndLegacyIdempotentUpgrade_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// 1. Fresh DB migrated by core storage.Migrate MUST contain public.agent_runs
	//    with ZERO physical FKs to conversations/conversation_participants, and accept
	//    headless inserts with NULL conversation_id and NULL space_id.
	var fkTargets []string
	rows, err := tk.Pool.Query(ctx, `
		SELECT ref.relname
		FROM pg_constraint con
		JOIN pg_class rel ON rel.oid = con.conrelid
		JOIN pg_class ref ON ref.oid = con.confrelid
		WHERE con.contype = 'f' AND rel.relname = 'agent_runs'
	`)
	if err != nil {
		t.Fatalf("query agent_runs FKs: %v", err)
	}
	for rows.Next() {
		var tgt string
		if err := rows.Scan(&tgt); err != nil {
			t.Fatalf("scan fk target: %v", err)
		}
		fkTargets = append(fkTargets, tgt)
		if tgt == "conversations" || tgt == "conversation_participants" {
			t.Fatalf("core agent_runs MUST NOT have physical FK to %q", tgt)
		}
	}
	rows.Close()

	store := NewPGRunStore(tk.Pool)
	freshRun, err := store.CreateRun(ctx, CreateRunInput{
		OrgID:             tk.Org.ID,
		TriggeredByUserID: tk.Owner.User.ID,
		Engine:            "pi",
		ModelAlias:        "default",
		Mode:              RunModeExecute,
		Status:            RunStatusQueued,
		ExecutionLocality: LocalityServerProcess,
		BillingMode:       BillingModeBYOK,
	})
	if err != nil {
		t.Fatalf("CreateRun headless on fresh core DB failed: %v", err)
	}
	if freshRun.ConversationID != "" || freshRun.SpaceID != "" {
		t.Fatalf("expected NULL conversation_id & space_id on headless run, got %+v", freshRun)
	}

	// 2. Simulate an existing pre-0013 database where agent_runs was originally created
	//    by mod_conversations with NOT NULL conversation_id + physical FKs to conversations
	//    and conversation_participants, and already holds historical rows.
	legacyConvID := uuid.NewString()
	legacyPartID := uuid.NewString()
	legacyRunID := uuid.NewString()
	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}

	legacyDDL := `
		DROP TABLE IF EXISTS agent_runs CASCADE;
		CREATE TABLE conversations (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
			title TEXT NOT NULL
		);
		CREATE TABLE conversation_participants (
			id UUID PRIMARY KEY,
			conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE
		);
		CREATE TABLE agent_runs (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
			conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
			participant_id UUID REFERENCES conversation_participants(id) ON DELETE SET NULL,
			triggered_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
			owner_node TEXT NOT NULL DEFAULT '',
			compute_node_id UUID,
			engine TEXT NOT NULL DEFAULT 'pi',
			model_alias TEXT NOT NULL DEFAULT 'default',
			mode TEXT NOT NULL DEFAULT 'execute',
			status TEXT NOT NULL DEFAULT 'queued',
			session_dir TEXT NOT NULL DEFAULT '',
			parent_run_id UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
			context_manifest JSONB,
			execution_locality TEXT NOT NULL DEFAULT 'server_process',
			billing_mode TEXT NOT NULL DEFAULT 'byok_api',
			external_session_id TEXT NOT NULL DEFAULT '',
			runner_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
			started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			finished_at TIMESTAMPTZ,
			error TEXT NOT NULL DEFAULT ''
		);
		DELETE FROM schema_migrations WHERE version = '0013_core_agent_runs.sql';
	`
	if _, err := tk.Pool.Exec(ctx, legacyDDL); err != nil {
		t.Fatalf("seed legacy pre-0013 schema: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `INSERT INTO conversations (id, org_id, space_id, title) VALUES ($1::uuid, $2::uuid, $3::uuid, 'Legacy Conv')`, legacyConvID, tk.Org.ID, sp.ID); err != nil {
		t.Fatalf("seed legacy conversation: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `INSERT INTO conversation_participants (id, conversation_id) VALUES ($1::uuid, $2::uuid)`, legacyPartID, legacyConvID); err != nil {
		t.Fatalf("seed legacy participant: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO agent_runs (id, org_id, space_id, conversation_id, participant_id, status)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'completed')
	`, legacyRunID, tk.Org.ID, sp.ID, legacyConvID, legacyPartID); err != nil {
		t.Fatalf("seed legacy agent_run: %v", err)
	}

	// Re-run core storage.Migrate twice: must preserve legacy row, drop cross-table FKs,
	// relax NOT NULL on conversation_id/space_id, and remain idempotent.
	if err := storage.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("storage.Migrate (upgrade from legacy): %v", err)
	}
	if err := storage.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("storage.Migrate (idempotent 2nd run): %v", err)
	}

	preserved, err := store.GetRun(ctx, legacyRunID)
	if err != nil {
		t.Fatalf("legacy agent_run row was lost during migration: %v", err)
	}
	if preserved.ConversationID != legacyConvID || preserved.ParticipantID != legacyPartID || preserved.Status != RunStatusCompleted {
		t.Fatalf("legacy agent_run row mutated unexpectedly: %+v", preserved)
	}

	// Confirm ZERO physical FKs to conversations or conversation_participants remain.
	var badFKCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint con
		JOIN pg_class rel ON rel.oid = con.conrelid
		JOIN pg_class ref ON ref.oid = con.confrelid
		WHERE con.contype = 'f'
		  AND rel.relname = 'agent_runs'
		  AND ref.relname IN ('conversations', 'conversation_participants')
	`).Scan(&badFKCount); err != nil {
		t.Fatalf("count legacy FKs: %v", err)
	}
	if badFKCount != 0 {
		t.Fatalf("expected 0 physical FKs from agent_runs to conversations/conversation_participants after 0013 upgrade, got %d", badFKCount)
	}

	// Confirm headless insert (NULL conversation_id, NULL space_id) now succeeds on upgraded DB!
	upgradedHeadless, err := store.CreateRun(ctx, CreateRunInput{
		OrgID:  tk.Org.ID,
		Engine: "pi",
		Mode:   RunModeExecute,
		Status: RunStatusRunning,
	})
	if err != nil {
		t.Fatalf("headless CreateRun after legacy upgrade failed: %v", err)
	}
	if upgradedHeadless.ConversationID != "" || upgradedHeadless.SpaceID != "" {
		t.Fatalf("expected empty conversation_id & space_id after upgrade, got %+v", upgradedHeadless)
	}
}

func TestRunService_HandleExternalRunEvent_NodeSpoofAndForwarding(t *testing.T) {
	ctx := context.Background()
	memStore := NewMemoryRunStore()
	runSvc := NewRunService(memStore, nil, nil)
	t.Cleanup(func() { _ = runSvc.Close(context.Background()) })

	convID := uuid.NewString()
	started, err := runSvc.StartRun(ctx, StartRunInput{
		OrgID:             uuid.NewString(),
		ConversationID:    convID,
		ExecutionLocality: LocalityDesktopLocal,
		BillingMode:       BillingModeBYOS,
		ComputeNodeSlug:   "mac-owner-1",
	})
	if err != nil {
		t.Fatalf("StartRun desktop_local: %v", err)
	}

	_, ch, unsub := runSvc.Subscribe(started.Run.ID, 0)
	defer unsub()

	var convForwarded int
	convPub := func(gotConvID, gotEvType string, _ any) {
		if gotConvID == convID && gotEvType == string(RunEventTextDelta) {
			convForwarded++
		}
	}

	// Spoofed node slug MUST be dropped silently.
	runSvc.HandleExternalRunEvent(started.Run.ID, "rogue-node", "delta", 1, RunEvent{Type: RunEventTextDelta, Delta: "spoof"}, convPub)
	select {
	case ev := <-ch:
		t.Fatalf("expected spoofed node frame to be dropped, got %+v", ev)
	case <-time.After(40 * time.Millisecond):
	}
	if convForwarded != 0 {
		t.Fatalf("expected 0 forwarded events for spoofed node, got %d", convForwarded)
	}

	// Matching node slug MUST publish to per-run SSE broker and convPub.
	runSvc.HandleExternalRunEvent(started.Run.ID, "mac-owner-1", "delta", 2, RunEvent{Type: RunEventTextDelta, Delta: "legit"}, convPub)
	select {
	case ev := <-ch:
		var data map[string]any
		_ = json.Unmarshal(ev.Data, &data)
		if ev.Type != string(RunEventTextDelta) || data["delta"] != "legit" {
			t.Fatalf("unexpected mirrored stream event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for mirrored run event")
	}
	if convForwarded != 1 {
		t.Fatalf("expected convPub forwarded once, got %d", convForwarded)
	}

	// Terminal kind clears cache entry cleanly.
	runSvc.HandleExternalRunEvent(started.Run.ID, "mac-owner-1", "completed", 3, RunEvent{Type: RunEventStatus}, convPub)
	if _, cached := runSvc.mirroredRuns.Load(started.Run.ID); cached {
		t.Fatal("expected terminal external event to evict mirroredRuns cache entry")
	}
}
