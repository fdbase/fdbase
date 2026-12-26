package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type testPGFixture struct {
	pool      *pgxpool.Pool
	orgID     string
	spaceID   string
	spaceSlug string
	userID    string
}

func openIsolatedTestPG(t *testing.T) testPGFixture {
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

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	orgSlug := "apv-test-org-" + suffix
	spaceSlug := "apv-space-" + suffix
	username := "apv_user_" + suffix

	var orgID, userID, spaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, orgSlug, "Approvals Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed test org: %v", err)
	}

	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Approvals Tester', 'owner', 'active')
		RETURNING id::text
	`, orgID, username, username+"@test.local").Scan(&userID); err != nil {
		t.Fatalf("seed test user: %v", err)
	}

	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Approvals Test Space', $4)
		RETURNING id::text
	`, orgID, userID, spaceSlug, "/tmp/fdbase-test/"+spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("seed test space: %v", err)
	}

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM audit_logs WHERE org_id = $1::uuid`, orgID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	return testPGFixture{
		pool:      pool,
		orgID:     orgID,
		spaceID:   spaceID,
		spaceSlug: spaceSlug,
		userID:    userID,
	}
}

func TestBuildAbstractCard_PendingAndTerminal(t *testing.T) {
	reqID := "550e8400-e29b-41d4-a716-446655440000"
	summaryJSON := json.RawMessage(`{
		"title": "Low Margin Exception: ACME Industrial Corp",
		"summary": "Quote margin 11.4% is below 15.0% floor for ACME-DRV-48V-20A",
		"customer": "ACME Industrial Corp (USA)",
		"margin_pct": 11.4,
		"historical_floor_margin_pct": 15.0,
		"impact_amount_usd": 75000
	}`)

	pendingReq := ApprovalRequest{
		ID:             reqID,
		OrgID:          "00000000-0000-0000-0000-000000000001",
		SpaceID:        "00000000-0000-0000-0000-000000000002",
		SpaceSlug:      "org-all",
		Kind:           KindToolL3,
		Status:         StatusPending,
		ContextSummary: summaryJSON,
	}

	card, err := BuildAbstractCard(pendingReq, "https://box.acme.example/")
	if err != nil {
		t.Fatalf("BuildAbstractCard(pending) failed: %v", err)
	}
	if err := card.Validate(); err != nil {
		t.Fatalf("card.Validate() failed: %v", err)
	}
	if len(card.Actions) != 2 {
		t.Fatalf("expected 2 actions on pending card, got %d", len(card.Actions))
	}
	for _, act := range card.Actions {
		if len(act.CallbackToken) == 0 || len(act.CallbackToken) > extsdk.MaxCallbackTokenBytes {
			t.Fatalf("action %q callback token %q length %d exceeds %d bytes",
				act.ID, act.CallbackToken, len(act.CallbackToken), extsdk.MaxCallbackTokenBytes)
		}
	}

	decOK, shortOK, ok := ParseCallbackToken(card.Actions[0].CallbackToken)
	if !ok || decOK != DecisionApproved || shortOK != ShortApprovalID(reqID) {
		t.Fatalf("ParseCallbackToken(approve) = (%q, %q, %v), want (%q, %q, true)",
			decOK, shortOK, ok, DecisionApproved, ShortApprovalID(reqID))
	}
	decNo, shortNo, ok := ParseCallbackToken(card.Actions[1].CallbackToken)
	if !ok || decNo != DecisionRejected || shortNo != ShortApprovalID(reqID) {
		t.Fatalf("ParseCallbackToken(reject) = (%q, %q, %v), want (%q, %q, true)",
			decNo, shortNo, ok, DecisionRejected, ShortApprovalID(reqID))
	}

	wantURL := "https://box.acme.example/approvals/" + reqID
	if card.FallbackURL != wantURL {
		t.Fatalf("FallbackURL = %q, want %q", card.FallbackURL, wantURL)
	}
	if !strings.Contains(card.FallbackText, "/approve "+ShortApprovalID(reqID)) ||
		!strings.Contains(card.FallbackText, wantURL) {
		t.Fatalf("FallbackText missing tier-3 command or URL: %q", card.FallbackText)
	}

	// Terminal card must omit interactive actions and include an outcome section.
	now := time.Now().UTC()
	decidedReq := pendingReq
	decidedReq.Status = StatusApproved
	decidedReq.DecidedBy = "boss-1"
	decidedReq.DecisionNote = "Approved for strategic Q2 deal"
	decidedReq.DecidedAt = &now

	terminalCard, err := BuildAbstractCard(decidedReq, "https://box.acme.example")
	if err != nil {
		t.Fatalf("BuildAbstractCard(approved) failed: %v", err)
	}
	if len(terminalCard.Actions) != 0 {
		t.Fatalf("expected 0 actions on terminal card, got %d", len(terminalCard.Actions))
	}
	if len(terminalCard.Sections) < 2 {
		t.Fatalf("expected outcome section on terminal card, got %d sections", len(terminalCard.Sections))
	}
}

func TestService_PG_Create_Get_List_Validation(t *testing.T) {
	fx := openIsolatedTestPG(t)
	ctx := context.Background()

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	var createdEvents []drivers.Event
	var mu sync.Mutex
	sub, err := bus.Subscribe(EventApprovalCreated, func(_ context.Context, evt drivers.Event) {
		mu.Lock()
		createdEvents = append(createdEvents, evt)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("Subscribe failed: %v", err)
	}
	defer sub.Unsubscribe()

	svc := NewService(fx.pool, bus)

	// 1. Empty list returns non-nil [] (serializes to "[]", never "null").
	empty, err := svc.List(ctx, ListFilter{OrgID: fx.orgID})
	if err != nil {
		t.Fatalf("List empty failed: %v", err)
	}
	if empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", empty)
	}
	if raw, _ := json.Marshal(empty); string(raw) != "[]" {
		t.Fatalf("empty list JSON = %s, want []", raw)
	}

	// 2. Invalid kind (violating slug format) must be rejected; open namespaced slugs are accepted.
	if _, err := svc.Create(ctx, CreateInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Kind:    "INVALID KIND!",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid kind, got %v", err)
	}

	// 3. Create valid approval via space_slug, verify 7-day default expiration and event emission.
	before := time.Now().UTC()
	created, err := svc.Create(ctx, CreateInput{
		OrgID:          fx.orgID,
		SpaceSlug:      fx.spaceSlug,
		Kind:           KindExtractImport,
		ContextSummary: json.RawMessage(`{"title":"Import 48 quotes","margin_pct":11.4}`),
		Payload:        json.RawMessage(`{"table_slug":"trade_quotes","rows":48}`),
		RequestedBy:    fx.userID,
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if created.Status != StatusPending || created.SpaceSlug != fx.spaceSlug {
		t.Fatalf("unexpected created approval: %+v", created)
	}
	if created.ExpiresAt == nil {
		t.Fatal("expected default expires_at to be populated")
	}
	ttl := created.ExpiresAt.Sub(before)
	if ttl < DefaultExpiration-time.Minute || ttl > DefaultExpiration+time.Minute {
		t.Fatalf("default TTL = %v, want ~%v", ttl, DefaultExpiration)
	}

	// 4. Get round-trip.
	got, err := svc.Get(ctx, created.ID)
	if err != nil {
		t.Fatalf("Get failed: %v", err)
	}
	if got.ID != created.ID || got.Kind != KindExtractImport || got.SpaceSlug != fx.spaceSlug {
		t.Fatalf("Get mismatch: %+v", got)
	}

	// 5. List filters by status & kind.
	listed, err := svc.List(ctx, ListFilter{
		OrgID:     fx.orgID,
		SpaceSlug: fx.spaceSlug,
		Status:    StatusPending,
		Kind:      KindExtractImport,
	})
	if err != nil {
		t.Fatalf("List filtered failed: %v", err)
	}
	if len(listed) != 1 || listed[0].ID != created.ID {
		t.Fatalf("unexpected filtered list: %+v", listed)
	}

	// 6. Verify CloudEvent approval.created was published.
	mu.Lock()
	evtCount := len(createdEvents)
	mu.Unlock()
	if evtCount != 1 {
		t.Fatalf("expected 1 approval.created event, got %d", evtCount)
	}
}

func seedSecondApproverPG(t *testing.T, fx testPGFixture) string {
	t.Helper()
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	username := "apv_coadmin_" + suffix
	var approverID string
	if err := fx.pool.QueryRow(context.Background(), `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Approvals Co-Admin', 'admin', 'active')
		RETURNING id::text
	`, fx.orgID, username, username+"@test.local").Scan(&approverID); err != nil {
		t.Fatalf("seed second approver: %v", err)
	}
	return approverID
}

func TestService_PG_ConcurrentDecide_10Goroutines(t *testing.T) {
	fx := openIsolatedTestPG(t)
	ctx := context.Background()
	approverID := seedSecondApproverPG(t, fx)

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	var decidedEventCount atomic.Int32
	sub, err := bus.Subscribe(EventApprovalDecided, func(_ context.Context, evt drivers.Event) {
		decidedEventCount.Add(1)
	})
	if err != nil {
		t.Fatalf("Subscribe failed: %v", err)
	}
	defer sub.Unsubscribe()

	svc := NewService(fx.pool, bus)
	req, err := svc.Create(ctx, CreateInput{
		OrgID:          fx.orgID,
		SpaceID:        fx.spaceID,
		Kind:           KindToolL3,
		ContextSummary: json.RawMessage(`{"title":"Concurrent Lock Test","customer":"ACME"}`),
		Payload:        json.RawMessage(`{"action":"send_pi_email"}`),
		RequestedBy:    fx.userID,
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	const concurrency = 10
	startCh := make(chan struct{})
	var wg sync.WaitGroup
	var successCount atomic.Int32
	var alreadyDecidedCount atomic.Int32
	var otherErrors []error
	var errMu sync.Mutex
	var winner ApprovalRequest

	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startCh
			decision := DecisionApproved
			if idx%2 == 1 {
				decision = DecisionRejected
			}
			res, err := svc.Decide(ctx, req.ID, approverID, decision, fmt.Sprintf("worker-%d", idx))
			if err == nil {
				successCount.Add(1)
				errMu.Lock()
				winner = res
				errMu.Unlock()
				return
			}
			if errors.Is(err, ErrAlreadyDecided) {
				alreadyDecidedCount.Add(1)
				return
			}
			errMu.Lock()
			otherErrors = append(otherErrors, fmt.Errorf("worker-%d: %w", idx, err))
			errMu.Unlock()
		}(i)
	}

	close(startCh)
	wg.Wait()

	if len(otherErrors) > 0 {
		t.Fatalf("unexpected non-conflict errors during concurrent Decide: %v", otherErrors)
	}
	if got := successCount.Load(); got != 1 {
		t.Fatalf("concurrent Decide winners = %d, want EXACTLY 1", got)
	}
	if got := alreadyDecidedCount.Load(); got != concurrency-1 {
		t.Fatalf("concurrent Decide ErrAlreadyDecided = %d, want EXACTLY %d", got, concurrency-1)
	}
	if got := decidedEventCount.Load(); got != 1 {
		t.Fatalf("approval.decided CloudEvent count = %d, want EXACTLY 1", got)
	}

	// Verify final DB row matches the sole winner.
	persisted, err := svc.Get(ctx, req.ID)
	if err != nil {
		t.Fatalf("Get after concurrent Decide failed: %v", err)
	}
	if persisted.Status != winner.Status || persisted.DecisionNote != winner.DecisionNote || persisted.DecidedBy != approverID || persisted.DecidedAt == nil {
		t.Fatalf("persisted row %+v does not match winner %+v", persisted, winner)
	}
}

func TestService_PG_Cancel_And_ExpirePending(t *testing.T) {
	fx := openIsolatedTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	// 1. Cancel pending request -> subsequent Decide must fail with ErrAlreadyDecided.
	reqCancel, err := svc.Create(ctx, CreateInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spaceID,
		Kind:        KindWorkflowGate,
		RequestedBy: fx.userID,
	})
	if err != nil {
		t.Fatalf("Create reqCancel failed: %v", err)
	}
	cancelled, err := svc.Cancel(ctx, reqCancel.ID, fx.userID)
	if err != nil {
		t.Fatalf("Cancel failed: %v", err)
	}
	if cancelled.Status != StatusCancelled {
		t.Fatalf("cancelled status = %q, want %q", cancelled.Status, StatusCancelled)
	}
	if _, err := svc.Decide(ctx, reqCancel.ID, fx.userID, DecisionApproved, "too late"); !errors.Is(err, ErrAlreadyDecided) {
		t.Fatalf("Decide after Cancel err = %v, want ErrAlreadyDecided", err)
	}

	// 2. ExpirePending sweeps overdue pending requests.
	past := time.Now().UTC().Add(-2 * time.Minute)
	reqOverdue, err := svc.Create(ctx, CreateInput{
		OrgID:     fx.orgID,
		SpaceID:   fx.spaceID,
		Kind:      KindGitWrite,
		ExpiresAt: &past,
	})
	if err != nil {
		t.Fatalf("Create reqOverdue failed: %v", err)
	}

	expiredCount, err := svc.ExpirePending(ctx)
	if err != nil {
		t.Fatalf("ExpirePending failed: %v", err)
	}
	if expiredCount < 1 {
		t.Fatalf("ExpirePending count = %d, want >= 1", expiredCount)
	}
	gotOverdue, err := svc.Get(ctx, reqOverdue.ID)
	if err != nil {
		t.Fatalf("Get reqOverdue failed: %v", err)
	}
	if gotOverdue.Status != StatusExpired {
		t.Fatalf("overdue status = %q, want %q", gotOverdue.Status, StatusExpired)
	}

	// 3. Direct Decide on an overdue pending request before sweeper runs returns ErrExpired.
	reqOverdue2, err := svc.Create(ctx, CreateInput{
		OrgID:     fx.orgID,
		SpaceID:   fx.spaceID,
		Kind:      KindDevWorkPublish,
		ExpiresAt: &past,
	})
	if err != nil {
		t.Fatalf("Create reqOverdue2 failed: %v", err)
	}
	if _, err := svc.Decide(ctx, reqOverdue2.ID, fx.userID, DecisionApproved, "late"); !errors.Is(err, ErrExpired) {
		t.Fatalf("Decide on overdue pending err = %v, want ErrExpired", err)
	}
}

func TestService_PG_RecordAudit_And_ImpactSummary(t *testing.T) {
	fx := openIsolatedTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)
	approverID := seedSecondApproverPG(t, fx)

	// Record document extraction + AI draft Impact metrics directly.
	if err := svc.RecordAudit(ctx, AuditEntry{
		OrgID:      fx.orgID,
		SpaceID:    fx.spaceID,
		ActorType:  "agent",
		ActorID:    "pi-trade-assistant",
		Action:     "refinery.document.processed",
		TargetType: "space_file",
		TargetID:   "inquiries/ACME-2026-RFQ-089.md",
		ImpactMetrics: map[string]any{
			"documents_processed": 4,
			"ai_drafts_accepted":  3,
			"ai_drafts_edited":    1,
		},
		Detail: map[string]any{"kit": "trade-quote-bilingual"},
		IPAddr: "127.0.0.1",
	}); err != nil {
		t.Fatalf("RecordAudit failed: %v", err)
	}

	// Create 3 approvals: 1 approved, 1 rejected (blocks risk!), 1 stays pending.
	apvApprove, err := svc.Create(ctx, CreateInput{OrgID: fx.orgID, SpaceID: fx.spaceID, Kind: KindToolL3, RequestedBy: fx.userID})
	if err != nil {
		t.Fatalf("Create apvApprove failed: %v", err)
	}
	apvReject, err := svc.Create(ctx, CreateInput{OrgID: fx.orgID, SpaceID: fx.spaceID, Kind: KindExtractImport, RequestedBy: fx.userID})
	if err != nil {
		t.Fatalf("Create apvReject failed: %v", err)
	}
	if _, err := svc.Create(ctx, CreateInput{OrgID: fx.orgID, SpaceID: fx.spaceID, Kind: KindWorkflowGate, RequestedBy: fx.userID}); err != nil {
		t.Fatalf("Create apvPending failed: %v", err)
	}

	if _, err := svc.Decide(ctx, apvApprove.ID, approverID, DecisionApproved, "LGTM"); err != nil {
		t.Fatalf("Decide approve failed: %v", err)
	}
	if _, err := svc.Decide(ctx, apvReject.ID, approverID, DecisionRejected, "Margin too low"); err != nil {
		t.Fatalf("Decide reject failed: %v", err)
	}

	summary, err := svc.ImpactSummary(ctx, fx.orgID, 7)
	if err != nil {
		t.Fatalf("ImpactSummary failed: %v", err)
	}
	if summary.DocumentsProcessed != 4 {
		t.Fatalf("DocumentsProcessed = %d, want 4", summary.DocumentsProcessed)
	}
	if summary.RisksBlocked != 1 {
		t.Fatalf("RisksBlocked = %d, want 1", summary.RisksBlocked)
	}
	if summary.ApprovalsCreated != 3 || summary.ApprovalsDecided != 2 || summary.ApprovalsApproved != 1 || summary.ApprovalsRejected != 1 {
		t.Fatalf("unexpected approval counters: %+v", summary)
	}
	if summary.PendingApprovals != 1 {
		t.Fatalf("PendingApprovals = %d, want 1", summary.PendingApprovals)
	}
	if summary.AIDraftsAccepted != 3 || summary.AIDraftsEdited != 1 {
		t.Fatalf("unexpected AI draft counters: %+v", summary)
	}
	// Expected hours saved:
	// - audit entry: 4*0.35 + 3*0.20 = 1.40 + 0.60 = 2.00
	// - approved decision: 0.25
	// - rejected decision: 0.50
	// Total = 2.75 hours
	if summary.EstimatedHoursSaved != 2.75 {
		t.Fatalf("EstimatedHoursSaved = %.2f, want 2.75", summary.EstimatedHoursSaved)
	}
}
