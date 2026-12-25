package approvals

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/storage"
)

type hitlPGFixture struct {
	pool           *pgxpool.Pool
	orgID          string
	spacePublicID  string
	spacePrivateID string
	requesterID    string
	approverID     string
}

func openIsolatedHITLPG(t *testing.T) hitlPGFixture {
	t.Helper()
	return openIsolatedHITLPGTB(t)
}

func openIsolatedHITLPGTB(t testing.TB) hitlPGFixture {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{
			"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable",
			"postgres://fdbox:fdbox_change_me@127.0.0.1:5435/fdbox?sslmode=disable",
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var adminPool *pgxpool.Pool
	var baseDSN string
	var lastErr error
	for _, cand := range candidates {
		p, err := pgxpool.New(ctx, cand)
		if err != nil {
			lastErr = err
			continue
		}
		if err := p.Ping(ctx); err != nil {
			lastErr = err
			p.Close()
			continue
		}
		adminPool = p
		baseDSN = cand
		break
	}
	if adminPool == nil {
		t.Skipf("PG17 unreachable: %v", lastErr)
	}

	var rnd [6]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		adminPool.Close()
		t.Fatalf("rand: %v", err)
	}
	dbName := "fdbase_hitl18_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminPool.Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse dsn: %v", err)
	}
	u.Path = "/" + dbName

	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp db: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate failed: %v", err)
	}

	suf := hex.EncodeToString(rnd[:4])
	var fx hitlPGFixture
	fx.pool = pool

	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, 'HITL Test Org', 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, "hitl-org-"+suf).Scan(&fx.orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Requester Admin', 'admin', 'active')
		RETURNING id::text
	`, fx.orgID, "req_"+suf, "req_"+suf+"@test.local").Scan(&fx.requesterID); err != nil {
		t.Fatalf("seed requester: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Approver Owner', 'owner', 'active')
		RETURNING id::text
	`, fx.orgID, "apv_"+suf, "apv_"+suf+"@test.local").Scan(&fx.approverID); err != nil {
		t.Fatalf("seed approver: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Public Space', $4)
		RETURNING id::text
	`, fx.orgID, fx.approverID, "pub-"+suf, "/tmp/fdbase-hitl/pub-"+suf).Scan(&fx.spacePublicID); err != nil {
		t.Fatalf("seed public space: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'private', $3, 'Private Space', $4)
		RETURNING id::text
	`, fx.orgID, fx.approverID, "priv-"+suf, "/tmp/fdbase-hitl/priv-"+suf).Scan(&fx.spacePrivateID); err != nil {
		t.Fatalf("seed private space: %v", err)
	}
	return fx
}

func TestService_PG_SelfApprovalRejectedForHighRisk(t *testing.T) {
	fx := openIsolatedHITLPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	highReq, err := svc.Create(ctx, CreateInput{
		OrgID:          fx.orgID,
		SpaceID:        fx.spacePublicID,
		Kind:           KindGitWrite,
		ContextSummary: json.RawMessage(`{"title":"Push production release"}`),
		RequestedBy:    fx.requesterID,
	})
	if err != nil {
		t.Fatalf("Create high-risk approval: %v", err)
	}

	// Self-approval by requester MUST be rejected with ErrSelfApprovalForbidden!
	if _, err := svc.Decide(ctx, highReq.ID, fx.requesterID, DecisionApproved, "self approving"); !errors.Is(err, ErrSelfApprovalForbidden) {
		t.Fatalf("SECURITY: self-approval of high-risk request err = %v, want ErrSelfApprovalForbidden", err)
	}

	// Row must remain pending after rollback.
	stillPending, err := svc.Get(ctx, highReq.ID)
	if err != nil {
		t.Fatalf("Get after rejected self-approval: %v", err)
	}
	if stillPending.Status != StatusPending {
		t.Fatalf("expected status=pending after rejected self-approval, got %q", stillPending.Status)
	}

	// Distinct approver CAN approve it.
	approved, err := svc.Decide(ctx, highReq.ID, fx.approverID, DecisionApproved, "independent review passed")
	if err != nil {
		t.Fatalf("independent approver Decide failed: %v", err)
	}
	if approved.Status != StatusApproved || approved.DecidedBy != fx.approverID {
		t.Fatalf("unexpected approved row: %+v", approved)
	}
}

func TestService_PG_BatchDecideRejectsHighRiskEvenWhenAllowHighRiskTrue(t *testing.T) {
	fx := openIsolatedHITLPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	lowReq, err := svc.Create(ctx, CreateInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spacePublicID,
		Kind:        KindExtractImport,
		RequestedBy: fx.requesterID,
	})
	if err != nil {
		t.Fatalf("Create lowReq: %v", err)
	}
	highReq, err := svc.Create(ctx, CreateInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spacePublicID,
		Kind:        KindGitWrite,
		RequestedBy: fx.requesterID,
	})
	if err != nil {
		t.Fatalf("Create highReq: %v", err)
	}

	res, err := svc.BatchDecide(ctx, BatchDecideInput{
		OrgID:         fx.orgID,
		IDs:           []string{lowReq.ID, highReq.ID},
		Actor:         fx.approverID,
		Decision:      DecisionApproved,
		Note:          "batch attempt",
		AllowHighRisk: true, // MUST be ignored!
	})
	if err != nil {
		t.Fatalf("BatchDecide: %v", err)
	}
	if res.Succeeded != 1 || res.Failed != 1 {
		t.Fatalf("expected 1 succeeded (low) and 1 failed (high), got %+v", res)
	}

	gotHigh, err := svc.Get(ctx, highReq.ID)
	if err != nil {
		t.Fatalf("Get highReq: %v", err)
	}
	if gotHigh.Status != StatusPending {
		t.Fatalf("SECURITY: high-risk approval was decided via BatchDecide AllowHighRisk=true, status=%q", gotHigh.Status)
	}
}

func TestService_PG_DecideAndCancelAtomicallyEnqueueHITLResumeTx(t *testing.T) {
	fx := openIsolatedHITLPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	req1, err := svc.Create(ctx, CreateInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spacePublicID,
		Kind:        KindWorkflowGate,
		RequestedBy: fx.requesterID,
	})
	if err != nil {
		t.Fatalf("Create req1: %v", err)
	}
	if _, err := svc.Decide(ctx, req1.ID, fx.approverID, DecisionApproved, "ship it"); err != nil {
		t.Fatalf("Decide req1: %v", err)
	}

	req2, err := svc.Create(ctx, CreateInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spacePublicID,
		Kind:        KindWorkflowGate,
		RequestedBy: fx.requesterID,
	})
	if err != nil {
		t.Fatalf("Create req2: %v", err)
	}
	if _, err := svc.Cancel(ctx, req2.ID, fx.requesterID); err != nil {
		t.Fatalf("Cancel req2: %v", err)
	}

	jobsList, err := platformjobs.ListJobs(ctx, fx.pool, platformjobs.ListFilter{
		Queue: platformjobs.QueueHITLResume,
		Limit: 20,
	})
	if err != nil {
		t.Fatalf("ListJobs hitl_resume: %v", err)
	}
	seen := map[string]bool{}
	for _, j := range jobsList {
		seen[j.DedupeKey] = true
	}
	if !seen["hitl_resume:"+req1.ID] {
		t.Fatalf("Decide() did not atomically persist hitl_resume job for %s (jobs=%+v)", req1.ID, jobsList)
	}
	if !seen["hitl_resume:"+req2.ID] {
		t.Fatalf("Cancel() did not atomically persist hitl_resume job for %s (jobs=%+v)", req2.ID, jobsList)
	}
}

func TestService_PG_ListWithMeta_SQLSpaceFilteringCountsAndPagination(t *testing.T) {
	fx := openIsolatedHITLPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	// Create 3 pending in public space and 4 pending in private space.
	for i := 0; i < 3; i++ {
		if _, err := svc.Create(ctx, CreateInput{
			OrgID:       fx.orgID,
			SpaceID:     fx.spacePublicID,
			Kind:        KindExtractImport,
			RequestedBy: fx.requesterID,
		}); err != nil {
			t.Fatalf("create pub %d: %v", i, err)
		}
	}
	for i := 0; i < 4; i++ {
		if _, err := svc.Create(ctx, CreateInput{
			OrgID:       fx.orgID,
			SpaceID:     fx.spacePrivateID,
			Kind:        KindGitWrite,
			RequestedBy: fx.approverID,
		}); err != nil {
			t.Fatalf("create priv %d: %v", i, err)
		}
	}

	// Restricted caller with ONLY spacePublicID must see Pending=3, Total=3, and exact pagination (limit=2, offset=0 -> 2; offset=2 -> 1).
	page1, total1, counts1, err := svc.ListWithMeta(ctx, ListFilter{
		OrgID:               fx.orgID,
		AllowedSpaceIDs:     []string{fx.spacePublicID},
		RestrictSpaceAccess: true,
		Limit:               2,
		Offset:              0,
	})
	if err != nil {
		t.Fatalf("ListWithMeta page1: %v", err)
	}
	if counts1.Pending != 3 || counts1.Total != 3 || total1 != 3 {
		t.Fatalf("LEAK: restricted counts/total = %+v total=%d, want 3 (private space leaked!)", counts1, total1)
	}
	if len(page1) != 2 {
		t.Fatalf("page1 len = %d, want 2", len(page1))
	}

	page2, total2, _, err := svc.ListWithMeta(ctx, ListFilter{
		OrgID:               fx.orgID,
		AllowedSpaceIDs:     []string{fx.spacePublicID},
		RestrictSpaceAccess: true,
		Limit:               2,
		Offset:              2,
	})
	if err != nil {
		t.Fatalf("ListWithMeta page2: %v", err)
	}
	if total2 != 3 || len(page2) != 1 {
		t.Fatalf("page2 len=%d total=%d, want len=1 total=3", len(page2), total2)
	}

	// Restricted caller with ZERO accessible spaces must fail closed (0 items, 0 counts).
	emptyItems, emptyTotal, emptyCounts, err := svc.ListWithMeta(ctx, ListFilter{
		OrgID:               fx.orgID,
		AllowedSpaceIDs:     nil,
		RestrictSpaceAccess: true,
		Limit:               10,
	})
	if err != nil {
		t.Fatalf("ListWithMeta empty restricted: %v", err)
	}
	if len(emptyItems) != 0 || emptyTotal != 0 || emptyCounts.Total != 0 {
		t.Fatalf("LEAK: zero-access caller saw items=%d total=%d counts=%+v", len(emptyItems), emptyTotal, emptyCounts)
	}
}

func TestService_PG_CancelRejectsExpired_And_ExpiryWritesAuditAndEvent(t *testing.T) {
	fx := openIsolatedHITLPG(t)
	ctx := context.Background()

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	var mu sync.Mutex
	var events []ApprovalEventData
	sub, err := bus.Subscribe(EventApprovalDecided, func(_ context.Context, ev drivers.Event) {
		var d ApprovalEventData
		if json.Unmarshal(ev.Data, &d) == nil {
			mu.Lock()
			events = append(events, d)
			mu.Unlock()
		}
	})
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	baseNow := time.Now().UTC().Truncate(time.Second)
	currentNow := baseNow
	svc := NewService(fx.pool, bus)
	svc.nowFn = func() time.Time { return currentNow }

	// 1. Create an approval expiring in 10 minutes, then advance s.nowFn past expiration.
	expAt := baseNow.Add(10 * time.Minute)
	reqForCancel, err := svc.Create(ctx, CreateInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spacePublicID,
		Kind:        KindToolL3,
		RequestedBy: fx.requesterID,
		ExpiresAt:   &expAt,
	})
	if err != nil {
		t.Fatalf("Create reqForCancel: %v", err)
	}

	reqForDecide, err := svc.Create(ctx, CreateInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spacePublicID,
		Kind:        KindToolL3,
		RequestedBy: fx.requesterID,
		ExpiresAt:   &expAt,
	})
	if err != nil {
		t.Fatalf("Create reqForDecide: %v", err)
	}

	// Advance service clock past expires_at (PG wall clock is still before expAt!).
	currentNow = baseNow.Add(20 * time.Minute)

	// Cancel on expired item must return ErrExpired, mark expired, write approval.expired audit & emit EventApprovalDecided.
	if _, err := svc.Cancel(ctx, reqForCancel.ID, fx.requesterID); !errors.Is(err, ErrExpired) {
		t.Fatalf("Cancel on expired item err = %v, want ErrExpired", err)
	}
	gotCancel, err := svc.Get(ctx, reqForCancel.ID)
	if err != nil {
		t.Fatalf("Get reqForCancel: %v", err)
	}
	if gotCancel.Status != StatusExpired {
		t.Fatalf("reqForCancel status = %q, want %q", gotCancel.Status, StatusExpired)
	}

	// Decide on expired item (detected via s.now()) must also return ErrExpired, write approval.expired audit & emit EventApprovalDecided.
	if _, err := svc.Decide(ctx, reqForDecide.ID, fx.approverID, DecisionApproved, "late"); !errors.Is(err, ErrExpired) {
		t.Fatalf("Decide on expired item err = %v, want ErrExpired", err)
	}

	// Verify approval.expired audit entries exist for BOTH requests.
	for _, targetID := range []string{reqForCancel.ID, reqForDecide.ID} {
		var cnt int
		if err := fx.pool.QueryRow(ctx, `
			SELECT COUNT(*) FROM audit_logs
			WHERE org_id = $1::uuid AND action = 'approval.expired' AND target_id = $2
		`, fx.orgID, targetID).Scan(&cnt); err != nil {
			t.Fatalf("query approval.expired audit for %s: %v", targetID, err)
		}
		if cnt != 1 {
			t.Fatalf("expected 1 approval.expired audit entry for %s, got %d", targetID, cnt)
		}
	}

	// Verify EventApprovalDecided with status="expired" was emitted for both.
	mu.Lock()
	expiredEvents := map[string]bool{}
	for _, ev := range events {
		if ev.Status == StatusExpired {
			expiredEvents[ev.ApprovalID] = true
		}
	}
	mu.Unlock()
	for _, targetID := range []string{reqForCancel.ID, reqForDecide.ID} {
		if !expiredEvents[targetID] {
			t.Fatalf("expected EventApprovalDecided(status=expired) for %s, got events=%+v", targetID, events)
		}
	}
}

func TestService_PG_SingleOwnerOPCSelfApprovalSecurityMatrix(t *testing.T) {
	fx := openIsolatedHITLPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	// Helper to create an isolated org with specified mode, active approvers, and a high-risk approval requested by the owner.
	seedOrg := func(t *testing.T, slug, mode string, addSecondApprover bool) (orgID, ownerID, spaceID, approvalID string) {
		t.Helper()
		if err := fx.pool.QueryRow(ctx, `
			INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
			VALUES ($1, $2, $3, 'USD', 'en', 'UTC')
			RETURNING id::text
		`, slug, "Org "+slug, mode).Scan(&orgID); err != nil {
			t.Fatalf("seed org %s: %v", slug, err)
		}
		if err := fx.pool.QueryRow(ctx, `
			INSERT INTO users (org_id, username, email, display_name, role, status)
			VALUES ($1::uuid, $2, $3, 'Solo Owner', 'owner', 'active')
			RETURNING id::text
		`, orgID, "owner_"+slug, "owner_"+slug+"@test.local").Scan(&ownerID); err != nil {
			t.Fatalf("seed owner %s: %v", slug, err)
		}
		if addSecondApprover {
			if _, err := fx.pool.Exec(ctx, `
				INSERT INTO users (org_id, username, email, display_name, role, status)
				VALUES ($1::uuid, $2, $3, 'Second Admin', 'admin', 'active')
			`, orgID, "admin2_"+slug, "admin2_"+slug+"@test.local"); err != nil {
				t.Fatalf("seed second admin %s: %v", slug, err)
			}
		}
		if err := fx.pool.QueryRow(ctx, `
			INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
			VALUES ($1::uuid, $2::uuid, 'personal', $3, 'Personal Space', $4)
			RETURNING id::text
		`, orgID, ownerID, "sp-"+slug, "/tmp/fdbase-hitl/sp-"+slug).Scan(&spaceID); err != nil {
			t.Fatalf("seed space %s: %v", slug, err)
		}
		req, err := svc.Create(ctx, CreateInput{
			OrgID:          orgID,
			SpaceID:        spaceID,
			Kind:           KindGitWrite,
			ContextSummary: json.RawMessage(`{"title":"High-risk push","risk_level":"high"}`),
			RequestedBy:    ownerID,
		})
		if err != nil {
			t.Fatalf("create high-risk approval for %s: %v", slug, err)
		}
		return orgID, ownerID, spaceID, req.ID
	}

	// Case 1 & 2: OPC mode with 1 active owner -> rejected without ack, approved with ack + audit_logs flag.
	opcOrgID, opcOwnerID, _, opcApprovalID := seedOrg(t, "opc-solo", "opc", false)
	if !svc.CanSingleOwnerSelfApprove(ctx, opcOrgID, opcOwnerID) {
		t.Fatalf("expected CanSingleOwnerSelfApprove=true for sole OPC owner")
	}

	// 1a. Without self_confirm_ack -> ErrSelfApprovalConfirmationRequired, row remains pending.
	if _, err := svc.Decide(ctx, opcApprovalID, opcOwnerID, DecisionApproved, "forgot ack"); !errors.Is(err, ErrSelfApprovalConfirmationRequired) {
		t.Fatalf("OPC sole owner without ack err = %v, want ErrSelfApprovalConfirmationRequired", err)
	}
	stillPending, err := svc.Get(ctx, opcApprovalID)
	if err != nil || stillPending.Status != StatusPending {
		t.Fatalf("expected pending after missing self_confirm_ack, got status=%q err=%v", stillPending.Status, err)
	}

	// 1b. With self_confirm_ack=true -> approved + immutable audit_logs explicitly marks single_owner_self_approved.
	approved, err := svc.DecideWithOptions(ctx, opcApprovalID, opcOwnerID, DecisionApproved, "verified solo action", DecideOptions{
		SelfConfirmAck: true,
	})
	if err != nil {
		t.Fatalf("OPC sole owner with self_confirm_ack failed: %v", err)
	}
	if approved.Status != StatusApproved || approved.DecidedBy != opcOwnerID {
		t.Fatalf("unexpected approved record: %+v", approved)
	}
	var auditDetailRaw []byte
	if err := fx.pool.QueryRow(ctx, `
		SELECT detail
		FROM audit_logs
		WHERE org_id = $1::uuid AND action = $2 AND target_id = $3
		ORDER BY id DESC
		LIMIT 1
	`, opcOrgID, EventApprovalDecided, opcApprovalID).Scan(&auditDetailRaw); err != nil {
		t.Fatalf("query audit_logs for single_owner_self_approved: %v", err)
	}
	var auditDetail map[string]any
	if err := json.Unmarshal(auditDetailRaw, &auditDetail); err != nil {
		t.Fatalf("unmarshal audit detail: %v", err)
	}
	if v, _ := auditDetail["single_owner_self_approved"].(bool); !v {
		t.Fatalf("SECURITY: audit_logs missing single_owner_self_approved=true, got detail=%s", string(auditDetailRaw))
	}

	// Case 3: OPC mode with 2 active approvers (owner + admin) -> FORCED ErrSelfApprovalForbidden even with self_confirm_ack=true!
	opcTwoOrgID, opcTwoOwnerID, _, opcTwoApprovalID := seedOrg(t, "opc-two", "opc", true)
	if svc.CanSingleOwnerSelfApprove(ctx, opcTwoOrgID, opcTwoOwnerID) {
		t.Fatalf("SECURITY: expected CanSingleOwnerSelfApprove=false when 2 active approvers exist")
	}
	if _, err := svc.DecideWithOptions(ctx, opcTwoApprovalID, opcTwoOwnerID, DecisionApproved, "bypass attempt", DecideOptions{
		SelfConfirmAck: true,
	}); !errors.Is(err, ErrSelfApprovalForbidden) {
		t.Fatalf("SECURITY: OPC org with 2 active approvers err = %v, want ErrSelfApprovalForbidden", err)
	}
	gotOpcTwo, _ := svc.Get(ctx, opcTwoApprovalID)
	if gotOpcTwo.Status != StatusPending {
		t.Fatalf("SECURITY: OPC 2-approver row must remain pending, got %q", gotOpcTwo.Status)
	}

	// Case 4: Enterprise mode with ONLY 1 active owner -> FORCED ErrSelfApprovalForbidden even with self_confirm_ack=true!
	entSoloOrgID, entSoloOwnerID, _, entSoloApprovalID := seedOrg(t, "ent-solo", "enterprise", false)
	if svc.CanSingleOwnerSelfApprove(ctx, entSoloOrgID, entSoloOwnerID) {
		t.Fatalf("SECURITY: expected CanSingleOwnerSelfApprove=false in enterprise mode even with 1 owner")
	}
	if _, err := svc.DecideWithOptions(ctx, entSoloApprovalID, entSoloOwnerID, DecisionApproved, "enterprise bypass attempt", DecideOptions{
		SelfConfirmAck: true,
	}); !errors.Is(err, ErrSelfApprovalForbidden) {
		t.Fatalf("SECURITY: enterprise org with 1 owner err = %v, want ErrSelfApprovalForbidden", err)
	}
	gotEntSolo, _ := svc.Get(ctx, entSoloApprovalID)
	if gotEntSolo.Status != StatusPending {
		t.Fatalf("SECURITY: enterprise 1-owner row must remain pending, got %q", gotEntSolo.Status)
	}
}
