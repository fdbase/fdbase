package meetings

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/meetingswire"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type apiStubActionBridge struct{}

func (apiStubActionBridge) CreateApproval(_ context.Context, _ contracts.MeetingActionApprovalRequest) (*contracts.MeetingActionApprovalReceipt, error) {
	return &contracts.MeetingActionApprovalReceipt{ApprovalID: uuid.NewString(), Status: "pending"}, nil
}

func (apiStubActionBridge) ExecuteOntologyAction(_ context.Context, req contracts.MeetingActionExecuteRequest) (*contracts.MeetingActionExecuteResult, error) {
	return &contracts.MeetingActionExecuteResult{ExecutionID: uuid.NewString(), ActionURI: req.ActionURI, Status: "executed"}, nil
}

func TestStep3_HonestSearchActionProposalsAndEvolveDiffHTTP_E2E(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := modmeetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}

	teamSpace := k.CreateSpace(t, "step3-http-team", "Step3 HTTP Team")
	persSpace := k.CreateSpace(t, "personal-owner", "Personal Owner")
	outsider := k.CreateUser(t, "outsider_step3", "outsider3@test.local", "Password123!", "member")

	svc := modmeetings.NewService(
		k.Pool,
		k.EventBus,
		modmeetings.WithAuditRecorder(meetingswire.BuildAuditRecorder(k.Audit)),
		modmeetings.WithActionApprovalBridge(apiStubActionBridge{}),
		modmeetings.WithPIIRedactor(meetingswire.BuildPIIRedactor()),
	)
	h := &Handler{Auth: k.Auth, Store: k.Store, Meetings: svc}
	disabledHandler := &Handler{Auth: k.Auth, Store: k.Store, Meetings: nil}

	ownerP := auth.Principal{User: k.Owner.User, Org: k.Org}
	outsiderP := auth.Principal{User: outsider.User, Org: k.Org}

	ownerRouter := mountStandaloneMeetingsRouter(h, &ownerP)
	outsiderRouter := mountStandaloneMeetingsRouter(h, &outsiderP)
	disabledRouter := mountStandaloneMeetingsRouter(disabledHandler, &ownerP)

	// 1. Disabled meetings module returns deterministic 7-state status="disabled".
	rrDis := doJSONReq(t, disabledRouter, http.MethodPost, "/api/v1/meetings/search/honest", map[string]any{
		"space_slug": teamSpace.Slug,
		"query":      "架构",
	})
	if rrDis.Code != http.StatusOK {
		t.Fatalf("expected 200 disabled honest response, got %d body=%s", rrDis.Code, rrDis.Body.String())
	}
	var disOut modmeetings.HonestSearchResult
	_ = json.Unmarshal(rrDis.Body.Bytes(), &disOut)
	if disOut.Status != modmeetings.HonestStatusDisabled {
		t.Fatalf("expected status=disabled, got %+v", disOut)
	}

	// 2. Outsider without read permission on teamSpace gets deterministic status="no_permission".
	rrNP := doJSONReq(t, outsiderRouter, http.MethodPost, "/api/v1/meetings/search/honest", map[string]any{
		"space_slug": teamSpace.Slug,
		"query":      "合同",
	})
	if rrNP.Code != http.StatusOK {
		t.Fatalf("expected 200 no_permission honest response, got %d body=%s", rrNP.Code, rrNP.Body.String())
	}
	var npOut modmeetings.HonestSearchResult
	_ = json.Unmarshal(rrNP.Body.Bytes(), &npOut)
	if npOut.Status != modmeetings.HonestStatusNoPermission {
		t.Fatalf("expected status=no_permission, got %+v", npOut)
	}

	// 3. Seed capture session with coverage_gaps + meeting in teamSpace.
	t0 := time.Date(2026, 12, 25, 14, 0, 0, 0, time.UTC)
	t1 := t0.Add(20 * time.Minute)
	gapStart := t0.Add(5 * time.Minute).UnixMilli()
	gapEnd := t0.Add(8 * time.Minute).UnixMilli()

	rrCS := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/capture-sessions", map[string]any{
		"space_slug":  teamSpace.Slug,
		"source_type": "desktop_dual_track",
		"started_at":  t0.Format(time.RFC3339),
		"title":       "产品交付评审",
		"coverage_gaps": []map[string]any{
			{"start_utc_ms": gapStart, "end_utc_ms": gapEnd, "reason": "device_disconnected"},
		},
	})
	if rrCS.Code != http.StatusCreated {
		t.Fatalf("create capture session failed: %d %s", rrCS.Code, rrCS.Body.String())
	}
	var cs modmeetings.CaptureSession
	_ = json.Unmarshal(rrCS.Body.Bytes(), &cs)

	rrFin := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/capture-sessions/"+cs.ID+"/finalize", map[string]any{
		"ended_at":        t1.Format(time.RFC3339),
		"title":           "产品交付评审",
		"transcript_raw":  "[00:00:10] 林晨: 我们决定推进苍空举证系统上线。\n[00:01:00] 陈明: 同意推进苍空举证上线。",
		"auto_transcribe": false,
	})
	if rrFin.Code != http.StatusOK {
		t.Fatalf("finalize capture session failed: %d %s", rrFin.Code, rrFin.Body.String())
	}
	var fin modmeetings.FinalizeCaptureSessionResult
	_ = json.Unmarshal(rrFin.Body.Bytes(), &fin)

	// 3a. Query hitting gap -> status="no_coverage" + missing_intervals.
	rrGap := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/search/honest", map[string]any{
		"space_slug":  teamSpace.Slug,
		"query":       "缺口时段",
		"from_utc_ms": t0.Add(6 * time.Minute).UnixMilli(),
		"to_utc_ms":   t0.Add(7 * time.Minute).UnixMilli(),
	})
	var gapOut modmeetings.HonestSearchResult
	_ = json.Unmarshal(rrGap.Body.Bytes(), &gapOut)
	if gapOut.Status != modmeetings.HonestStatusNoCoverage || len(gapOut.MissingIntervals) != 1 {
		t.Fatalf("expected no_coverage with 1 missing interval, got %+v", gapOut)
	}

	// 3b. Query hitting matches with limit=1 -> status="truncated".
	rrTrunc := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/search/honest", map[string]any{
		"space_slug": teamSpace.Slug,
		"query":      "苍空举证",
		"limit":      1,
	})
	var truncOut modmeetings.HonestSearchResult
	_ = json.Unmarshal(rrTrunc.Body.Bytes(), &truncOut)
	if truncOut.Status != modmeetings.HonestStatusTruncated || !truncOut.Truncated || truncOut.TotalHits != 2 {
		t.Fatalf("expected truncated(total=2), got %+v", truncOut)
	}

	// 3c. Unpromoted personal meeting -> status="privacy_off".
	if _, err := svc.IngestTranscript(ctx, modmeetings.IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       persSpace.ID,
		SpaceSlug:     persSpace.Slug,
		Title:         "个人备忘",
		TranscriptRaw: "[00:00:05] 本人: 这是仅限私域的年度晋升自评。",
		Format:        modmeetings.FormatPlain,
		ConsentAck:    true,
		CreatedBy:     k.Owner.User.ID,
	}); err != nil {
		t.Fatalf("IngestTranscript personal: %v", err)
	}
	rrPriv := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/search/honest", map[string]any{
		"space_slug": teamSpace.Slug,
		"query":      "年度晋升自评",
	})
	var privOut modmeetings.HonestSearchResult
	_ = json.Unmarshal(rrPriv.Body.Bytes(), &privOut)
	if privOut.Status != modmeetings.HonestStatusPrivacyOff || len(privOut.Matches) != 0 {
		t.Fatalf("expected privacy_off, got %+v", privOut)
	}

	// 3d. Explicit personal-* space_slug / space_ids without include_private_personal=true MUST return privacy_off (zero leak).
	rrDirectPers := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/search/honest", map[string]any{
		"space_slug": persSpace.Slug,
		"query":      "年度晋升自评",
	})
	var directPersOut modmeetings.HonestSearchResult
	_ = json.Unmarshal(rrDirectPers.Body.Bytes(), &directPersOut)
	if directPersOut.Status != modmeetings.HonestStatusPrivacyOff || len(directPersOut.Matches) != 0 {
		t.Fatalf("expected explicit personal-* query without include_private_personal to return privacy_off, got %+v", directPersOut)
	}
	rrDirectPersIDs := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/search/honest", map[string]any{
		"space_ids": []string{persSpace.ID},
		"query":     "年度晋升自评",
	})
	var directPersIDsOut modmeetings.HonestSearchResult
	_ = json.Unmarshal(rrDirectPersIDs.Body.Bytes(), &directPersIDsOut)
	if directPersIDsOut.Status != modmeetings.HonestStatusPrivacyOff || len(directPersIDsOut.Matches) != 0 {
		t.Fatalf("expected space_ids=[personal-*] without include_private_personal to return privacy_off, got %+v", directPersIDsOut)
	}
	rrDirectPersOptIn := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/search/honest", map[string]any{
		"space_slug":               persSpace.Slug,
		"query":                    "年度晋升自评",
		"include_private_personal": true,
	})
	var directPersOptInOut modmeetings.HonestSearchResult
	_ = json.Unmarshal(rrDirectPersOptIn.Body.Bytes(), &directPersOptInOut)
	if directPersOptInOut.Status != modmeetings.HonestStatusFound || len(directPersOptInOut.Matches) != 1 {
		t.Fatalf("expected explicit personal-* with include_private_personal=true to return found, got %+v", directPersOptInOut)
	}

	// 4. Action Proposals HTTP routes: invalid evidence_uri -> 400; valid -> 201 + GET list.
	rrBadProp := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/"+fin.MeetingID+"/action-proposals", map[string]any{
		"evidence_uri": "fdb://step3-http-team/ext:meetings/meeting/" + fin.MeetingID,
		"action_uri":   "action://crm/update_deal_stage",
	})
	if rrBadProp.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for evidence_uri missing #t=start-end, got %d body=%s", rrBadProp.Code, rrBadProp.Body.String())
	}

	evURI := modmeetings.BuildCanonicalEvidenceURI(teamSpace.Slug, fin.MeetingID, 10000, 15000)
	rrProp := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/"+fin.MeetingID+"/action-proposals", map[string]any{
		"title":        "推进商机阶段",
		"evidence_uri": evURI,
		"action_uri":   "action://crm/update_deal_stage",
		"payload":      map[string]any{"stage": "approved"},
	})
	if rrProp.Code != http.StatusCreated {
		t.Fatalf("expected 201 creating action proposal, got %d body=%s", rrProp.Code, rrProp.Body.String())
	}
	var prop modmeetings.MeetingActionProposal
	_ = json.Unmarshal(rrProp.Body.Bytes(), &prop)
	if prop.Status != modmeetings.ProposalStatusPendingApproval || prop.ApprovalID == "" || !strings.Contains(prop.AudioRangeURL, "/audio?start_ms=") {
		t.Fatalf("unexpected created proposal: %+v", prop)
	}

	rrListProp := doJSONReq(t, ownerRouter, http.MethodGet, "/api/v1/meetings/"+fin.MeetingID+"/action-proposals", nil)
	if rrListProp.Code != http.StatusOK {
		t.Fatalf("list action proposals failed: %d %s", rrListProp.Code, rrListProp.Body.String())
	}
	var listOut struct {
		Items []modmeetings.MeetingActionProposal `json:"items"`
	}
	_ = json.Unmarshal(rrListProp.Body.Bytes(), &listOut)
	if len(listOut.Items) != 1 || listOut.Items[0].ID != prop.ID {
		t.Fatalf("expected 1 listed action proposal, got %+v", listOut.Items)
	}

	// 5. Evolve-diff HTTP route -> queues candidate -> apply approves into glossary!
	rrDiff := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/"+fin.MeetingID+"/evolve-diff", map[string]any{
		"raw_text":    "我们决定推进苍空举证系统上线。",
		"edited_text": "我们决定推进苍穹矩阵系统上线。",
	})
	if rrDiff.Code != http.StatusOK {
		t.Fatalf("evolve-diff failed: %d %s", rrDiff.Code, rrDiff.Body.String())
	}
	var diffOut modmeetings.EvolveDiffResult
	_ = json.Unmarshal(rrDiff.Body.Bytes(), &diffOut)
	if diffOut.QueuedCount != 1 || diffOut.Candidates[0].WrongText != "空举证" || diffOut.Candidates[0].RightText != "穹矩阵" {
		t.Fatalf("unexpected evolve-diff output: %+v", diffOut)
	}

	rrApply := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/glossary/evolve/apply", map[string]any{
		"space_slug":    teamSpace.Slug,
		"candidate_ids": []string{diffOut.Candidates[0].ID},
	})
	if rrApply.Code != http.StatusOK {
		t.Fatalf("glossary apply failed: %d %s", rrApply.Code, rrApply.Body.String())
	}
	var applyOut modmeetings.ApplyEvolutionResult
	_ = json.Unmarshal(rrApply.Body.Bytes(), &applyOut)
	if applyOut.AppliedCount != 1 {
		t.Fatalf("expected AppliedCount=1, got %+v", applyOut)
	}
}
