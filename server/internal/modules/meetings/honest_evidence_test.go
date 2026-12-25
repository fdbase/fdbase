package meetings_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type fakeHITLApprovalBridge struct {
	calls  []contracts.MeetingHITLApprovalRequest
	nextID string
}

func (f *fakeHITLApprovalBridge) CreateMeetingHITLApproval(_ context.Context, req contracts.MeetingHITLApprovalRequest) (*contracts.MeetingHITLApprovalResult, error) {
	f.calls = append(f.calls, req)
	id := f.nextID
	if id == "" {
		id = "appr-hitl-001"
	}
	return &contracts.MeetingHITLApprovalResult{
		ApprovalID: id,
		Status:     "pending",
	}, nil
}

type fakeOntologyActionBridge struct {
	calls    []contracts.MeetingOntologyActionRequest
	targetID string
}

func (f *fakeOntologyActionBridge) ExecuteMeetingOntologyAction(_ context.Context, req contracts.MeetingOntologyActionRequest) (*contracts.MeetingOntologyActionResult, error) {
	f.calls = append(f.calls, req)
	tid := f.targetID
	if tid == "" {
		tid = "obj-decision-001"
	}
	return &contracts.MeetingOntologyActionResult{
		ExecutionID: "exec-001",
		Status:      "committed",
		TargetID:    tid,
	}, nil
}

type fakeAuditRecorder struct {
	entries []contracts.AuditRecordInput
}

func (f *fakeAuditRecorder) RecordAudit(_ context.Context, in contracts.AuditRecordInput) error {
	f.entries = append(f.entries, in)
	return nil
}

func TestHonestSearch_AllSevenStatesPG17(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := meetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}
	svc := meetings.NewService(k.Pool, k.EventBus)

	spMain := k.CreateSpace(t, "honest-main", "Honest Main")
	spBurn := k.CreateSpace(t, "honest-burn", "Honest Burn")
	spPend := k.CreateSpace(t, "honest-pend", "Honest Pending")
	spConf := k.CreateSpace(t, "honest-conf", "Honest Conflict")
	spEmpty := k.CreateSpace(t, "honest-empty", "Honest Empty")

	// 1. answered_exact
	mExact, err := svc.IngestTranscript(ctx, meetings.IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       spMain.ID,
		SpaceSlug:     spMain.Slug,
		Title:         "Q3 Release Gate",
		TranscriptRaw: "[00:00:10] Alice: We confirm the rollout target for gateway v2 is Friday.\n[00:00:25] Bob: Telemetry checks passed.",
		Format:        meetings.FormatPlain,
		ConsentAck:    true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript exact: %v", err)
	}

	resExact, err := svc.HonestSearch(ctx, meetings.HonestSearchInput{
		OrgID:    k.Org.ID,
		AllowedSpaceIDs: []string{spMain.ID},
		Query:    "gateway v2",
	})
	if err != nil {
		t.Fatalf("HonestSearch exact: %v", err)
	}
	if resExact.RetrievalState != meetings.RetrievalStateAnsweredExact {
		t.Fatalf("expected answered_exact, got %q (reason=%s)", resExact.RetrievalState, resExact.HonestReason)
	}
	if len(resExact.Anchors) != 1 {
		t.Fatalf("expected 1 anchor, got %d", len(resExact.Anchors))
	}
	wantPrefix := "fdbase://meetings/" + mExact.ID + "#t=10000-"
	if !strings.HasPrefix(resExact.Anchors[0].DeepLink, wantPrefix) {
		t.Fatalf("unexpected deep_link %q, want prefix %q", resExact.Anchors[0].DeepLink, wantPrefix)
	}

	// 2. answered_partial (only one of two query terms matches)
	resPartial, err := svc.HonestSearch(ctx, meetings.HonestSearchInput{
		OrgID:    k.Org.ID,
		AllowedSpaceIDs: []string{spMain.ID},
		Query:    "gateway nonexistentkeyword",
	})
	if err != nil {
		t.Fatalf("HonestSearch partial: %v", err)
	}
	if resPartial.RetrievalState != meetings.RetrievalStateAnsweredPartial {
		t.Fatalf("expected answered_partial, got %q", resPartial.RetrievalState)
	}

	// 3. ambiguous_conflict (two speakers make opposing statements on the same topic)
	_, err = svc.IngestTranscript(ctx, meetings.IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       spConf.ID,
		SpaceSlug:     spConf.Slug,
		Title:         "Pricing Review",
		TranscriptRaw: "[00:00:12] Alice: We approve the tier-2 budget at 5000.\n[00:00:40] Bob: We reject the tier-2 budget and prefer 8000.",
		Format:        meetings.FormatPlain,
		ConsentAck:    true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript conflict: %v", err)
	}
	resConflict, err := svc.HonestSearch(ctx, meetings.HonestSearchInput{
		OrgID:    k.Org.ID,
		AllowedSpaceIDs: []string{spConf.ID},
		Query:    "tier-2 budget",
	})
	if err != nil {
		t.Fatalf("HonestSearch conflict: %v", err)
	}
	if resConflict.RetrievalState != meetings.RetrievalStateAmbiguousConflict {
		t.Fatalf("expected ambiguous_conflict, got %q (reason=%s)", resConflict.RetrievalState, resConflict.HonestReason)
	}
	if len(resConflict.Anchors) < 2 || len(resConflict.ConflictPairs) == 0 {
		t.Fatalf("expected >=2 anchors and >=1 conflict_pair, got anchors=%d pairs=%d", len(resConflict.Anchors), len(resConflict.ConflictPairs))
	}

	// 4. processing_pending
	mPend, err := svc.IngestTranscript(ctx, meetings.IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       spPend.ID,
		SpaceSlug:     spPend.Slug,
		Title:         "Live Capture Sync",
		TranscriptRaw: "[00:00:01] Alice: Audio capture started.",
		Format:        meetings.FormatPlain,
		ConsentAck:    true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript pending: %v", err)
	}
	if _, err := k.Pool.Exec(ctx, `UPDATE meetings SET status = $2 WHERE id = $1::uuid`, mPend.ID, meetings.StatusTranscribing); err != nil {
		t.Fatalf("set transcribing status: %v", err)
	}
	resPending, err := svc.HonestSearch(ctx, meetings.HonestSearchInput{
		OrgID:    k.Org.ID,
		AllowedSpaceIDs: []string{spPend.ID},
		Query:    "anything",
	})
	if err != nil {
		t.Fatalf("HonestSearch pending: %v", err)
	}
	if resPending.RetrievalState != meetings.RetrievalStateProcessingPending {
		t.Fatalf("expected processing_pending, got %q", resPending.RetrievalState)
	}

	// 5. raw_burned (retention burn_24h purged, summary/title still matches, zero raw quotes leaked)
	mBurn, err := svc.IngestTranscript(ctx, meetings.IngestInput{
		OrgID:           k.Org.ID,
		SpaceID:         spBurn.ID,
		SpaceSlug:       spBurn.Slug,
		Title:           "Confidential Merger Brief",
		TranscriptRaw:   "[00:00:05] Alex: Secret valuation number is confidential.",
		Format:          meetings.FormatPlain,
		RetentionPolicy: meetings.RetentionBurn24h,
		ConsentAck:      true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript burn: %v", err)
	}
	if _, err := svc.PurgeExpiredRaw(ctx, time.Now().UTC().Add(48*time.Hour)); err != nil {
		t.Fatalf("PurgeExpiredRaw: %v", err)
	}
	resBurned, err := svc.HonestSearch(ctx, meetings.HonestSearchInput{
		OrgID:    k.Org.ID,
		AllowedSpaceIDs: []string{spBurn.ID},
		Query:    "Merger Brief",
	})
	if err != nil {
		t.Fatalf("HonestSearch burned: %v", err)
	}
	if resBurned.RetrievalState != meetings.RetrievalStateRawBurned {
		t.Fatalf("expected raw_burned, got %q (reason=%s)", resBurned.RetrievalState, resBurned.HonestReason)
	}
	if len(resBurned.Anchors) != 0 {
		t.Fatalf("raw_burned must never leak anchors, got %d", len(resBurned.Anchors))
	}
	if mBurn.ID == "" {
		t.Fatal("expected valid burned meeting id")
	}

	// 6. permission_restricted (unauthorized space requested)
	resRestricted, err := svc.HonestSearch(ctx, meetings.HonestSearchInput{
		OrgID:              k.Org.ID,
		AllowedSpaceIDs:    []string{spMain.ID},
		RestrictedSpaceIDs: []string{"00000000-0000-0000-0000-000000000099"},
		Query:              "gateway v2",
	})
	if err != nil {
		t.Fatalf("HonestSearch restricted: %v", err)
	}
	if resRestricted.RetrievalState != meetings.RetrievalStatePermissionRestricted {
		t.Fatalf("expected permission_restricted, got %q", resRestricted.RetrievalState)
	}

	// 7. no_coverage (zero hits, explicit reason & searched_meetings_count)
	now := time.Now().UTC()
	from := now.Add(-24 * time.Hour)
	resNoCov, err := svc.HonestSearch(ctx, meetings.HonestSearchInput{
		OrgID:    k.Org.ID,
		AllowedSpaceIDs: []string{spEmpty.ID, spMain.ID},
		Query:    "quantum_teleportation_xyz",
		From:     &from,
		To:       &now,
	})
	if err != nil {
		t.Fatalf("HonestSearch no_coverage: %v", err)
	}
	if resNoCov.RetrievalState != meetings.RetrievalStateNoCoverage {
		t.Fatalf("expected no_coverage, got %q", resNoCov.RetrievalState)
	}
	if len(resNoCov.Anchors) != 0 || resNoCov.SearchedMeetingsCount < 1 || strings.TrimSpace(resNoCov.HonestReason) == "" {
		t.Fatalf("unexpected no_coverage payload: %+v", resNoCov)
	}
}

func TestEvidenceLinks_AntiHallucinationAndHITLLifecyclePG17(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := meetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}

	hitlBridge := &fakeHITLApprovalBridge{nextID: "appr-step3-100"}
	ontBridge := &fakeOntologyActionBridge{targetID: "dec-step3-999"}
	auditRec := &fakeAuditRecorder{}

	svc := meetings.NewService(
		k.Pool,
		k.EventBus,
		meetings.WithHITLApprovalBridge(hitlBridge),
		meetings.WithOntologyActionBridge(ontBridge),
		meetings.WithAuditRecorder(auditRec),
	)
	sp := k.CreateSpace(t, "evidence-hitl", "Evidence HITL")

	m, err := svc.IngestTranscript(ctx, meetings.IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		Title:         "Architecture Alignment",
		TranscriptRaw: "[00:00:10] Alice: We agree to ship the pure software voice plugin in Q3.\n[00:00:35] Bob: Confirmed, I will own the conformance suite.",
		Format:        meetings.FormatPlain,
		ConsentAck:    true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript: %v", err)
	}

	// 1. Anti-hallucination: fabricated quote MUST fail with ErrEvidenceQuoteMismatch.
	_, err = svc.ProposeEvidenceAction(ctx, meetings.ProposeEvidenceActionInput{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		MeetingID:   m.ID,
		StartMS:     10000,
		EndMS:       20000,
		Speaker:     "Alice",
		Quote:       "We decided to build proprietary hardware firmware.",
		TargetKind:  meetings.TargetKindOntologyAction,
		TargetType:  "ProposeDecisionFromTranscript",
		ActorUserID: k.Owner.User.ID,
	})
	if !errors.Is(err, meetings.ErrEvidenceQuoteMismatch) {
		t.Fatalf("expected ErrEvidenceQuoteMismatch for fabricated quote, got %v", err)
	}

	// 2. Anti-hallucination: valid quote with wrong timestamp window MUST fail.
	_, err = svc.ProposeEvidenceAction(ctx, meetings.ProposeEvidenceActionInput{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		MeetingID:   m.ID,
		StartMS:     300000,
		EndMS:       310000,
		Speaker:     "Alice",
		Quote:       "ship the pure software voice plugin",
		TargetKind:  meetings.TargetKindOntologyAction,
		TargetType:  "ProposeDecisionFromTranscript",
		ActorUserID: k.Owner.User.ID,
	})
	if !errors.Is(err, meetings.ErrEvidenceQuoteMismatch) {
		t.Fatalf("expected ErrEvidenceQuoteMismatch for mismatched timestamps, got %v", err)
	}

	// 3. Valid quote (with whitespace difference) + AI agent trying require_hitl=false MUST still force HITL.
	noHITL := false
	proposed, err := svc.ProposeEvidenceAction(ctx, meetings.ProposeEvidenceActionInput{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		MeetingID:   m.ID,
		SegmentIdx:  0,
		StartMS:     10000,
		EndMS:       25000,
		Speaker:     "Alice",
		Quote:       "ship   the pure software\nvoice plugin",
		Namespace:   "meetings",
		TargetKind:  meetings.TargetKindOntologyAction,
		TargetType:  "ProposeDecisionFromTranscript",
		Parameters:  map[string]any{"title": "Ship pure software voice plugin"},
		RequireHITL: &noHITL,
		ActorType:   "agent",
		ActorUserID: k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("ProposeEvidenceAction valid: %v", err)
	}
	if proposed.Status != meetings.EvidenceLinkStatusPendingApproval {
		t.Fatalf("agent proposal must stay pending_approval, got %q", proposed.Status)
	}
	if proposed.ApprovalID != "appr-step3-100" || len(hitlBridge.calls) != 1 {
		t.Fatalf("expected L1 HITL approval card creation, got approval_id=%q calls=%d", proposed.ApprovalID, len(hitlBridge.calls))
	}
	if len(ontBridge.calls) != 0 {
		t.Fatalf("ontology bridge must NOT be called before approval, got %d calls", len(ontBridge.calls))
	}
	if len(auditRec.entries) == 0 || auditRec.entries[len(auditRec.entries)-1].Action != "meetings.evidence_action.proposed" {
		t.Fatalf("expected audit action meetings.evidence_action.proposed, got %+v", auditRec.entries)
	}

	// 4. Approve via OnEvidenceApprovalDecided -> commits through Ontology bridge & updates DB row.
	committed, err := svc.OnEvidenceApprovalDecided(ctx, "appr-step3-100", "approved", k.Owner.User.ID)
	if err != nil {
		t.Fatalf("OnEvidenceApprovalDecided approved: %v", err)
	}
	if committed == nil || committed.Status != meetings.EvidenceLinkStatusCommitted || committed.TargetID != "dec-step3-999" {
		t.Fatalf("expected committed link with target_id=dec-step3-999, got %+v", committed)
	}
	if len(ontBridge.calls) != 1 || ontBridge.calls[0].TargetType != "ProposeDecisionFromTranscript" {
		t.Fatalf("expected 1 ontology bridge call, got %+v", ontBridge.calls)
	}

	// 5. Reject path does NOT call Ontology bridge.
	hitlBridge.nextID = "appr-step3-200"
	proposed2, err := svc.ProposeEvidenceAction(ctx, meetings.ProposeEvidenceActionInput{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		MeetingID:   m.ID,
		SegmentIdx:  1,
		StartMS:     35000,
		EndMS:       45000,
		Quote:       "own the conformance suite",
		TargetKind:  meetings.TargetKindOntologyAction,
		TargetType:  "CreateCommitmentWithHITL",
		ActorUserID: k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("ProposeEvidenceAction second: %v", err)
	}
	rejected, err := svc.OnEvidenceApprovalDecided(ctx, proposed2.ApprovalID, "rejected", k.Owner.User.ID)
	if err != nil {
		t.Fatalf("OnEvidenceApprovalDecided rejected: %v", err)
	}
	if rejected.Status != meetings.EvidenceLinkStatusRejected || len(ontBridge.calls) != 1 {
		t.Fatalf("expected rejected link and no additional ontology call, got %+v calls=%d", rejected, len(ontBridge.calls))
	}

	// 6. ListEvidenceLinks returns both links.
	links, err := svc.ListEvidenceLinks(ctx, m.ID)
	if err != nil {
		t.Fatalf("ListEvidenceLinks: %v", err)
	}
	if len(links) != 2 {
		t.Fatalf("expected 2 evidence links, got %d", len(links))
	}

	// 7. Anti-hallucination: raw_burned meeting MUST return ErrEvidenceRawBurned.
	mBurn, err := svc.IngestTranscript(ctx, meetings.IngestInput{
		OrgID:           k.Org.ID,
		SpaceID:         sp.ID,
		SpaceSlug:       sp.Slug,
		Title:           "Ephemeral Call",
		TranscriptRaw:   "[00:00:05] Alice: Ephemeral statement.",
		Format:          meetings.FormatPlain,
		RetentionPolicy: meetings.RetentionBurn24h,
		ConsentAck:      true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript burned: %v", err)
	}
	if _, err := svc.PurgeExpiredRaw(ctx, time.Now().UTC().Add(48*time.Hour)); err != nil {
		t.Fatalf("PurgeExpiredRaw: %v", err)
	}
	_, err = svc.ProposeEvidenceAction(ctx, meetings.ProposeEvidenceActionInput{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		MeetingID:   mBurn.ID,
		StartMS:     5000,
		EndMS:       10000,
		Quote:       "Ephemeral statement.",
		TargetKind:  meetings.TargetKindOntologyAction,
		TargetType:  "ProposeDecisionFromTranscript",
		ActorUserID: k.Owner.User.ID,
	})
	if !errors.Is(err, meetings.ErrEvidenceRawBurned) {
		t.Fatalf("expected ErrEvidenceRawBurned on purged meeting, got %v", err)
	}
}
