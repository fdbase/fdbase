package meetings_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	apimeetings "github.com/fdbase/fdbase/server/internal/api/meetings"
	"github.com/fdbase/fdbase/server/internal/compose/meetingswire"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestHonestSearchAndEvidenceActionsHTTP_PG17(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := modmeetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}

	svc := modmeetings.NewService(
		k.Pool,
		k.EventBus,
		modmeetings.WithHITLApprovalBridge(meetingswire.BuildMeetingHITLApprovalBridge(k.Approvals)),
		modmeetings.WithAuditRecorder(meetingswire.BuildAuditRecorder(k.Audit)),
	)
	sp := k.CreateSpace(t, "http-honest", "HTTP Honest")

	mtg, err := svc.IngestTranscript(ctx, modmeetings.IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		Title:         "Launch Readiness",
		TranscriptRaw: "[00:00:15] Alice: We confirm the rollout checklist is complete.",
		Format:        modmeetings.FormatPlain,
		ConsentAck:    true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript: %v", err)
	}

	r := chi.NewRouter()
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			p := auth.Principal{User: k.Owner.User, Org: k.Org}
			next.ServeHTTP(w, req.WithContext(auth.WithPrincipal(req.Context(), p)))
		})
	})
	api := humachi.New(r, huma.DefaultConfig("Test", "1.0.0"))
	h := &apimeetings.Handler{
		Auth:     k.Auth,
		Store:    k.Store,
		Meetings: svc,
	}
	h.RegisterHuma(api)

	// 1. POST /api/v1/meetings/search/honest -> answered_exact
	searchBody, _ := json.Marshal(map[string]any{
		"space_id": sp.ID,
		"query":    "rollout checklist",
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/meetings/search/honest", bytes.NewReader(searchBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("honest search status=%d body=%s", rec.Code, rec.Body.String())
	}
	var searchResp modmeetings.HonestSearchResult
	if err := json.Unmarshal(rec.Body.Bytes(), &searchResp); err != nil {
		t.Fatalf("unmarshal search response: %v", err)
	}
	if searchResp.RetrievalState != modmeetings.RetrievalStateAnsweredExact || len(searchResp.Anchors) != 1 {
		t.Fatalf("expected answered_exact with 1 anchor, got %+v", searchResp)
	}

	// 2. POST /api/v1/meetings/{id}/evidence-actions with fabricated quote -> 422
	badBody, _ := json.Marshal(map[string]any{
		"start_ms":    15000,
		"end_ms":      20000,
		"quote":       "completely fabricated statement",
		"target_kind": "ontology_action",
		"target_type": "ProposeDecisionFromTranscript",
	})
	reqBad := httptest.NewRequest(http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/evidence-actions", bytes.NewReader(badBody))
	reqBad.Header.Set("Content-Type", "application/json")
	recBad := httptest.NewRecorder()
	r.ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for fabricated quote, got %d body=%s", recBad.Code, recBad.Body.String())
	}

	// 3. POST /api/v1/meetings/{id}/evidence-actions with verified quote -> 201 + L1 HITL approval card
	okBody, _ := json.Marshal(map[string]any{
		"segment_idx": 0,
		"start_ms":    15000,
		"end_ms":      25000,
		"speaker":     "Alice",
		"quote":       "rollout checklist is complete",
		"target_kind": "ontology_action",
		"target_type": "ProposeDecisionFromTranscript",
		"parameters":  map[string]any{"decision": "Proceed with launch"},
	})
	reqOK := httptest.NewRequest(http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/evidence-actions", bytes.NewReader(okBody))
	reqOK.Header.Set("Content-Type", "application/json")
	recOK := httptest.NewRecorder()
	r.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusCreated {
		t.Fatalf("expected 201 for valid evidence action, got %d body=%s", recOK.Code, recOK.Body.String())
	}
	var propResp modmeetings.ProposeEvidenceActionResult
	if err := json.Unmarshal(recOK.Body.Bytes(), &propResp); err != nil {
		t.Fatalf("unmarshal propose response: %v", err)
	}
	if propResp.Status != modmeetings.EvidenceLinkStatusPendingApproval || propResp.ApprovalID == "" {
		t.Fatalf("expected pending_approval with approval_id, got %+v", propResp)
	}

	// Verify real L1 approval card exists in core/approvals!
	appr, err := k.Approvals.Get(ctx, propResp.ApprovalID)
	if err != nil {
		t.Fatalf("approvals.Get(%s): %v", propResp.ApprovalID, err)
	}
	if appr.Kind != modmeetings.ApprovalKindEvidenceAction || appr.Status != "pending" {
		t.Fatalf("unexpected L1 approval card: %+v", appr)
	}

	// 4. GET /api/v1/meetings/{id}/evidence-links -> returns the persisted link
	reqList := httptest.NewRequest(http.MethodGet, "/api/v1/meetings/"+mtg.ID+"/evidence-links", nil)
	recList := httptest.NewRecorder()
	r.ServeHTTP(recList, reqList)
	if recList.Code != http.StatusOK {
		t.Fatalf("expected 200 for evidence-links, got %d body=%s", recList.Code, recList.Body.String())
	}
	var listResp struct {
		Items []modmeetings.MeetingEvidenceLink `json:"items"`
		Total int                               `json:"total"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("unmarshal list response: %v", err)
	}
	if listResp.Total != 1 || listResp.Items[0].ApprovalID != propResp.ApprovalID {
		t.Fatalf("expected 1 evidence link matching approval_id, got %+v", listResp)
	}
}
