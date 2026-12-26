package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

type stubMetricCollector struct {
	name string
	snap contracts.ModuleMetricSnapshot
	err  error
}

func (c stubMetricCollector) CollectorName() string { return c.name }
func (c stubMetricCollector) CollectDashboardMetrics(_ context.Context, _ contracts.MetricScope) (contracts.ModuleMetricSnapshot, error) {
	if c.err != nil {
		return contracts.ModuleMetricSnapshot{}, c.err
	}
	return c.snap, nil
}

func TestTypesRiskCardAndHelpersUnit(t *testing.T) {
	// IsValidStatus
	for _, s := range []string{StatusPending, StatusApproved, StatusRejected, StatusExpired, StatusCancelled} {
		if !IsValidStatus(s) {
			t.Errorf("IsValidStatus(%q) = false, want true", s)
		}
	}
	for _, bad := range []string{"", "unknown", "PENDING"} {
		if IsValidStatus(bad) {
			t.Errorf("IsValidStatus(%q) = true, want false", bad)
		}
	}

	// normalizeRiskTier & ClassifyRiskWith
	if tier, ok := normalizeRiskTier("  HIGH "); !ok || tier != RiskHigh {
		t.Fatalf("normalizeRiskTier(HIGH) = (%q, %v)", tier, ok)
	}
	if _, ok := normalizeRiskTier("extreme"); ok {
		t.Fatal("expected invalid risk tier to fail")
	}

	// ContextSummary fallback from invalid risk_level -> valid "risk" key.
	reqWithRiskKey := ApprovalRequest{
		Kind:           KindExtractImport,
		ContextSummary: json.RawMessage(`{"risk_level":"invalid","risk":"critical"}`),
	}
	if got := ClassifyRiskWith(reqWithRiskKey); got != RiskCritical {
		t.Fatalf("ClassifyRiskWith(risk=critical) = %q, want critical", got)
	}

	// Pluggable RiskClassifier hooks: nil, unmatched, invalid-return, valid-return.
	gotHook := ClassifyRiskWith(
		ApprovalRequest{Kind: KindExtractImport, ContextSummary: json.RawMessage(`{"op":"bulk"}`)},
		nil,
		func(ApprovalRequest) (string, bool) { return "", false },
		func(ApprovalRequest) (string, bool) { return "not-a-tier", true },
		func(ApprovalRequest) (string, bool) { return "high", true },
	)
	if gotHook != RiskHigh {
		t.Fatalf("ClassifyRiskWith(hook) = %q, want high", gotHook)
	}

	// Kind defaults including custom namespaced kind (KindToolL3 and unknown kinds fail closed to RiskHigh).
	kindDefaults := map[string]string{
		KindGitWrite:       RiskHigh,
		KindDevWorkPublish: RiskHigh,
		KindToolL3:         RiskHigh,
		KindWorkflowGate:   RiskMedium,
		KindExtractImport:  RiskLow,
		"ext.crm.export":   RiskHigh,
	}
	for kind, want := range kindDefaults {
		if got := ClassifyRisk(ApprovalRequest{Kind: kind}); got != want {
			t.Errorf("ClassifyRisk(%q) = %q, want %q", kind, got, want)
		}
	}

	// Nil receiver guards on Service.
	var nilSvc *Service
	if nilSvc.Pool() != nil {
		t.Fatal("expected nil Service.Pool() == nil")
	}
	if cnt, err := nilSvc.CountPending(context.Background(), uuid.NewString(), nil, true); err != nil || cnt != 0 {
		t.Fatalf("nil Service.CountPending = (%d, %v), want (0, nil)", cnt, err)
	}
	if got := nilSvc.ClassifyRisk(ApprovalRequest{Kind: KindGitWrite}); got != RiskHigh {
		t.Fatalf("nil Service.ClassifyRisk = %q, want high", got)
	}
	nilSvc.RegisterRiskClassifier("noop", nil)()
	nilSvc.RegisterMetricCollector(nil)()
	nilSvc.SetExplicitCollectorsOnly(true)
	if snap := nilSvc.collectModuleMetrics(context.Background(), contracts.MetricScope{}); snap != (contracts.ModuleMetricSnapshot{}) {
		t.Fatalf("nil Service.collectModuleMetrics = %+v, want zero", snap)
	}
	if nilSvc.now().IsZero() {
		t.Fatal("nil Service.now() returned zero time")
	}
	nilSvc.enrichApprovalRequest(nil, time.Now().UTC())

	// matchesRiskFilter, riskSortWeight, statusSortWeight
	if !matchesRiskFilter(RiskLow, "") || !matchesRiskFilter(RiskLow, "all") {
		t.Fatal("expected empty/all risk filter to match")
	}
	if !matchesRiskFilter(RiskHigh, "high_plus") || !matchesRiskFilter(RiskCritical, "high_plus") || matchesRiskFilter(RiskMedium, "high_plus") {
		t.Fatal("high_plus risk filter mismatch")
	}
	if !matchesRiskFilter(RiskMedium, RiskMedium) || matchesRiskFilter(RiskLow, RiskMedium) {
		t.Fatal("exact risk filter mismatch")
	}
	if !(riskSortWeight(RiskCritical) > riskSortWeight(RiskHigh) &&
		riskSortWeight(RiskHigh) > riskSortWeight(RiskMedium) &&
		riskSortWeight(RiskMedium) > riskSortWeight(RiskLow) &&
		riskSortWeight(RiskLow) > riskSortWeight("unknown")) {
		t.Fatal("riskSortWeight ordering invalid")
	}
	if statusSortWeight(StatusPending) != 0 || statusSortWeight(StatusApproved) != 1 {
		t.Fatal("statusSortWeight invalid")
	}

	// ShortApprovalID & ParseCallbackToken edge cases
	if got := ShortApprovalID("abc-123"); got != "abc123" {
		t.Fatalf("ShortApprovalID(short) = %q, want abc123", got)
	}
	if _, _, ok := ParseCallbackToken("apv:ok:"); ok {
		t.Fatal("expected empty approve token to fail")
	}
	if _, _, ok := ParseCallbackToken("apv:no:"); ok {
		t.Fatal("expected empty reject token to fail")
	}
	if _, _, ok := ParseCallbackToken("other:123456"); ok {
		t.Fatal("expected unknown prefix token to fail")
	}

	// BuildAbstractCard error, defaultCardTitle for all kinds, empty publicBaseURL, decided card, formatFieldValue types.
	if _, err := BuildAbstractCard(ApprovalRequest{ID: "  "}, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty ID, got %v", err)
	}
	svc := NewService(nil, nil)
	for _, kind := range []string{KindToolL3, KindWorkflowGate, KindExtractImport, KindDevWorkPublish, KindGitWrite, "ext.custom.op"} {
		card, err := svc.BuildAbstractCard(ApprovalRequest{
			ID:             "11112222-3333-4444-5555-666677778888",
			Kind:           kind,
			Status:         StatusPending,
			SpaceSlug:      "ops-space",
			ContextSummary: json.RawMessage(`{invalid-json`),
		}, "")
		if err != nil {
			t.Fatalf("BuildAbstractCard(%s) error: %v", kind, err)
		}
		if card.Title != defaultCardTitle(kind) {
			t.Errorf("card title for %s = %q, want %q", kind, card.Title, defaultCardTitle(kind))
		}
		if card.FallbackURL != "/approvals/11112222-3333-4444-5555-666677778888" {
			t.Errorf("unexpected fallbackURL %q", card.FallbackURL)
		}
	}

	decidedAt := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	decidedCard, err := BuildAbstractCard(ApprovalRequest{
		ID:             "abcdef12-3456-7890-abcd-ef1234567890",
		Kind:           KindToolL3,
		Status:         StatusApproved,
		DecidedBy:      "admin-1",
		DecisionNote:   "approved after check",
		DecidedAt:      &decidedAt,
		ContextSummary: json.RawMessage(`{"title":"Deploy","count":42,"ok":true,"nested":{"a":1},"empty":null}`),
	}, "https://box.example.com/")
	if err != nil {
		t.Fatalf("BuildAbstractCard(decided) error: %v", err)
	}
	if len(decidedCard.Actions) != 0 {
		t.Fatalf("decided card must not emit interactive actions, got %d", len(decidedCard.Actions))
	}
	if len(decidedCard.Sections) != 2 || decidedCard.Sections[1].Fields["decided_by"] != "admin-1" {
		t.Fatalf("expected Outcome section with decided_by, got %+v", decidedCard.Sections)
	}
	if decidedCard.FallbackURL != "https://box.example.com/approvals/abcdef12-3456-7890-abcd-ef1234567890" {
		t.Fatalf("unexpected trimmed FallbackURL %q", decidedCard.FallbackURL)
	}

	// formatFieldValue additional Go scalar & unmarshalable types.
	if formatFieldValue(nil) != "" ||
		formatFieldValue(true) != "true" ||
		formatFieldValue(float64(3.5)) != "3.5" ||
		formatFieldValue(int(7)) != "7" ||
		formatFieldValue(int64(99)) != "99" ||
		formatFieldValue(map[string]int{"x": 1}) != `{"x":1}` ||
		formatFieldValue(make(chan int)) != "" {
		t.Fatal("formatFieldValue returned unexpected output")
	}
	if parseContextSummaryMap(nil) == nil || extractString(map[string]any{"a": 123, "b": "  "}, "a", "b") != "" {
		t.Fatal("parseContextSummaryMap / extractString edge case failed")
	}
}

func TestServicePG17_LifecycleTimelineFiltersAndImpact(t *testing.T) {
	fx := openIsolatedTestPG(t)
	ctx := context.Background()

	// Create a second space and second org in this isolated test to verify space-allowlist & cross-org checks.
	space2ID := uuid.NewString()
	space2Slug := "apv-cov-space2-" + space2ID[:8]
	otherOrgID := uuid.NewString()
	otherSpaceID := uuid.NewString()
	otherSpaceSlug := "apv-cov-other-" + otherSpaceID[:8]

	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, $3::uuid, 'team', $4, 'Cov Space 2', $5)
	`, space2ID, fx.orgID, fx.userID, space2Slug, "/tmp/fdbase-test/"+space2Slug); err != nil {
		t.Fatalf("insert space2: %v", err)
	}
	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO organizations (id, name, slug, mode, base_currency, default_locale, default_timezone)
		VALUES ($1::uuid, 'Other Cov Org', $2, 'enterprise', 'USD', 'en', 'UTC')
	`, otherOrgID, "other-cov-"+otherOrgID[:8]); err != nil {
		t.Fatalf("insert other org: %v", err)
	}
	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Other Org Space', $4)
	`, otherSpaceID, otherOrgID, otherSpaceSlug, "/tmp/fdbase-test/"+otherSpaceSlug); err != nil {
		t.Fatalf("insert other space: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = fx.pool.Exec(cleanCtx, `DELETE FROM approval_requests WHERE org_id = $1::uuid`, otherOrgID)
		_, _ = fx.pool.Exec(cleanCtx, `DELETE FROM audit_logs WHERE org_id = $1::uuid`, otherOrgID)
		_, _ = fx.pool.Exec(cleanCtx, `DELETE FROM spaces WHERE id IN ($1::uuid, $2::uuid)`, space2ID, otherSpaceID)
		_, _ = fx.pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, otherOrgID)
	})

	svc := NewService(fx.pool, nil)
	if svc.Pool() != fx.pool {
		t.Fatal("Service.Pool() did not return configured pool")
	}

	// Create validation errors.
	createErrCases := []CreateInput{
		{Kind: "INVALID KIND", SpaceID: fx.spaceID},
		{Kind: KindToolL3}, // missing space_id and space_slug
		{Kind: KindToolL3, OrgID: "not-a-uuid", SpaceID: fx.spaceID},
		{Kind: KindToolL3, SpaceID: "not-a-uuid"},
		{Kind: KindToolL3, SpaceID: uuid.NewString()},              // unknown space_id -> ErrNotFound
		{Kind: KindToolL3, OrgID: otherOrgID, SpaceID: fx.spaceID}, // cross-org mismatch
		{Kind: KindToolL3, OrgID: fx.orgID, SpaceSlug: "no-such-slug-xyz"},
		{Kind: KindToolL3, SpaceID: fx.spaceID, ConversationID: "bad-uuid"},
		{Kind: KindToolL3, SpaceID: fx.spaceID, RunID: "bad-uuid"},
		{Kind: KindToolL3, SpaceID: fx.spaceID, RequestedBy: "bad-uuid"},
		{Kind: KindToolL3, SpaceID: fx.spaceID, ContextSummary: json.RawMessage(`{bad`)},
		{Kind: KindToolL3, SpaceID: fx.spaceID, Payload: json.RawMessage(`{bad`)},
		{Kind: KindToolL3, SpaceID: fx.spaceID, IMMessageRef: json.RawMessage(`{bad`)},
	}
	for i, tc := range createErrCases {
		if _, err := svc.Create(ctx, tc); err == nil {
			t.Errorf("createErrCases[%d] unexpectedly succeeded", i)
		}
	}

	// Create by SpaceSlug without OrgID, with explicit ExpiresAt, ImpactMetrics, and IPAddr.
	expSoon := time.Now().UTC().Add(2 * time.Hour)
	reqLow, err := svc.Create(ctx, CreateInput{
		SpaceSlug:      fx.spaceSlug,
		Kind:           KindExtractImport,
		ContextSummary: json.RawMessage(`{"summary":"Low risk import summary"}`),
		RequestedBy:    fx.userID,
		ExpiresAt:      &expSoon,
		ImpactMetrics:  map[string]any{"documents_processed": 2},
		IPAddr:         "198.51.100.10:54321, 10.0.0.1",
	})
	if err != nil {
		t.Fatalf("Create reqLow: %v", err)
	}
	if !reqLow.IsExpiringSoon || reqLow.Title != "Low risk import summary" {
		t.Fatalf("expected IsExpiringSoon=true and summary fallback title, got %+v", reqLow)
	}

	// Create in space2 with high risk, and one in otherOrg for cross-org BatchDecide test.
	runID := uuid.NewString()
	reqHigh, err := svc.Create(ctx, CreateInput{
		OrgID:          fx.orgID,
		SpaceSlug:      space2Slug,
		RunID:          runID,
		Kind:           KindGitWrite,
		ContextSummary: json.RawMessage(`{"title":"Push production branch","risk_level":"critical"}`),
		TTL:            48 * time.Hour,
		IPAddr:         "2001:db8::1",
	})
	if err != nil {
		t.Fatalf("Create reqHigh: %v", err)
	}
	reqOtherOrg, err := svc.Create(ctx, CreateInput{
		OrgID:          otherOrgID,
		SpaceID:        otherSpaceID,
		Kind:           KindExtractImport,
		ContextSummary: json.RawMessage(`{"title":"Other org item"}`),
	})
	if err != nil {
		t.Fatalf("Create reqOtherOrg: %v", err)
	}

	// Create an already-expired request to test lazy expiration via Decide & Cancel, and a second one for ExpirePending.
	pastExp := time.Now().UTC().Add(-10 * time.Minute)
	reqLazyExpired, err := svc.Create(ctx, CreateInput{
		OrgID:          fx.orgID,
		SpaceID:        fx.spaceID,
		Kind:           KindToolL3,
		ContextSummary: json.RawMessage(`{"title":"Overdue item"}`),
		ExpiresAt:      &pastExp,
	})
	if err != nil {
		t.Fatalf("Create reqLazyExpired: %v", err)
	}
	if !reqLazyExpired.IsOverdue {
		t.Fatalf("expected reqLazyExpired.IsOverdue=true, got %+v", reqLazyExpired)
	}

	// CountPending: admin vs restricted non-admin vs empty spaces.
	adminCnt, err := svc.CountPending(ctx, fx.orgID, nil, true)
	if err != nil || adminCnt != 3 {
		t.Fatalf("CountPending(admin) = (%d, %v), want (3, nil)", adminCnt, err)
	}
	space2Cnt, err := svc.CountPending(ctx, fx.orgID, []string{space2ID}, false)
	if err != nil || space2Cnt != 1 {
		t.Fatalf("CountPending(space2) = (%d, %v), want (1, nil)", space2Cnt, err)
	}
	emptyCnt, err := svc.CountPending(ctx, fx.orgID, nil, false)
	if err != nil || emptyCnt != 0 {
		t.Fatalf("CountPending(empty spaces) = (%d, %v), want (0, nil)", emptyCnt, err)
	}

	// Lazy expire via Decide -> ErrExpired, then Decide again on already-expired -> ErrExpired.
	if _, err := svc.Decide(ctx, reqLazyExpired.ID, fx.userID, DecisionApproved, "too late"); !errors.Is(err, ErrExpired) {
		t.Fatalf("expected ErrExpired on overdue Decide, got %v", err)
	}
	if _, err := svc.Decide(ctx, reqLazyExpired.ID, fx.userID, DecisionApproved, "still expired"); !errors.Is(err, ErrExpired) {
		t.Fatalf("expected ErrExpired on already-expired Decide, got %v", err)
	}

	// Decide / Cancel / Get validation errors.
	if _, err := svc.Get(ctx, "not-a-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Get(bad uuid) = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.Get(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get(missing) = %v, want ErrNotFound", err)
	}
	if _, err := svc.Decide(ctx, "bad", fx.userID, DecisionApproved, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Decide(bad id) = %v", err)
	}
	if _, err := svc.Decide(ctx, reqLow.ID, fx.userID, "maybe", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Decide(bad decision) = %v", err)
	}
	if _, err := svc.Decide(ctx, reqLow.ID, "  ", DecisionApproved, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Decide(empty actor) = %v", err)
	}
	if _, err := svc.Decide(ctx, uuid.NewString(), "bot:feishu", DecisionRejected, "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Decide(missing) = %v, want ErrNotFound", err)
	}
	if _, err := svc.Cancel(ctx, "bad", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Cancel(bad id) = %v", err)
	}
	if _, err := svc.Cancel(ctx, uuid.NewString(), ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Cancel(missing) = %v, want ErrNotFound", err)
	}

	// BatchDecide validation & mixed outcomes (blank/dup IDs, missing ID, cross-org ID, high-risk blocked, low-risk approved, already-decided failure).
	if _, err := svc.BatchDecide(ctx, BatchDecideInput{OrgID: fx.orgID, IDs: []string{reqLow.ID}, Actor: fx.userID, Decision: "bogus"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("BatchDecide(bad decision) = %v", err)
	}
	if _, err := svc.BatchDecide(ctx, BatchDecideInput{OrgID: fx.orgID, IDs: nil, Actor: fx.userID, Decision: "approve"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("BatchDecide(empty IDs) = %v", err)
	}
	tooMany := make([]string, maxBatchDecideItems+1)
	for i := range tooMany {
		tooMany[i] = uuid.NewString()
	}
	if _, err := svc.BatchDecide(ctx, BatchDecideInput{OrgID: fx.orgID, IDs: tooMany, Actor: fx.userID, Decision: "reject"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("BatchDecide(>100 IDs) = %v", err)
	}
	if _, err := svc.BatchDecide(ctx, BatchDecideInput{OrgID: fx.orgID, IDs: []string{reqLow.ID}, Actor: " ", Decision: "approve"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("BatchDecide(empty actor) = %v", err)
	}

	batchRes, err := svc.BatchDecide(ctx, BatchDecideInput{
		OrgID:         fx.orgID,
		IDs:           []string{" ", reqLow.ID, reqLow.ID, uuid.NewString(), reqOtherOrg.ID, reqHigh.ID, reqLazyExpired.ID},
		Actor:         "im_bot:feishu",
		Decision:      "approve",
		Note:          "batch ok",
		AllowHighRisk: true, // must still block reqHigh!
	})
	if err != nil {
		t.Fatalf("BatchDecide mixed error: %v", err)
	}
	if batchRes.Succeeded != 1 || batchRes.Failed != 4 {
		t.Fatalf("BatchDecide mixed counts = (succeeded=%d, failed=%d), want (1, 4); results=%+v",
			batchRes.Succeeded, batchRes.Failed, batchRes.Results)
	}

	// Cancel with empty actor (defaults to "system") on reqHigh, then re-cancel -> ErrAlreadyDecided.
	cancelled, err := svc.Cancel(ctx, reqHigh.ID, "")
	if err != nil || cancelled.Status != StatusCancelled {
		t.Fatalf("Cancel reqHigh = (%+v, %v)", cancelled, err)
	}
	if _, err := svc.Cancel(ctx, reqHigh.ID, fx.userID); !errors.Is(err, ErrAlreadyDecided) {
		t.Fatalf("second Cancel = %v, want ErrAlreadyDecided", err)
	}

	// GetTimeline: invalid ID error + chronological audit trail for reqLow (created + decided).
	if _, err := svc.GetTimeline(ctx, fx.orgID, "not-a-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetTimeline(bad id) = %v, want ErrInvalidInput", err)
	}
	timeline, err := svc.GetTimeline(ctx, fx.orgID, reqLow.ID)
	if err != nil {
		t.Fatalf("GetTimeline(reqLow) error: %v", err)
	}
	if len(timeline) < 2 || timeline[0].Action != EventApprovalCreated || timeline[1].Action != EventApprovalDecided {
		t.Fatalf("unexpected timeline for reqLow: %+v", timeline)
	}

	// ListWithMeta: validation errors, fail-closed RestrictSpaceAccess, risk filter, risk_desc & sla_asc sorting, query/runID/spaceSlug filters, pagination.
	listErrFilters := []ListFilter{
		{OrgID: "bad"},
		{SpaceID: "bad"},
		{AllowedSpaceIDs: []string{"bad"}},
		{Kind: "INVALID"},
		{RunID: "bad"},
		{OrgID: fx.orgID, Status: "bogus"},
	}
	for i, f := range listErrFilters {
		if _, _, _, err := svc.ListWithMeta(ctx, f); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("listErrFilters[%d] = %v, want ErrInvalidInput", i, err)
		}
	}

	closedItems, closedTotal, _, err := svc.ListWithMeta(ctx, ListFilter{OrgID: fx.orgID, RestrictSpaceAccess: true})
	if err != nil || len(closedItems) != 0 || closedTotal != 0 {
		t.Fatalf("RestrictSpaceAccess empty expected fail-closed empty, got len=%d total=%d err=%v", len(closedItems), closedTotal, err)
	}

	riskItems, riskTotal, _, err := svc.ListWithMeta(ctx, ListFilter{
		OrgID:           fx.orgID,
		AllowedSpaceIDs: []string{" ", fx.spaceID, space2ID, space2ID},
		Sort:            "risk_desc",
		Risk:            "high_plus",
		Limit:           500,
		Offset:          -5,
	})
	if err != nil || riskTotal != 2 || len(riskItems) != 2 || riskItems[0].ID != reqHigh.ID || riskItems[1].ID != reqLazyExpired.ID {
		t.Fatalf("ListWithMeta(risk_desc + high_plus) = len=%d total=%d items=%+v err=%v", len(riskItems), riskTotal, riskItems, err)
	}

	// Offset beyond items in memory post-process path returns empty non-nil slice.
	overOffset, _, _, err := svc.ListWithMeta(ctx, ListFilter{
		OrgID:  fx.orgID,
		Sort:   "risk_desc",
		Offset: 99,
		Limit:  10,
	})
	if err != nil || overOffset == nil || len(overOffset) != 0 {
		t.Fatalf("ListWithMeta(offset>=len) = (%#v, %v)", overOffset, err)
	}

	// sla_asc + query + spaceSlug + runID + status filters.
	qItems, qTotal, _, err := svc.ListWithMeta(ctx, ListFilter{
		OrgID:     fx.orgID,
		SpaceSlug: space2Slug,
		RunID:     runID,
		Query:     "Push production",
		Status:    StatusCancelled,
		Sort:      "sla_asc",
	})
	if err != nil || qTotal != 1 || len(qItems) != 1 {
		t.Fatalf("ListWithMeta(sla_asc+query+runID+status) = len=%d total=%d err=%v", len(qItems), qTotal, err)
	}

	// RecordAudit validation & IP parsing branches.
	for i, bad := range []AuditEntry{
		{OrgID: "bad", ActorType: "system", ActorID: "s", Action: "a"},
		{OrgID: fx.orgID, SpaceID: "bad", ActorType: "system", ActorID: "s", Action: "a"},
		{OrgID: fx.orgID, ActorType: "", ActorID: "s", Action: "a"},
		{OrgID: fx.orgID, ActorType: "system", ActorID: "s", Action: "a", ImpactMetrics: map[string]any{"x": make(chan int)}},
		{OrgID: fx.orgID, ActorType: "system", ActorID: "s", Action: "a", Detail: map[string]any{"x": make(chan int)}},
	} {
		if err := svc.RecordAudit(ctx, bad); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("RecordAudit bad[%d] = %v, want ErrInvalidInput", i, err)
		}
	}
	if err := svc.RecordAudit(ctx, AuditEntry{
		OrgID:     fx.orgID,
		SpaceID:   fx.spaceID,
		ActorType: "system",
		ActorID:   "gateway",
		Action:    "gateway.blocked.pii",
		IPAddr:    "203.0.113.5",
	}); err != nil {
		t.Fatalf("RecordAudit blocked event: %v", err)
	}

	// ImpactSummary: validation, days clamping, module metric collectors (good + failing + unregister).
	if _, err := svc.ImpactSummary(ctx, "not-a-uuid", 7); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ImpactSummary(bad org) = %v, want ErrInvalidInput", err)
	}
	svc.SetExplicitCollectorsOnly(true)
	svc.RegisterMetricCollector(stubMetricCollector{name: "   "})() // blank name ignored
	unregGood := svc.RegisterMetricCollector(stubMetricCollector{
		name: "docs-and-workflows",
		snap: contracts.ModuleMetricSnapshot{
			DocumentsProcessed: 10,
			WorkflowsSucceeded: 4,
			ExtraHoursSaved:    1.25,
		},
	})
	unregErr := svc.RegisterMetricCollector(stubMetricCollector{
		name: "flaky-module",
		err:  fmt.Errorf("transient collector failure"),
	})
	defer unregErr()

	impact, err := svc.ImpactSummary(ctx, fx.orgID, 999) // clamped to 365
	if err != nil {
		t.Fatalf("ImpactSummary error: %v", err)
	}
	if impact.Days != maxImpactDays {
		t.Fatalf("ImpactSummary days = %d, want %d", impact.Days, maxImpactDays)
	}
	if impact.DocumentsProcessed != 10 {
		t.Fatalf("ImpactSummary DocumentsProcessed = %d, want 10 (from collector)", impact.DocumentsProcessed)
	}
	if impact.RisksBlocked < 1 {
		t.Fatalf("expected gateway.blocked.pii to reconcile RisksBlocked >= 1, got %d", impact.RisksBlocked)
	}
	if impact.EstimatedHoursSaved <= 0 {
		t.Fatalf("expected positive EstimatedHoursSaved, got %f", impact.EstimatedHoursSaved)
	}

	// Unregistering collector removes its contribution cleanly.
	unregGood()
	impactAfterUnreg, err := svc.ImpactSummary(ctx, fx.orgID, 0) // defaults to 7
	if err != nil {
		t.Fatalf("ImpactSummary after unreg error: %v", err)
	}
	if impactAfterUnreg.Days != defaultImpactDays {
		t.Fatalf("ImpactSummary default days = %d, want %d", impactAfterUnreg.Days, defaultImpactDays)
	}
	if impactAfterUnreg.DocumentsProcessed >= 10 {
		t.Fatalf("expected DocumentsProcessed < 10 after collector unregister, got %d", impactAfterUnreg.DocumentsProcessed)
	}

	// Also verify default status pagination branches (approved, rejected, expired).
	for _, st := range []string{StatusPending, StatusApproved, StatusRejected, StatusExpired} {
		if _, _, _, err := svc.ListWithMeta(ctx, ListFilter{OrgID: fx.orgID, Status: st}); err != nil {
			t.Errorf("ListWithMeta(status=%s) error: %v", st, err)
		}
	}

	// Verify lookupSpaceSlug with empty/nonexistent ID returns "".
	if got := lookupSpaceSlug(ctx, fx.pool, ""); got != "" {
		t.Fatalf("lookupSpaceSlug('') = %q, want empty", got)
	}
	if got := lookupSpaceSlug(ctx, fx.pool, uuid.NewString()); got != "" {
		t.Fatalf("lookupSpaceSlug(missing) = %q, want empty", got)
	}
	_ = strings.TrimSpace("")
}
