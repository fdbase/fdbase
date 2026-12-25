package conversations

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestHubLRUEviction(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	const maxStreams = 64
	hub := NewHubWithOptions(
		4096,
		WithHubMaxStreams(maxStreams),
		WithHubIdleTTL(15*time.Minute),
		WithHubClock(clock),
	)

	// 1. Active subscriber protects its stream from capacity and TTL eviction.
	_, activeCh, cancelActive := hub.Subscribe("conv-active", 0, WithUserID("user-active"))
	defer cancelActive()

	// 2. Publish across 2,000 transient conversations; stream map must stay bounded at maxStreams.
	for i := 0; i < 2000; i++ {
		cid := fmt.Sprintf("conv-transient-%d", i)
		ev := hub.Publish(cid, EventTextDelta, map[string]any{"i": i})
		if len(ev.preencoded) == 0 {
			t.Fatalf("expected Publish to pre-serialize SSE wire frame")
		}
	}
	if got := hub.StreamCount(); got > maxStreams {
		t.Fatalf("Hub.StreamCount() = %d, exceeded maxStreams=%d (memory leak!)", got, maxStreams)
	}
	if hub.ActiveSubscribers("conv-active") != 1 {
		t.Fatalf("active stream was evicted despite live subscriber")
	}

	// Verify pre-serialized SSE frame matches standard WriteSSEEvent wire format verbatim.
	_ = hub.Publish("conv-active", EventTextDelta, map[string]string{"delta": "hello"})
	gotEv := <-activeCh
	var preBuf, rawBuf bytes.Buffer
	if err := WriteSSEEvent(&preBuf, gotEv); err != nil {
		t.Fatalf("WriteSSEEvent(preencoded): %v", err)
	}
	noCacheEv := gotEv
	noCacheEv.preencoded = nil
	if err := WriteSSEEvent(&rawBuf, noCacheEv); err != nil {
		t.Fatalf("WriteSSEEvent(raw): %v", err)
	}
	if preBuf.String() != rawBuf.String() {
		t.Fatalf("preencoded SSE frame mismatch:\ngot:  %q\nwant: %q", preBuf.String(), rawBuf.String())
	}

	// 3. Advance clock past 15m idle TTL: all idle streams must be reclaimed, leaving only conv-active.
	advance(16 * time.Minute)
	evicted := hub.EvictIdle()
	if evicted == 0 {
		t.Fatalf("expected idle streams to be evicted after TTL")
	}
	if got := hub.StreamCount(); got != 1 {
		t.Fatalf("expected only 1 active stream remaining after idle TTL sweep, got %d", got)
	}

	// 4. Once active subscriber disconnects and TTL passes, stream count drops to 0.
	cancelActive()
	advance(16 * time.Minute)
	hub.EvictIdle()
	if got := hub.StreamCount(); got != 0 {
		t.Fatalf("expected 0 streams remaining after disconnect + idle TTL, got %d", got)
	}
}

func TestListMessagesRecent80(t *testing.T) {
	// 1. Always-on structural SQL regression checks (run even without live PG17).
	recentSQL := buildListMessagesSQL(0)
	if !strings.Contains(recentSQL, "ORDER BY seq DESC") || !strings.Contains(recentSQL, "ORDER BY seq ASC") {
		t.Fatalf("afterSeq=0 SQL must fetch newest via ORDER BY seq DESC LIMIT $2 then re-order seq ASC, got: %s", recentSQL)
	}
	wantCoalesceCount := strings.Count(messageSelectColumns, "COALESCE(")
	if gotCoalesceCount := strings.Count(recentSQL, "COALESCE("); gotCoalesceCount != wantCoalesceCount {
		t.Fatalf("afterSeq=0 SQL must not repeat COALESCE( inside inner subquery (causes PG SQLSTATE 42703): got %d COALESCE(, want %d\nSQL: %s", gotCoalesceCount, wantCoalesceCount, recentSQL)
	}
	innerStart := strings.Index(recentSQL, "FROM (")
	innerEnd := strings.LastIndex(recentSQL, ") AS recent")
	if innerStart < 0 || innerEnd <= innerStart {
		t.Fatalf("afterSeq=0 SQL missing expected inner subquery (...) AS recent: %s", recentSQL)
	}
	innerSQL := recentSQL[innerStart:innerEnd]
	if !strings.Contains(innerSQL, "SELECT *") || strings.Contains(innerSQL, "COALESCE(") {
		t.Fatalf("afterSeq=0 inner subquery must use SELECT * without COALESCE( projections, got: %s", innerSQL)
	}
	incSQL := buildListMessagesSQL(40)
	if !strings.Contains(incSQL, "seq > $2") || strings.Contains(incSQL, "ORDER BY seq DESC") {
		t.Fatalf("afterSeq>0 SQL must preserve forward incremental pagination (seq > $2 ORDER BY seq ASC), got: %s", incSQL)
	}

	cteSQL := appendMessageCTESQL()
	if !strings.Contains(cteSQL, "WITH upd AS") || !strings.Contains(cteSQL, "RETURNING last_seq") || !strings.Contains(cteSQL, "FROM upd") {
		t.Fatalf("AppendMessage must use single-RTT CTE UPDATE...RETURNING + INSERT...SELECT FROM upd, got: %s", cteSQL)
	}

	// 2. Full PG17 integration regression when DATABASE_URL is configured.
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	defer pool.Close()

	var orgID, spaceID, userID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations WHERE slug = 'default'`).Scan(&orgID); err != nil {
		t.Skipf("default org not seeded: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = 'org-all'`).Scan(&spaceID); err != nil {
		t.Skipf("default space not seeded: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM users WHERE username = 'admin'`).Scan(&userID); err != nil {
		t.Skipf("default user not seeded: %v", err)
	}

	store := NewPGStore(pool)
	conv, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		OwnerID: userID,
		Title:   "Recent 80 Regression " + uuid.NewString()[:8],
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	t.Cleanup(func() {
		_ = store.DeleteConversation(context.Background(), conv.ID)
	})

	const totalMsgs = 120
	for i := 1; i <= totalMsgs; i++ {
		msg, err := store.AppendMessage(ctx, AppendMessageInput{
			ConversationID: conv.ID,
			SenderType:     SenderUser,
			ContentMD:      fmt.Sprintf("turn-%03d", i),
		})
		if err != nil {
			t.Fatalf("AppendMessage #%d: %v", i, err)
		}
		if msg.Seq != int64(i) {
			t.Fatalf("AppendMessage #%d seq=%d, want %d", i, msg.Seq, i)
		}
	}

	// afterSeq=0, limit=80 MUST return the latest 80 messages (41..120) in ascending order!
	recent80, err := store.ListMessages(ctx, conv.ID, 0, 80)
	if err != nil {
		t.Fatalf("ListMessages(0, 80): %v", err)
	}
	if len(recent80) != 80 {
		t.Fatalf("len(recent80) = %d, want 80", len(recent80))
	}
	if recent80[0].Seq != 41 || recent80[79].Seq != 120 {
		t.Fatalf("recent80 seq range = [%d..%d], want [41..120]", recent80[0].Seq, recent80[79].Seq)
	}
	for i := 1; i < len(recent80); i++ {
		if recent80[i].Seq != recent80[i-1].Seq+1 {
			t.Fatalf("recent80 not strictly ascending at idx %d: %d -> %d", i, recent80[i-1].Seq, recent80[i].Seq)
		}
	}

	// afterSeq=40, limit=20 MUST preserve incremental forward pagination (41..60).
	inc20, err := store.ListMessages(ctx, conv.ID, 40, 20)
	if err != nil {
		t.Fatalf("ListMessages(40, 20): %v", err)
	}
	if len(inc20) != 20 || inc20[0].Seq != 41 || inc20[19].Seq != 60 {
		t.Fatalf("incremental page = len %d [%d..%d], want len 20 [41..60]", len(inc20), inc20[0].Seq, inc20[len(inc20)-1].Seq)
	}
}

func BenchmarkHubPublishBroadcast(b *testing.B) {
	hub := NewHub(DefaultReplayBufferBytes)
	const subscribers = 16
	cancels := make([]func(), subscribers)
	done := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < subscribers; i++ {
		_, ch, cancel := hub.Subscribe("conv-bench", 0)
		cancels[i] = cancel
		wg.Add(1)
		go func(evCh <-chan StreamEvent) {
			defer wg.Done()
			var sink bytes.Buffer
			for {
				select {
				case ev, ok := <-evCh:
					if !ok {
						return
					}
					sink.Reset()
					_ = WriteSSEEvent(&sink, ev)
				case <-done:
					return
				}
			}
		}(ch)
	}
	payload := map[string]any{"delta": "streaming token chunk payload", "idx": 1}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hub.Publish("conv-bench", EventTextDelta, payload)
	}
	b.StopTimer()
	close(done)
	for _, cancel := range cancels {
		cancel()
	}
	wg.Wait()
}
