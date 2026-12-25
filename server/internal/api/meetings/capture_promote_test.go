package meetings

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/meetingswire"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func sha256HexAPI(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func doJSONReq(t *testing.T, handler http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode json body: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	return rr
}

func TestStep2_CaptureSessionsAndPromoteHTTPRoutes_RBACAndAudit(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := modmeetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}

	persSpace := k.CreateSpace(t, "personal-owner", "Personal Owner")
	teamSpace := k.CreateSpace(t, "team-ops", "Team Ops")
	readonlyMember := k.CreateUser(t, "reader_user", "reader@test.local", "Password123!", "member")
	k.GrantSpaceAccess(t, persSpace.Slug, readonlyMember.User.ID, auth.PermRead)
	k.GrantSpaceAccess(t, teamSpace.Slug, readonlyMember.User.ID, auth.PermRead)

	svc := modmeetings.NewService(
		k.Pool,
		k.EventBus,
		modmeetings.WithAuditRecorder(meetingswire.BuildAuditRecorder(k.Audit)),
	)
	h := &Handler{
		Auth:     k.Auth,
		Store:    k.Store,
		Meetings: svc,
	}

	ownerPrincipal := auth.Principal{
		User: k.Owner.User,
		Org:  k.Org,
	}
	readerPrincipal := auth.Principal{
		User: readonlyMember.User,
		Org:  k.Org,
	}
	outsiderMember := k.CreateUser(t, "outsider_user", "outsider@test.local", "Password123!", "member")
	k.GrantSpaceAccess(t, teamSpace.Slug, outsiderMember.User.ID, auth.PermWrite)
	outsiderPrincipal := auth.Principal{
		User: outsiderMember.User,
		Org:  k.Org,
	}

	ownerRouter := mountStandaloneMeetingsRouter(h, &ownerPrincipal)
	readerRouter := mountStandaloneMeetingsRouter(h, &readerPrincipal)
	outsiderRouter := mountStandaloneMeetingsRouter(h, &outsiderPrincipal)

	// 1. Read-only member cannot create a capture session in teamSpace (403 FORBIDDEN).
	rrForbid := doJSONReq(t, readerRouter, http.MethodPost, "/api/v1/meetings/capture-sessions", map[string]any{
		"space_slug":  teamSpace.Slug,
		"device_id":   "ios-reader",
		"source_type": "mobile_ios",
	})
	if rrForbid.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for read-only member creating capture session, got %d: %s", rrForbid.Code, rrForbid.Body.String())
	}

	// 2. Owner creates a capture session in personal-owner, adds a unique segment, retries (L1 dup_exact), gets detail, and finalizes.
	t0 := time.Date(2026, 12, 25, 14, 0, 0, 0, time.UTC)
	t1 := t0.Add(15 * time.Minute)
	fp := "env32:v1:255,240,220,200,180,160,140,120,100,80,60,40,20,10,5,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0"

	rrCreate := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/capture-sessions", map[string]any{
		"space_slug":     persSpace.Slug,
		"device_id":      "mac-pro-01",
		"source_type":    "desktop_dual_track",
		"channel_layout": "dual_track_lr",
		"started_at":     t0.Format(time.RFC3339),
		"title":          "Personal Design Note",
	})
	if rrCreate.Code != http.StatusCreated {
		t.Fatalf("create capture session: status=%d body=%s", rrCreate.Code, rrCreate.Body.String())
	}
	var created modmeetings.CaptureSession
	if err := json.Unmarshal(rrCreate.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created session: %v", err)
	}
	if created.ID == "" || created.Status != modmeetings.CaptureStatusRecording {
		t.Fatalf("unexpected created capture session: %+v", created)
	}

	segHash := sha256HexAPI("api-seg-0")
	vfsID := uuid.NewString()
	rrSeg1 := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/capture-sessions/"+created.ID+"/segments", map[string]any{
		"seq_no":            0,
		"start_ms":          0,
		"end_ms":            30000,
		"sha256":            segHash,
		"audio_fingerprint": fp,
		"vfs_file_id":       vfsID,
		"size_bytes":        16384,
		"transcript_text":   "We will launch v2 on Monday.",
		"speaker":           "Alice Lin",
	})
	if rrSeg1.Code != http.StatusCreated {
		t.Fatalf("add segment: status=%d body=%s", rrSeg1.Code, rrSeg1.Body.String())
	}
	var seg1 modmeetings.AudioSegment
	if err := json.Unmarshal(rrSeg1.Body.Bytes(), &seg1); err != nil {
		t.Fatalf("decode seg1: %v", err)
	}
	if seg1.DedupStatus != modmeetings.SegmentDedupUnique {
		t.Fatalf("expected unique segment, got %+v", seg1)
	}

	// Retry exact same (session_id, seq_no) -> dup_exact
	rrSegRetry := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/capture-sessions/"+created.ID+"/segments", map[string]any{
		"seq_no":            0,
		"start_ms":          0,
		"end_ms":            30000,
		"sha256":            segHash,
		"audio_fingerprint": fp,
		"vfs_file_id":       vfsID,
	})
	if rrSegRetry.Code != http.StatusCreated {
		t.Fatalf("retry segment: status=%d body=%s", rrSegRetry.Code, rrSegRetry.Body.String())
	}
	var segRetry modmeetings.AudioSegment
	_ = json.Unmarshal(rrSegRetry.Body.Bytes(), &segRetry)
	if segRetry.DedupStatus != modmeetings.SegmentDedupExact || segRetry.DuplicateOfSegmentID != seg1.ID {
		t.Fatalf("expected dup_exact of %s, got %+v", seg1.ID, segRetry)
	}

	// GET capture session detail (reader with PermRead can read)
	rrGet := doJSONReq(t, readerRouter, http.MethodGet, "/api/v1/meetings/capture-sessions/"+created.ID, nil)
	if rrGet.Code != http.StatusOK {
		t.Fatalf("get capture session: status=%d body=%s", rrGet.Code, rrGet.Body.String())
	}
	var detail modmeetings.CaptureSessionDetail
	_ = json.Unmarshal(rrGet.Body.Bytes(), &detail)
	if detail.ID != created.ID || len(detail.Segments) != 1 {
		t.Fatalf("unexpected capture session detail: %+v", detail)
	}

	// Finalize session -> creates meeting linked to capture_session_id
	rrFin := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/capture-sessions/"+created.ID+"/finalize", map[string]any{
		"ended_at": t1.Format(time.RFC3339),
	})
	if rrFin.Code != http.StatusOK {
		t.Fatalf("finalize capture session: status=%d body=%s", rrFin.Code, rrFin.Body.String())
	}
	var fin modmeetings.FinalizeCaptureSessionResult
	_ = json.Unmarshal(rrFin.Body.Bytes(), &fin)
	if !fin.IsPrimary || fin.MeetingID == "" || fin.DedupGroupID == "" {
		t.Fatalf("unexpected finalize response: %+v", fin)
	}

	// 3. Explicit promotion gate RBAC:
	// (a) reader has read on personal-owner and read-only on team-ops -> MUST get 403 (target write denied)!
	rrPromoteForbid := doJSONReq(t, readerRouter, http.MethodPost, "/api/v1/meetings/"+fin.MeetingID+"/promote", map[string]any{
		"target_space_slug": teamSpace.Slug,
	})
	if rrPromoteForbid.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when caller lacks write permission on target space, got %d: %s", rrPromoteForbid.Code, rrPromoteForbid.Body.String())
	}
	// (b) outsider has write on team-ops but NO read on personal-owner -> MUST get 403 (source read denied)!
	rrPromoteSourceDenied := doJSONReq(t, outsiderRouter, http.MethodPost, "/api/v1/meetings/"+fin.MeetingID+"/promote", map[string]any{
		"target_space_slug": teamSpace.Slug,
	})
	if rrPromoteSourceDenied.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when caller lacks read permission on source space, got %d: %s", rrPromoteSourceDenied.Code, rrPromoteSourceDenied.Body.String())
	}

	// 4. Same-space promotion -> 400 INVALID_INPUT
	rrPromoteSame := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/"+fin.MeetingID+"/promote", map[string]any{
		"target_space_id": persSpace.ID,
	})
	if rrPromoteSame.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when promoting to same space, got %d: %s", rrPromoteSame.Code, rrPromoteSame.Body.String())
	}

	// 5. Owner promotes meeting to team-ops with strip_raw_audio + redact_speakers -> 201 Created + audit_logs row!
	rrPromoteOK := doJSONReq(t, ownerRouter, http.MethodPost, "/api/v1/meetings/"+fin.MeetingID+"/promote", map[string]any{
		"target_space_slug":          teamSpace.Slug,
		"strip_raw_audio":            true,
		"redact_speakers":            true,
		"include_voiceprint_matches": false,
		"note":                       "Approved for team knowledge base",
	})
	if rrPromoteOK.Code != http.StatusCreated {
		t.Fatalf("promote meeting: status=%d body=%s", rrPromoteOK.Code, rrPromoteOK.Body.String())
	}
	var promoted modmeetings.Meeting
	if err := json.Unmarshal(rrPromoteOK.Body.Bytes(), &promoted); err != nil {
		t.Fatalf("decode promoted meeting: %v", err)
	}
	if promoted.SpaceID != teamSpace.ID || promoted.PromotedFromMeetingID != fin.MeetingID || promoted.PromotedBy != k.Owner.User.ID || promoted.PromotedAt == nil {
		t.Fatalf("unexpected promoted meeting metadata: %+v", promoted)
	}
	if promoted.AudioFileID != "" || strings.Contains(promoted.TranscriptMD, "Alice Lin") || !strings.Contains(promoted.TranscriptMD, "Speaker 1") {
		t.Fatalf("sanitization failed on promoted meeting: audio=%q md=%q", promoted.AudioFileID, promoted.TranscriptMD)
	}

	// Verify real PG17 audit_logs entry written via L1 AuditService!
	var auditCount int
	if err := k.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM audit_logs
		WHERE org_id = $1::uuid AND action = $2 AND target_id = $3
	`, k.Org.ID, modmeetings.AuditActionMeetingPromoted, promoted.ID).Scan(&auditCount); err != nil {
		t.Fatalf("query audit_logs: %v", err)
	}
	if auditCount != 1 {
		t.Fatalf("expected 1 audit_logs row for %s on meeting %s, got %d", modmeetings.AuditActionMeetingPromoted, promoted.ID, auditCount)
	}
}
