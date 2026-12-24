package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func openTestPG(t *testing.T) (*pgxpool.Pool, string, string, string) {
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
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("conversations.Migrate failed: %v", err)
	}

	var orgID, userID, spaceID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID); err != nil {
		t.Fatalf("lookup seeded org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM users ORDER BY created_at ASC LIMIT 1`).Scan(&userID); err != nil {
		t.Fatalf("lookup seeded user: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = 'org-all' LIMIT 1`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup seeded space: %v", err)
	}
	return pool, orgID, userID, spaceID
}

func cleanupConversation(t *testing.T, pool *pgxpool.Pool, convID string) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(ctx, `DELETE FROM conversations WHERE id = $1::uuid`, convID)
	})
}

func TestHub_ReplayBufferAndLastEventID(t *testing.T) {
	// Use a small buffer (1024 bytes) to deterministically test ring eviction,
	// plus verify default 256 KB ceiling.
	defaultHub := NewHub(0)
	if defaultHub.MaxBufferBytes() != DefaultReplayBufferBytes {
		t.Fatalf("default buffer bytes = %d, want %d", defaultHub.MaxBufferBytes(), DefaultReplayBufferBytes)
	}

	hub := NewHub(2048)
	convID := "conv-replay-test"

	ev1 := hub.Publish(convID, EventTextDelta, map[string]string{"delta": "hello "})
	ev2 := hub.Publish(convID, EventTextDelta, map[string]string{"delta": "world"})
	ev3 := hub.Publish(convID, EventRunCompleted, map[string]string{"status": "completed"})

	if ev1.Seq != 1 || ev2.Seq != 2 || ev3.Seq != 3 {
		t.Fatalf("expected monotonic seq 1,2,3; got %d,%d,%d", ev1.Seq, ev2.Seq, ev3.Seq)
	}

	// Reconnect with Last-Event-ID = 1 -> must receive seq 2 and 3 in replay, then seq 4 live.
	missed, ch, cancel := hub.Subscribe(convID, 1)
	defer cancel()

	if len(missed) != 2 || missed[0].Seq != 2 || missed[1].Seq != 3 {
		t.Fatalf("missed events after seq=1: got %+v, want seq 2 and 3", missed)
	}

	ev4 := hub.Publish(convID, EventTextDelta, map[string]string{"delta": "!"})
	select {
	case live := <-ch:
		if live.Seq != 4 || live.Seq != ev4.Seq {
			t.Fatalf("live seq = %d, want 4", live.Seq)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for live event seq=4")
	}

	// Stress ring buffer beyond 2048 bytes and assert strict memory bound.
	bigPayload := strings.Repeat("A", 400)
	for i := 0; i < 20; i++ {
		hub.Publish(convID, EventTextDelta, map[string]string{"delta": bigPayload})
	}
	if bufBytes := hub.BufferBytes(convID); bufBytes > 2048 {
		t.Fatalf("ring buffer exceeded ceiling: %d > 2048", bufBytes)
	}
	replayAfterEviction, _, cancel2 := hub.Subscribe(convID, 0)
	defer cancel2()
	if len(replayAfterEviction) == 0 {
		t.Fatal("expected latest events to remain in ring buffer")
	}
	if replayAfterEviction[0].Seq <= 3 {
		t.Fatalf("expected oldest events (seq <= 3) to be evicted, earliest remaining seq = %d", replayAfterEviction[0].Seq)
	}
	if last := replayAfterEviction[len(replayAfterEviction)-1]; last.Seq != hub.LastSeq(convID) {
		t.Fatalf("latest replayed seq = %d, want %d", last.Seq, hub.LastSeq(convID))
	}
}

func TestHub_BroadcastAuthRevoked(t *testing.T) {
	hub := NewHub(DefaultReplayBufferBytes)
	convA := "conv-a"
	convB := "conv-b"
	userAlice := "user-alice"
	userBob := "user-bob"

	_, aliceCh1, cancelA1 := hub.Subscribe(convA, 0, WithUserID(userAlice))
	defer cancelA1()
	_, aliceCh2, cancelA2 := hub.Subscribe(convB, 0, WithUserID(userAlice))
	defer cancelA2()
	_, bobCh, cancelB := hub.Subscribe(convA, 0, WithUserID(userBob))
	defer cancelB()

	// Fill Alice's first channel completely to verify auth_revoked still delivers and closes without blocking.
	for i := 0; i < DefaultSubscriberQueueSize+10; i++ {
		hub.Publish(convA, EventTextDelta, map[string]int{"i": i})
	}

	kicked := hub.BroadcastAuthRevoked(userAlice)
	if kicked != 2 {
		t.Fatalf("BroadcastAuthRevoked(alice) = %d, want 2", kicked)
	}

	// Drain aliceCh1 and confirm the final event before close is auth_revoked.
	var lastA1 StreamEvent
	for ev := range aliceCh1 {
		lastA1 = ev
	}
	if lastA1.Type != EventAuthRevoked {
		t.Fatalf("aliceCh1 terminal event = %q, want %q", lastA1.Type, EventAuthRevoked)
	}

	// Confirm aliceCh2 received auth_revoked and closed immediately.
	evA2, ok := <-aliceCh2
	if !ok || evA2.Type != EventAuthRevoked {
		t.Fatalf("aliceCh2 got (%+v, ok=%v), want auth_revoked", evA2, ok)
	}
	if _, stillOpen := <-aliceCh2; stillOpen {
		t.Fatal("expected aliceCh2 to be closed after auth_revoked")
	}

	// Verify Bob's stream is unaffected and still receives live events.
	// First drain any buffered events from the stress loop above.
	for len(bobCh) > 0 {
		<-bobCh
	}
	hub.Publish(convA, EventStatus, map[string]string{"ok": "still-alive"})
	select {
	case ev, open := <-bobCh:
		if !open || ev.Type != EventStatus {
			t.Fatalf("bobCh got (%+v, open=%v), want EventStatus", ev, open)
		}
	case <-time.After(time.Second):
		t.Fatal("bobCh did not receive event after alice was revoked")
	}
}

func TestHub_ServeSSE_HTTPReplayAndAuthRevoked(t *testing.T) {
	hub := NewHub(DefaultReplayBufferBytes)
	convID := "conv-http-sse"
	userID := "user-sse-1"

	hub.Publish(convID, EventTextDelta, map[string]string{"delta": "one"})
	hub.Publish(convID, EventTextDelta, map[string]string{"delta": "two"})

	req := httptest.NewRequest(http.MethodGet, "/api/v1/conversations/"+convID+"/events", nil)
	req.Header.Set("Last-Event-ID", "1")
	rec := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		hub.ServeSSE(rec, req, convID, userID)
		close(done)
	}()

	// Wait until subscriber is registered.
	deadline := time.Now().Add(2 * time.Second)
	for hub.ActiveSubscribers(convID) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if hub.ActiveSubscribers(convID) != 1 {
		t.Fatalf("expected 1 active SSE subscriber, got %d", hub.ActiveSubscribers(convID))
	}

	hub.Publish(convID, EventTextDelta, map[string]string{"delta": "three"})
	hub.BroadcastAuthRevoked(userID)

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ServeSSE did not exit after BroadcastAuthRevoked")
	}

	body := rec.Body.String()
	if strings.Contains(body, `"delta":"one"`) {
		t.Fatalf("unexpected seq=1 event in replay body after Last-Event-ID=1: %s", body)
	}
	if !strings.Contains(body, "id: 2\nevent: text_delta\n") ||
		!strings.Contains(body, "id: 3\nevent: text_delta\n") ||
		!strings.Contains(body, "event: auth_revoked\n") {
		t.Fatalf("unexpected SSE wire body:\n%s", body)
	}
}

func TestPGStore_CRUD_Filter_FTS_Dedupe_AndConcurrentSeq(t *testing.T) {
	pool, orgID, userID, spaceID := openTestPG(t)
	ctx := context.Background()
	store := NewPGStore(pool)

	// 1. Empty list returns non-nil [] slice (serializes to JSON "[]", not "null").
	emptyList, err := store.ListConversations(ctx, ListConversationsFilter{
		SpaceID: spaceID,
		Origin:  OriginImport,
		Kind:    KindWarRoom,
	})
	if err != nil {
		t.Fatalf("ListConversations empty failed: %v", err)
	}
	if emptyList == nil || len(emptyList) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", emptyList)
	}
	if raw, _ := json.Marshal(emptyList); string(raw) != "[]" {
		t.Fatalf("empty ListConversations marshaled as %s, want []", raw)
	}

	// 2. CreateConversation defaults + automatic initiator & default internal agent participants.
	conv1, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		Title:   "Pinned Thread",
		OwnerID: userID,
		Pinned:  true,
	})
	if err != nil {
		t.Fatalf("CreateConversation conv1 failed: %v", err)
	}
	cleanupConversation(t, pool, conv1.ID)

	if conv1.Kind != KindDM || conv1.Mode != ModeDirect || conv1.Origin != OriginNative || conv1.SourceDriver != SourceDriverFDBase {
		t.Fatalf("unexpected defaults on conv1: kind=%q mode=%q origin=%q driver=%q",
			conv1.Kind, conv1.Mode, conv1.Origin, conv1.SourceDriver)
	}

	parts, err := store.ListParticipants(ctx, conv1.ID)
	if err != nil {
		t.Fatalf("ListParticipants failed: %v", err)
	}
	if len(parts) != 2 {
		t.Fatalf("expected 2 auto participants (user + default agent), got %d: %+v", len(parts), parts)
	}
	var hasUser, hasAgent bool
	for _, p := range parts {
		if p.SubjectType == SubjectUser && p.SubjectID == userID && p.Role == ParticipantRoleOwner {
			hasUser = true
		}
		if p.SubjectType == SubjectAgent && p.SubjectID == DefaultInternalAgentID {
			hasAgent = true
		}
	}
	if !hasUser || !hasAgent {
		t.Fatalf("missing auto participants: hasUser=%v hasAgent=%v parts=%+v", hasUser, hasAgent, parts)
	}

	// GetConversation round-trip.
	gotConv, err := store.GetConversation(ctx, conv1.ID)
	if err != nil {
		t.Fatalf("GetConversation failed: %v", err)
	}
	if gotConv.ID != conv1.ID || gotConv.SpaceSlug != "org-all" {
		t.Fatalf("GetConversation mismatch: got %+v", gotConv)
	}

	// Empty ListMessages returns non-nil [].
	emptyMsgs, err := store.ListMessages(ctx, conv1.ID, 0, 50)
	if err != nil {
		t.Fatalf("ListMessages empty failed: %v", err)
	}
	if emptyMsgs == nil || len(emptyMsgs) != 0 {
		t.Fatalf("expected non-nil empty messages slice, got %#v", emptyMsgs)
	}

	// Create second unpinned conversation to verify pinned DESC, COALESCE(last_message_at, created_at) DESC ordering.
	conv2, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		Title:   "Unpinned Active Thread",
		OwnerID: userID,
		Pinned:  false,
	})
	if err != nil {
		t.Fatalf("CreateConversation conv2 failed: %v", err)
	}
	cleanupConversation(t, pool, conv2.ID)

	// Append a message to conv2 so its last_message_at is newer than conv1's created_at,
	// yet pinned conv1 MUST still sort before conv2.
	mFTS, err := store.AppendMessage(ctx, AppendMessageInput{
		ConversationID:    conv2.ID,
		ExternalMessageID: "ext-msg-" + uuid.NewString(),
		SenderType:        SenderUser,
		ContentMD:         "请核对跨境发票 InvoiceProcessor 与毛利率异常情况",
	})
	if err != nil {
		t.Fatalf("AppendMessage FTS failed: %v", err)
	}
	if mFTS.Seq != 1 || mFTS.Deduplicated {
		t.Fatalf("expected seq=1 deduplicated=false, got seq=%d dedup=%v", mFTS.Seq, mFTS.Deduplicated)
	}

	// 3. Idempotent deduplication on external_message_id (no seq bump).
	mDup, err := store.AppendMessage(ctx, AppendMessageInput{
		ConversationID:    conv2.ID,
		ExternalMessageID: mFTS.ExternalMessageID,
		SenderType:        SenderUser,
		ContentMD:         "duplicate payload ignored",
	})
	if err != nil {
		t.Fatalf("AppendMessage dedupe failed: %v", err)
	}
	if !mDup.Deduplicated || mDup.ID != mFTS.ID || mDup.Seq != 1 {
		t.Fatalf("expected deduplicated return of original msg (id=%d seq=1), got id=%d seq=%d dedup=%v",
			mFTS.ID, mDup.ID, mDup.Seq, mDup.Deduplicated)
	}

	// 4. Dual-track mixed CJK + English/camelCase FTS check.
	zhHits, err := store.SearchMessages(ctx, conv2.ID, "跨境发票", 10)
	if err != nil {
		t.Fatalf("SearchMessages CJK failed: %v", err)
	}
	if len(zhHits) != 1 || zhHits[0].ID != mFTS.ID {
		t.Fatalf("expected CJK FTS hit on mFTS, got %+v", zhHits)
	}
	enHits, err := store.SearchMessages(ctx, conv2.ID, "processor", 10)
	if err != nil {
		t.Fatalf("SearchMessages identifier subword failed: %v", err)
	}
	if len(enHits) != 1 || enHits[0].ID != mFTS.ID {
		t.Fatalf("expected camelCase subword FTS hit on mFTS, got %+v", enHits)
	}

	// Verify pinned DESC ordering in ListConversations.
	listed, err := store.ListConversations(ctx, ListConversationsFilter{
		SpaceID: spaceID,
		OwnerID: userID,
		Kind:    KindDM,
		Origin:  OriginNative,
	})
	if err != nil {
		t.Fatalf("ListConversations failed: %v", err)
	}
	pos1, pos2 := -1, -1
	for i, c := range listed {
		if c.ID == conv1.ID {
			pos1 = i
		}
		if c.ID == conv2.ID {
			pos2 = i
		}
	}
	if pos1 == -1 || pos2 == -1 || pos1 > pos2 {
		t.Fatalf("expected pinned conv1 before unpinned conv2; pos1=%d pos2=%d", pos1, pos2)
	}

	// 5. High-concurrency AppendMessage atomic seq test (zero collisions, contiguous 1..N).
	const workers = 12
	const perWorker = 4
	const total = workers * perWorker

	var wg sync.WaitGroup
	errs := make(chan error, total)
	seqs := make(chan int64, total)

	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(workerID int) {
			defer wg.Done()
			for j := 0; j < perWorker; j++ {
				msg, err := store.AppendMessage(ctx, AppendMessageInput{
					ConversationID: conv1.ID,
					SenderType:     SenderUser,
					ContentMD:      fmt.Sprintf("concurrent msg w=%d j=%d", workerID, j),
				})
				if err != nil {
					errs <- err
					return
				}
				seqs <- msg.Seq
			}
		}(w)
	}
	wg.Wait()
	close(errs)
	close(seqs)

	for err := range errs {
		t.Fatalf("concurrent AppendMessage error: %v", err)
	}
	seen := make(map[int64]bool, total)
	for seq := range seqs {
		if seen[seq] {
			t.Fatalf("duplicate seq %d detected under concurrent AppendMessage", seq)
		}
		seen[seq] = true
	}
	for want := int64(1); want <= total; want++ {
		if !seen[want] {
			t.Fatalf("missing seq %d in contiguous range 1..%d", want, total)
		}
	}

	// Recent window (afterSeq=0) returns latest 10 in ascending order; incremental (afterSeq>0) returns forward page.
	recentPage, err := store.ListMessages(ctx, conv1.ID, 0, 10)
	if err != nil {
		t.Fatalf("ListMessages recent page failed: %v", err)
	}
	if len(recentPage) != 10 || recentPage[0].Seq != total-9 || recentPage[9].Seq != total {
		t.Fatalf("unexpected recent page: len=%d first=%d last=%d (want %d..%d)", len(recentPage), recentPage[0].Seq, recentPage[len(recentPage)-1].Seq, total-9, total)
	}
	page2, err := store.ListMessages(ctx, conv1.ID, 10, 10)
	if err != nil {
		t.Fatalf("ListMessages page2 failed: %v", err)
	}
	if len(page2) != 10 || page2[0].Seq != 11 || page2[9].Seq != 20 {
		t.Fatalf("unexpected page2: len=%d first=%d last=%d", len(page2), page2[0].Seq, page2[len(page2)-1].Seq)
	}

	// 6. CreateRun / UpdateRunStatus / ListRuns round-trip (including parent_run_id & context_manifest).
	parentRun, err := store.CreateRun(ctx, CreateRunInput{
		OrgID:             orgID,
		SpaceID:           spaceID,
		ConversationID:    conv1.ID,
		TriggeredByUserID: userID,
		OwnerNode:         "node-alpha",
		Engine:            "pi",
		ModelAlias:        "default",
		Mode:              RunModePlan,
		SessionDir:        "/data/sessions/org-all/" + conv1.ID,
		ContextManifest:   json.RawMessage(`{"budget_tokens":32000,"hash":"sha256:abc"}`),
	})
	if err != nil {
		t.Fatalf("CreateRun parent failed: %v", err)
	}
	childRun, err := store.CreateRun(ctx, CreateRunInput{
		ConversationID:  conv1.ID,
		OwnerNode:       "node-alpha",
		Engine:          "pi",
		ModelAlias:      "code",
		Mode:            RunModeExecute,
		SessionDir:      "/data/sessions/org-all/" + conv1.ID,
		ParentRunID:     parentRun.ID,
		ContextManifest: json.RawMessage(`{"forked_from":"parent"}`),
	})
	if err != nil {
		t.Fatalf("CreateRun child failed: %v", err)
	}
	if childRun.ParentRunID != parentRun.ID || childRun.OwnerNode != "node-alpha" {
		t.Fatalf("unexpected childRun metadata: %+v", childRun)
	}
	if err := store.UpdateRunStatus(ctx, childRun.ID, RunStatusCompleted, ""); err != nil {
		t.Fatalf("UpdateRunStatus failed: %v", err)
	}
	updatedChild, err := store.GetRun(ctx, childRun.ID)
	if err != nil {
		t.Fatalf("GetRun failed: %v", err)
	}
	if updatedChild.Status != RunStatusCompleted || updatedChild.FinishedAt == nil {
		t.Fatalf("expected completed run with finished_at, got %+v", updatedChild)
	}
	runs, err := store.ListRuns(ctx, conv1.ID)
	if err != nil {
		t.Fatalf("ListRuns failed: %v", err)
	}
	if len(runs) != 2 {
		t.Fatalf("expected 2 runs, got %d", len(runs))
	}
}

func TestService_SendUserMessage_Stream_AndQuotaRelease(t *testing.T) {
	pool, orgID, userID, spaceID := openTestPG(t)
	ctx := context.Background()
	store := NewPGStore(pool)
	hub := NewHub(DefaultReplayBufferBytes)
	admission := memory.NewAdmission(memory.Config{
		HostMemoryMB:  4096,
		TotalBudgetMB: 1024,
	})

	runnerDone := make(chan struct{})
	runner := RunnerFunc(func(runCtx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
		defer close(runnerDone)
		emit(RunEvent{Type: RunEventThinkingDelta, Delta: "analyzing"})
		emit(RunEvent{Type: RunEventTextDelta, Delta: "Hello "})
		emit(RunEvent{Type: RunEventTextDelta, Delta: "FDBase!"})
		return RunResult{
			ContentMD:  "Hello FDBase!",
			TokenUsage: json.RawMessage(`{"prompt_tokens":12,"completion_tokens":4}`),
		}, nil
	})

	svc := NewService(store, hub, admission, runner,
		WithOwnerNode("fdbase-test-node"),
		WithRunMemoryWeightMB(256),
	)

	conv, err := svc.CreateConversation(ctx, CreateConversationInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		OwnerID: userID,
		Title:   "Service Stream Test",
	})
	if err != nil {
		t.Fatalf("CreateConversation failed: %v", err)
	}
	cleanupConversation(t, pool, conv.ID)

	_, ch, cancel := svc.Subscribe(conv.ID, userID, 0)
	defer cancel()

	res, err := svc.SendUserMessage(ctx, Actor{
		UserID:     userID,
		OrgID:      orgID,
		ModelAlias: "fast",
	}, conv.ID, "Say hello", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage failed: %v", err)
	}
	if res.UserMessage.Seq != 1 || res.Run == nil {
		t.Fatalf("unexpected SendUserMessageResult: %+v", res)
	}

	select {
	case <-runnerDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for runner completion")
	}

	// Wait until run reaches completed and memory lease is released.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if svc.ActiveRunCount() == 0 && admission.Snapshot().UsedMB == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if snap := admission.Snapshot(); snap.UsedMB != 0 {
		t.Fatalf("expected memory admission UsedMB == 0 after run completion, got %d", snap.UsedMB)
	}

	// Collect SSE events and assert deltas + completion arrived in monotonic order.
	var received []StreamEvent
	collectDeadline := time.After(500 * time.Millisecond)
collectLoop:
	for {
		select {
		case ev := <-ch:
			received = append(received, ev)
			if ev.Type == EventRunCompleted {
				break collectLoop
			}
		case <-collectDeadline:
			break collectLoop
		}
	}

	var gotDelta, gotCompleted bool
	var prevSeq int64
	for _, ev := range received {
		if ev.Seq <= prevSeq {
			t.Fatalf("non-monotonic SSE seq: %d after %d", ev.Seq, prevSeq)
		}
		prevSeq = ev.Seq
		if ev.Type == EventTextDelta {
			gotDelta = true
		}
		if ev.Type == EventRunCompleted {
			gotCompleted = true
		}
	}
	if !gotDelta || !gotCompleted {
		t.Fatalf("missing expected SSE events: gotDelta=%v gotCompleted=%v events=%+v", gotDelta, gotCompleted, received)
	}

	// Verify append-only persisted messages (seq 1 = user, seq 2 = agent).
	msgs, err := svc.ListMessages(ctx, conv.ID, 0, 10)
	if err != nil {
		t.Fatalf("ListMessages failed: %v", err)
	}
	if len(msgs) != 2 {
		t.Fatalf("expected 2 messages (user + agent), got %d", len(msgs))
	}
	if msgs[0].SenderType != SenderUser || msgs[0].Seq != 1 {
		t.Fatalf("unexpected user message: %+v", msgs[0])
	}
	if msgs[1].SenderType != SenderAgent || msgs[1].Seq != 2 || msgs[1].ContentMD != "Hello FDBase!" || msgs[1].RunID != res.Run.ID {
		t.Fatalf("unexpected agent message: %+v", msgs[1])
	}

	// Verify persisted run is completed with owner_node and finished_at.
	runRow, err := store.GetRun(ctx, res.Run.ID)
	if err != nil {
		t.Fatalf("GetRun failed: %v", err)
	}
	if runRow.Status != RunStatusCompleted || runRow.OwnerNode != "fdbase-test-node" || runRow.FinishedAt == nil {
		t.Fatalf("unexpected run row: %+v", runRow)
	}
}

func TestService_KillSwitchAll_AndAbortConversation_ReleasesMemoryWithin3s(t *testing.T) {
	pool, orgID, userID, spaceID := openTestPG(t)
	ctx := context.Background()
	store := NewPGStore(pool)
	hub := NewHub(DefaultReplayBufferBytes)
	admission := memory.NewAdmission(memory.Config{
		HostMemoryMB:  4096,
		TotalBudgetMB: 1024,
	})

	var startedCount atomic.Int32
	startedCh := make(chan struct{}, 4)

	blockingRunner := RunnerFunc(func(runCtx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
		startedCount.Add(1)
		startedCh <- struct{}{}
		emit(RunEvent{Type: RunEventTextDelta, Delta: "partial-"})
		<-runCtx.Done()
		return RunResult{}, runCtx.Err()
	})

	svc := NewService(store, hub, admission, blockingRunner,
		WithRunMemoryWeightMB(256),
	)

	convA, err := svc.CreateConversation(ctx, CreateConversationInput{OrgID: orgID, SpaceID: spaceID, OwnerID: userID, Title: "Kill A"})
	if err != nil {
		t.Fatalf("CreateConversation A failed: %v", err)
	}
	cleanupConversation(t, pool, convA.ID)

	convB, err := svc.CreateConversation(ctx, CreateConversationInput{OrgID: orgID, SpaceID: spaceID, OwnerID: userID, Title: "Kill B"})
	if err != nil {
		t.Fatalf("CreateConversation B failed: %v", err)
	}
	cleanupConversation(t, pool, convB.ID)

	resA, err := svc.SendUserMessage(ctx, Actor{UserID: userID, OrgID: orgID}, convA.ID, "Long job A", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage A failed: %v", err)
	}
	resB, err := svc.SendUserMessage(ctx, Actor{UserID: userID, OrgID: orgID}, convB.ID, "Long job B", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage B failed: %v", err)
	}

	// Wait until both blocking runners are actively executing and holding 512 MB total.
	for i := 0; i < 2; i++ {
		select {
		case <-startedCh:
		case <-time.After(2 * time.Second):
			t.Fatal("runners did not start in time")
		}
	}
	if used := admission.Snapshot().UsedMB; used != 512 {
		t.Fatalf("expected 512 MB acquired by 2 active runs, got %d MB", used)
	}

	// Trigger one-click global KillSwitchAll for orgID and verify <= 3s SLA.
	killStart := time.Now()
	ksRes, err := svc.KillSwitchAll(ctx, orgID)
	elapsed := time.Since(killStart)
	if err != nil {
		t.Fatalf("KillSwitchAll failed: %v", err)
	}
	if elapsed > 3*time.Second {
		t.Fatalf("KillSwitchAll exceeded 3s SLA: %v", elapsed)
	}
	if ksRes.AbortedCount < 2 {
		t.Fatalf("expected at least 2 aborted runs, got %+v", ksRes)
	}
	if svc.ActiveRunCount() != 0 {
		t.Fatalf("expected 0 active runs after KillSwitchAll, got %d", svc.ActiveRunCount())
	}
	if used := admission.Snapshot().UsedMB; used != 0 {
		t.Fatalf("expected 0 MB used after KillSwitchAll, got %d MB", used)
	}

	for _, runID := range []string{resA.Run.ID, resB.Run.ID} {
		r, err := store.GetRun(ctx, runID)
		if err != nil {
			t.Fatalf("GetRun(%s) failed: %v", runID, err)
		}
		if r.Status != RunStatusAborted || r.FinishedAt == nil {
			t.Fatalf("run %s status = %q finished_at = %v, want aborted", runID, r.Status, r.FinishedAt)
		}
	}

	// Also verify AbortConversation cancels a single conversation and frees its lease.
	resA2, err := svc.SendUserMessage(ctx, Actor{UserID: userID, OrgID: orgID}, convA.ID, "Single abort job", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage A2 failed: %v", err)
	}
	select {
	case <-startedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("single abort runner did not start")
	}
	if err := svc.AbortConversation(ctx, convA.ID); err != nil {
		t.Fatalf("AbortConversation failed: %v", err)
	}
	if used := admission.Snapshot().UsedMB; used != 0 {
		t.Fatalf("expected 0 MB used after AbortConversation, got %d MB", used)
	}
	rA2, err := store.GetRun(ctx, resA2.Run.ID)
	if err != nil {
		t.Fatalf("GetRun(A2) failed: %v", err)
	}
	if rA2.Status != RunStatusAborted {
		t.Fatalf("run A2 status = %q, want aborted", rA2.Status)
	}
}

func TestService_AdmissionQuotaBackpressure(t *testing.T) {
	pool, orgID, userID, spaceID := openTestPG(t)
	ctx := context.Background()
	store := NewPGStore(pool)
	admission := memory.NewAdmission(memory.Config{
		HostMemoryMB:  1024,
		TotalBudgetMB: 512,
	})

	// Hold the entire 512 MB budget externally so SendUserMessage times out on admission.
	held, err := admission.Acquire(ctx, memory.KindRefinery, 512)
	if err != nil {
		t.Fatalf("pre-acquire failed: %v", err)
	}
	defer held.Release()

	svc := NewService(store, nil, admission, RunnerFunc(func(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
		return RunResult{ContentMD: "should not run"}, nil
	}), WithRunMemoryWeightMB(256))

	conv, err := svc.CreateConversation(ctx, CreateConversationInput{OrgID: orgID, SpaceID: spaceID, OwnerID: userID})
	if err != nil {
		t.Fatalf("CreateConversation failed: %v", err)
	}
	cleanupConversation(t, pool, conv.ID)

	shortCtx, cancel := context.WithTimeout(ctx, 80*time.Millisecond)
	defer cancel()

	res, err := svc.SendUserMessage(shortCtx, Actor{UserID: userID, OrgID: orgID}, conv.ID, "Blocked by quota", RunModeExecute)
	if !errors.Is(err, ErrAdmissionDenied) {
		t.Fatalf("expected ErrAdmissionDenied, got %v", err)
	}
	// User message was still persisted before admission blocked.
	if res.UserMessage.Seq != 1 {
		t.Fatalf("expected persisted user message seq=1, got %+v", res.UserMessage)
	}
}

func TestPGStore_ConcurrentExternalMessageIDDedupe(t *testing.T) {
	pool, orgID, userID, spaceID := openTestPG(t)
	ctx := context.Background()
	store := NewPGStore(pool)

	conv, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		OwnerID: userID,
		Title:   "Concurrent Dedupe",
	})
	if err != nil {
		t.Fatalf("CreateConversation failed: %v", err)
	}
	cleanupConversation(t, pool, conv.ID)

	extID := "dedupe-race-" + uuid.NewString()
	const goroutines = 10
	var wg sync.WaitGroup
	results := make(chan Message, goroutines)
	errs := make(chan error, goroutines)

	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			m, err := store.AppendMessage(ctx, AppendMessageInput{
				ConversationID:    conv.ID,
				ExternalMessageID: extID,
				SenderType:        SenderContact,
				Direction:         DirectionInbound,
				ContentMD:         fmt.Sprintf("inbound payload %d", n),
			})
			if err != nil {
				errs <- err
				return
			}
			results <- m
		}(i)
	}
	wg.Wait()
	close(errs)
	close(results)

	for err := range errs {
		t.Fatalf("concurrent dedupe AppendMessage error: %v", err)
	}
	var firstID int64
	var nonDedupCount int
	for m := range results {
		if m.Seq != 1 {
			t.Fatalf("expected seq=1 for all deduped returns, got %d", m.Seq)
		}
		if firstID == 0 {
			firstID = m.ID
		} else if m.ID != firstID {
			t.Fatalf("mismatched message IDs across deduped returns: %d vs %d", m.ID, firstID)
		}
		if !m.Deduplicated {
			nonDedupCount++
		}
	}
	if nonDedupCount != 1 {
		t.Fatalf("expected exactly 1 original insert, got %d", nonDedupCount)
	}

	gotConv, err := store.GetConversation(ctx, conv.ID)
	if err != nil {
		t.Fatalf("GetConversation failed: %v", err)
	}
	if gotConv.LastSeq != 1 {
		t.Fatalf("expected conversation last_seq=1 after deduped appends, got %d", gotConv.LastSeq)
	}
}

func TestService_RunnerErrorPanicAndNilRunner(t *testing.T) {
	pool, orgID, userID, spaceID := openTestPG(t)
	ctx := context.Background()
	store := NewPGStore(pool)
	admission := memory.NewAdmission(memory.Config{HostMemoryMB: 4096, TotalBudgetMB: 1024})

	conv, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		OwnerID: userID,
		Title:   "Error/Panic/Nil Runner",
	})
	if err != nil {
		t.Fatalf("CreateConversation failed: %v", err)
	}
	cleanupConversation(t, pool, conv.ID)

	// 1. Nil runner persists user message cleanly without spawning a run.
	nilSvc := NewService(store, nil, admission, nil)
	resNil, err := nilSvc.SendUserMessage(ctx, Actor{UserID: userID, OrgID: orgID}, conv.ID, "Hello without runner", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage nil runner failed: %v", err)
	}
	if resNil.Run != nil || resNil.UserMessage.Seq != 1 {
		t.Fatalf("unexpected nil runner result: %+v", resNil)
	}

	// 2. Panicking runner is recovered, marks run failed, and releases memory quota.
	panicSvc := NewService(store, nil, admission, RunnerFunc(func(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
		panic("simulated crash")
	}), WithRunMemoryWeightMB(256))

	resPanic, err := panicSvc.SendUserMessage(ctx, Actor{UserID: userID, OrgID: orgID}, conv.ID, "Trigger panic", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage panic runner failed: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if panicSvc.ActiveRunCount() == 0 && admission.Snapshot().UsedMB == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if admission.Snapshot().UsedMB != 0 {
		t.Fatalf("memory lease leaked after runner panic: UsedMB=%d", admission.Snapshot().UsedMB)
	}
	runRow, err := store.GetRun(ctx, resPanic.Run.ID)
	if err != nil {
		t.Fatalf("GetRun failed: %v", err)
	}
	if runRow.Status != RunStatusFailed || !strings.Contains(runRow.Error, "simulated crash") {
		t.Fatalf("expected failed run with panic error, got %+v", runRow)
	}
}

