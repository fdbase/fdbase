package meetings

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/compose/meetingswire"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type stubASRClient struct {
	fn func(ctx context.Context, req modmeetings.TranscribeRequest) (*modmeetings.TranscribeResult, error)
}

type stubMeetingsProjectsBridge struct {
	projects map[string]*contracts.ProjectBridgeSummary
	links    int
}

func (s *stubMeetingsProjectsBridge) GetProject(_ context.Context, projectID string) (*contracts.ProjectBridgeSummary, error) {
	p, ok := s.projects[projectID]
	if !ok {
		return nil, contracts.ErrSynergyNotFound
	}
	return p, nil
}

func (s *stubMeetingsProjectsBridge) AddLink(_ context.Context, _ contracts.ProjectBridgeAddLinkInput) (*contracts.ProjectBridgeLinkResult, error) {
	s.links++
	return &contracts.ProjectBridgeLinkResult{ID: fmt.Sprintf("stub-link-%d", s.links)}, nil
}

func (s *stubMeetingsProjectsBridge) CanReadProject(_ context.Context, _, _, _ string, _ string) (bool, error) {
	return true, nil
}

func (s *stubMeetingsProjectsBridge) CanWriteProject(_ context.Context, _, _, spacePerm string, _ string) (bool, error) {
	return spacePerm == "write" || spacePerm == "admin" || spacePerm == "owner", nil
}

func (s *stubASRClient) Transcribe(ctx context.Context, req modmeetings.TranscribeRequest) (*modmeetings.TranscribeResult, error) {
	return s.fn(ctx, req)
}

type stubRouteASRPlugin struct {
	slug string
	fn   func(ctx context.Context, req modmeetings.ASRPluginTranscribeRequest) (*modmeetings.ASRPluginTranscribeResult, error)
}

func (s *stubRouteASRPlugin) Available(_ context.Context) (string, bool) { return s.slug, s.slug != "" }
func (s *stubRouteASRPlugin) Transcribe(ctx context.Context, req modmeetings.ASRPluginTranscribeRequest) (*modmeetings.ASRPluginTranscribeResult, error) {
	return s.fn(ctx, req)
}
func (s *stubRouteASRPlugin) Reprocess(_ context.Context, _ modmeetings.ASRPluginReprocessRequest) (*modmeetings.ASRPluginReprocessResult, error) {
	return nil, modmeetings.ErrASRNotConfigured
}
func (s *stubRouteASRPlugin) ExtractVoiceprint(_ context.Context, _ modmeetings.ASRPluginExtractVoiceprintRequest) (*modmeetings.ASRPluginExtractVoiceprintResult, error) {
	return nil, modmeetings.ErrASRNotConfigured
}
func (s *stubRouteASRPlugin) EvolveDiff(_ context.Context, _ modmeetings.ASRPluginEvolveDiffRequest) (*modmeetings.ASRPluginEvolveDiffResult, error) {
	return nil, modmeetings.ErrASRNotConfigured
}

type stubRouteTicketIssuer struct{}

func (stubRouteTicketIssuer) IssueScopedFileTicket(_ context.Context, req contracts.ScopedFileTicketRequest) (*contracts.ScopedFileTicket, error) {
	return &contracts.ScopedFileTicket{
		Ticket:    "fdft_v1.route_stub.sig",
		StreamURL: "/api/v1/ext/vfs-stream/fdft_v1.route_stub.sig",
		ExpiresAt: time.Now().UTC().Add(5 * time.Minute),
		SpaceSlug: req.SpaceSlug,
		RelPath:   ".meetings/audio/plugin-sync.wav",
		PluginID:  req.PluginID,
		MimeType:  "audio/wav",
	}, nil
}

func mountStandaloneMeetingsRouter(h *Handler, principal *auth.Principal) chi.Router {
	r := chi.NewRouter()
	if principal != nil {
		p := *principal
		r.Use(func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				next.ServeHTTP(w, req.WithContext(auth.WithPrincipal(req.Context(), p)))
			})
		})
	}
	api := humachi.New(r, huma.DefaultConfig("Meetings API Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, func(method, pattern string, hf http.HandlerFunc) {
		r.MethodFunc(method, pattern, hf)
	})
	return r
}

func makeMultipartReq(t *testing.T, method, url, fileField, filename string, fileBytes []byte, fields map[string]string) (*http.Request, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if fileField != "" {
		fw, err := mw.CreateFormFile(fileField, filename)
		if err != nil {
			t.Fatalf("CreateFormFile: %v", err)
		}
		if _, err := fw.Write(fileBytes); err != nil {
			t.Fatalf("Write file bytes: %v", err)
		}
	}
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("WriteField %s: %v", k, err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("Close multipart writer: %v", err)
	}
	req, err := http.NewRequest(method, url, &buf)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	ct := mw.FormDataContentType()
	req.Header.Set("Content-Type", ct)
	return req, ct
}

func doRawAuth(t *testing.T, k *testkernel.TestKernel, actor testkernel.TestActor, req *http.Request) (*http.Response, []byte) {
	t.Helper()
	if actor.BearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+actor.BearerToken)
	} else if actor.Cookie != nil {
		req.AddCookie(actor.Cookie)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("HTTP %s %s failed: %v", req.Method, req.URL.String(), err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response body: %v", err)
	}
	return resp, body
}

func TestMeetingsErrorMapperAndPureHelpers(t *testing.T) {
	// Verify every sentinel error mapped in init() via httpx.MapErr.
	cases := []struct {
		name   string
		err    error
		status int
	}{
		{"personal isolation -> 403", modmeetings.ErrPersonalIsolationRequired, http.StatusForbidden},
		{"voiceprint forbidden -> 403", modmeetings.ErrVoiceprintForbidden, http.StatusForbidden},
		{"not found -> 404", modmeetings.ErrNotFound, http.StatusNotFound},
		{"invalid input -> 400", modmeetings.ErrInvalidInput, http.StatusBadRequest},
		{"consent required -> 400", modmeetings.ErrConsentRequired, http.StatusBadRequest},
		{"unsafe asr url -> 400", modmeetings.ErrUnsafeASRURL, http.StatusBadRequest},
		{"raw purged -> 410", modmeetings.ErrRawPurged, http.StatusGone},
		{"asr failed -> 502", modmeetings.ErrASRFailed, http.StatusBadGateway},
		{"db required -> 503", modmeetings.ErrDatabaseRequired, http.StatusServiceUnavailable},
		{"asr not configured -> 503", modmeetings.ErrASRNotConfigured, http.StatusServiceUnavailable},
	}
	for _, tc := range cases {
		mapped := httpx.MapErr(tc.err)
		var se huma.StatusError
		if !errors.As(mapped, &se) || se.GetStatus() != tc.status {
			t.Fatalf("%s: expected HTTP %d, got %v", tc.name, tc.status, mapped)
		}
	}

	if normalizeMeetingFormat("TEXT") != modmeetings.FormatPlain || normalizeMeetingFormat("srt") != "srt" {
		t.Fatal("unexpected normalizeMeetingFormat")
	}
	if !parseOptionalFormBool("true") || !parseOptionalFormBool("1") || !parseOptionalFormBool("YES") || parseOptionalFormBool("no") {
		t.Fatal("unexpected parseOptionalFormBool")
	}
	if tm, err := parseOptionalFormTime(""); err != nil || tm != nil {
		t.Fatalf("expected nil for empty time, got %v %v", tm, err)
	}
	if tm, err := parseOptionalFormTime("2026-06-01T10:00:00Z"); err != nil || tm == nil {
		t.Fatalf("expected valid RFC3339 time, got %v %v", tm, err)
	}
	if tm, err := parseOptionalFormTime("2026-06-01T10:00:00.123456Z"); err != nil || tm == nil {
		t.Fatalf("expected valid RFC3339Nano time, got %v %v", tm, err)
	}
	if _, err := parseOptionalFormTime("not-a-time"); err == nil {
		t.Fatal("expected error for invalid time")
	}

	// decodeMeetingAudioBase64
	raw := []byte("hello-wav")
	if b, err := decodeMeetingAudioBase64("data:audio/wav;base64," + base64.StdEncoding.EncodeToString(raw)); err != nil || !bytes.Equal(b, raw) {
		t.Fatalf("data URI base64 decode failed: %q err=%v", b, err)
	}
	if b, err := decodeMeetingAudioBase64(base64.RawStdEncoding.EncodeToString(raw)); err != nil || !bytes.Equal(b, raw) {
		t.Fatalf("raw std base64 decode failed: %q err=%v", b, err)
	}
	if _, err := decodeMeetingAudioBase64(""); err == nil {
		t.Fatal("expected error for empty base64")
	}
	if _, err := decodeMeetingAudioBase64("!!!not_base64!!!"); err == nil {
		t.Fatal("expected error for invalid base64")
	}

	// sanitizeMeetingFilename & sanitizeMeetingExportStem & inferAudioMimeType
	if sanitizeMeetingFilename("..", "fb.wav") != "fb.wav" || sanitizeMeetingFilename("/path/to/my call!.wav", "fb.wav") != "my_call_.wav" {
		t.Fatalf("unexpected sanitizeMeetingFilename: %q", sanitizeMeetingFilename("/path/to/my call!.wav", "fb.wav"))
	}
	if sanitizeMeetingExportStem("!!!") != "meeting" || sanitizeMeetingExportStem("Q4 Review Sync") != "Q4-Review-Sync" {
		t.Fatalf("unexpected sanitizeMeetingExportStem: %q", sanitizeMeetingExportStem("Q4 Review Sync"))
	}
	if len(sanitizeMeetingExportStem(strings.Repeat("a", 80))) != 48 {
		t.Fatal("expected export stem truncated to 48 chars")
	}
	for ext, want := range map[string]string{
		"a.wav": "audio/wav", "a.mp3": "audio/mpeg", "a.m4a": "audio/mp4",
		"a.ogg": "audio/ogg", "a.opus": "audio/ogg", "a.flac": "audio/flac",
		"a.mp4": "video/mp4", "a.webm": "audio/webm", "a.unknown": "audio/webm",
	} {
		if got := inferAudioMimeType(ext); got != want {
			t.Fatalf("inferAudioMimeType(%q)=%q, want %q", ext, got, want)
		}
	}

	// mapActionItemToTableData: full column match, first-text fallback, and empty-schema fallback
	m := &modmeetings.Meeting{ID: "m1", SpaceSlug: "ops", Title: "Q4 Sync"}
	ai := modmeetings.ActionItem{Title: "Ship release", Owner: "Alice", DueDate: "2026-10-01", Priority: "high", Status: "open", StartMS: 5000}
	matched := mapActionItemToTableData(m, ai, []contracts.TableBridgeField{
		{FieldKey: "calc", Name: "Calc", Type: "formula"},
		{FieldKey: "task", Name: "Task", Type: "text"},
		{FieldKey: "owner", Name: "Owner", Type: "text"},
		{FieldKey: "due", Name: "Deadline", Type: "date"},
		{FieldKey: "priority", Name: "Priority", Type: "text"},
		{FieldKey: "status", Name: "Status", Type: "text"},
		{FieldKey: "meeting", Name: "Meeting", Type: "text"},
		{FieldKey: "source", Name: "Source", Type: "text"},
	})
	if matched["task"] != "Ship release" || matched["owner"] != "Alice" || matched["due"] != "2026-10-01" || matched["priority"] != "high" || matched["meeting"] != "Q4 Sync" || !strings.Contains(matched["source"].(string), "#t=5000") {
		t.Fatalf("unexpected matched table data: %+v", matched)
	}
	firstText := mapActionItemToTableData(m, ai, []contracts.TableBridgeField{{Name: "CustomCol", Type: "text"}})
	if firstText["CustomCol"] != "Ship release" {
		t.Fatalf("unexpected first-text fallback: %+v", firstText)
	}
	noFields := mapActionItemToTableData(m, ai, nil)
	if noFields["title"] != "Ship release" || noFields["owner"] != "Alice" {
		t.Fatalf("unexpected empty-fields fallback: %+v", noFields)
	}

	// Nil helpers on Handler
	h := &Handler{}
	if _, ok := h.resolveSpaceFilePathByID(context.Background(), "s1", "f1"); ok {
		t.Fatal("expected false when KBVFS is nil")
	}
	if err := h.checkMeetingAccess(context.Background(), nil, auth.PermRead); err == nil {
		t.Fatal("expected 404 error for nil meeting")
	}
	if len(buildSilentWAVBytes()) < 44 || !modmeetings.IsWAVPayload(buildSilentWAVBytes()) {
		t.Fatal("buildSilentWAVBytes did not produce a valid WAV")
	}
}

func TestMeetingsHandler_NilServiceDegradedPaths(t *testing.T) {
	ownerPrincipal := &auth.Principal{
		User: auth.User{ID: uuid.NewString(), Role: "owner"},
		Org:  auth.Organization{ID: uuid.NewString()},
	}
	router := mountStandaloneMeetingsRouter(&Handler{}, ownerPrincipal)

	checkCode := func(method, target, body string, want int) {
		t.Helper()
		var rdr io.Reader
		if body != "" {
			rdr = strings.NewReader(body)
		}
		req := httptest.NewRequest(method, target, rdr)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%s %s: expected %d, got %d (%s)", method, target, want, rec.Code, rec.Body.String())
		}
	}

	// Nil Meetings returns 200 empty for list / ASR status / ASR test, and 503 for mutations/lookups.
	checkCode(http.MethodGet, "/api/v1/spaces/ops/meetings", "", http.StatusOK)
	checkCode(http.MethodGet, "/api/v1/spaces/ops/meeting-rules", "", http.StatusOK)
	checkCode(http.MethodGet, "/api/v1/meetings/asr/status", "", http.StatusOK)
	checkCode(http.MethodPost, "/api/v1/meetings/asr/test", "", http.StatusOK)

	checkCode(http.MethodPost, "/api/v1/spaces/ops/meetings", `{"title":"x"}`, http.StatusServiceUnavailable)
	checkCode(http.MethodGet, "/api/v1/meetings/m1", "", http.StatusServiceUnavailable)
	checkCode(http.MethodPatch, "/api/v1/meetings/m1", `{}`, http.StatusServiceUnavailable)
	checkCode(http.MethodDelete, "/api/v1/meetings/m1", "", http.StatusServiceUnavailable)
	checkCode(http.MethodPatch, "/api/v1/meetings/m1/notes", `{"user_notes_md":"hi"}`, http.StatusServiceUnavailable)
	checkCode(http.MethodPost, "/api/v1/meetings/m1/enhance", `{}`, http.StatusServiceUnavailable)
	checkCode(http.MethodPost, "/api/v1/spaces/ops/meeting-rules", `{"kind":"recipe","name":"r","prompt_template":"p"}`, http.StatusServiceUnavailable)
	checkCode(http.MethodPost, "/api/v1/meetings/recipes/run", `{"recipe_id":"r1","meeting_ids":["m1"]}`, http.StatusServiceUnavailable)
	checkCode(http.MethodPost, "/api/v1/meetings/m1/transcribe", `{}`, http.StatusServiceUnavailable)
	checkCode(http.MethodGet, "/api/v1/meetings/m1/speakers", "", http.StatusServiceUnavailable)
	checkCode(http.MethodPost, "/api/v1/meetings/m1/speakers/rename", `{"from":"a","to":"b"}`, http.StatusServiceUnavailable)
	checkCode(http.MethodPatch, "/api/v1/meetings/m1/segments/s1", `{}`, http.StatusServiceUnavailable)
	checkCode(http.MethodPost, "/api/v1/meetings/m1/action-items", `{"title":"x"}`, http.StatusServiceUnavailable)
	checkCode(http.MethodPatch, "/api/v1/meetings/m1/action-items/a1", `{}`, http.StatusServiceUnavailable)
	checkCode(http.MethodDelete, "/api/v1/meetings/m1/action-items/a1", "", http.StatusServiceUnavailable)
	checkCode(http.MethodPost, "/api/v1/meetings/m1/action-items/a1/push", `{"target_kind":"table","target_id":"t1"}`, http.StatusServiceUnavailable)
	checkCode(http.MethodGet, "/api/v1/meetings/m1/attachments", "", http.StatusServiceUnavailable)
	checkCode(http.MethodDelete, "/api/v1/meetings/m1/attachments/att1", "", http.StatusServiceUnavailable)
	// Raw streaming endpoints with nil services -> 503
	checkCode(http.MethodPost, "/api/v1/spaces/ops/meetings/transcribe", `{}`, http.StatusServiceUnavailable)
	checkCode(http.MethodGet, "/api/v1/meetings/m1/audio", "", http.StatusServiceUnavailable)
	checkCode(http.MethodPost, "/api/v1/meetings/m1/audio", "", http.StatusServiceUnavailable)
	checkCode(http.MethodPost, "/api/v1/meetings/m1/attachments", "", http.StatusServiceUnavailable)
	checkCode(http.MethodGet, "/api/v1/meetings/m1/export", "", http.StatusServiceUnavailable)
}

func TestMeetingsAPI_V1V2AndSpaceACL_TestKernel(t *testing.T) {
	h := &Handler{}
	k := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	// Migrate required L3 dependencies (pre-#8 physical FKs to space_files & tables) + projects + meetings.
	if err := kb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := modmeetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}

	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   k.DataDir,
		Pool:      k.Pool,
		EventBus:  k.EventBus,
		BlobStore: k.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	tableStore := tables.NewStore(k.Pool)
	projBridge := &stubMeetingsProjectsBridge{projects: map[string]*contracts.ProjectBridgeSummary{}}
	mtgSvc := modmeetings.NewService(
		k.Pool, k.EventBus,
		modmeetings.WithVFSFileReader(meetingswire.BuildVFSFileReader(vfs)),
		modmeetings.WithAuditRecorder(meetingswire.BuildAuditRecorder(k.Audit)),
	)
	jobPool, jpErr := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool:         k.Pool,
		DirectPool:   k.Pool,
		PollInterval: 30 * time.Millisecond,
		BackoffBase:  20 * time.Millisecond,
		BackoffMax:   60 * time.Millisecond,
	})
	if jpErr != nil {
		t.Fatalf("NewWorkerPool: %v", jpErr)
	}
	mtgSvc.RegisterTranscriptionJobHandler(jobPool)
	if startErr := jobPool.Start(ctx); startErr != nil {
		t.Fatalf("jobPool.Start: %v", startErr)
	}
	t.Cleanup(func() { _ = jobPool.Stop(context.Background()) })

	h.Auth = k.Auth
	h.Store = k.Store
	h.Meetings = mtgSvc
	h.KBVFS = apibridge.NewKBVFS(vfs)
	h.Tables = apibridge.NewTables(tableStore)
	h.Projects = projBridge

	spaceAlpha := k.CreateSpace(t, "alpha-meetings", "Alpha Meetings")
	spaceBeta := k.CreateSpace(t, "beta-meetings", "Beta Meetings")
	alice := k.CreateUser(t, "alice", "alice@meetings.local", "AlicePass!2026", "member")
	bob := k.CreateUser(t, "bob", "bob@meetings.local", "BobPass!2026", "member")
	k.GrantSpaceAccess(t, spaceAlpha.Slug, alice.User.ID, "write")
	k.GrantSpaceAccess(t, spaceAlpha.Slug, bob.User.ID, "read")

	// Seed a real business table & project in spaceAlpha for action-item push testing.
	tws, err := tableStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   k.Org.ID,
		SpaceID: spaceAlpha.ID,
		Slug:    "action-ledger",
		Name:    "Action Ledger",
		Fields: []tables.AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: "text"},
			{FieldKey: "owner", Name: "Owner", Type: "text"},
			{FieldKey: "source_uri", Name: "Source", Type: "text"},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	proj := &contracts.ProjectBridgeSummary{
		ID:      "11111111-1111-4111-8111-111111111111",
		OrgID:   k.Org.ID,
		SpaceID: spaceAlpha.ID,
		Name:    "Q4 Launch",
	}
	projBridge.projects[proj.ID] = proj

	// 1. ASR status & test endpoints (unconfigured -> configured -> failure; non-admin 403).
	resp, raw := k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/asr/status", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"configured":false`) {
		t.Fatalf("GET asr/status unconfigured: %d %s", resp.StatusCode, raw)
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/asr/test", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member POST asr/test expected 403, got %d", resp.StatusCode)
	}
	resp, raw = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/meetings/asr/test", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"ok":false`) {
		t.Fatalf("owner POST asr/test unconfigured expected ok:false, got %d %s", resp.StatusCode, raw)
	}

	// 2. Create a meeting in spaceBeta as Owner, verify Alice gets 403 (Space ACL isolation).
	resp, raw = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/spaces/"+spaceBeta.Slug+"/meetings", map[string]any{
		"title":          "Secret Beta Sync",
		"transcript_raw": "[00:00:05] Exec: Confidential board matter.",
		"format":         "text",
		"consent_ack":    true,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create beta meeting expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var betaMtg modmeetings.Meeting
	_ = json.Unmarshal(raw, &betaMtg)

	// Unauthenticated -> 401
	respUnauth, _ := k.DoRequest(t, http.MethodGet, "/api/v1/spaces/"+spaceAlpha.Slug+"/meetings", nil, "", nil, nil)
	if respUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated list expected 401, got %d", respUnauth.StatusCode)
	}
	// Alice forbidden on spaceBeta list, create, get, notes, enhance, update, delete, rules, recipe, export, audio
	for _, tc := range []struct {
		method, path string
		body         any
	}{
		{http.MethodGet, "/api/v1/spaces/" + spaceBeta.Slug + "/meetings", nil},
		{http.MethodPost, "/api/v1/spaces/" + spaceBeta.Slug + "/meetings", map[string]any{"title": "Nope", "consent_ack": true}},
		{http.MethodGet, "/api/v1/meetings/" + betaMtg.ID, nil},
		{http.MethodPatch, "/api/v1/meetings/" + betaMtg.ID, map[string]any{"title": "Hack"}},
		{http.MethodDelete, "/api/v1/meetings/" + betaMtg.ID, nil},
		{http.MethodPatch, "/api/v1/meetings/" + betaMtg.ID + "/notes", map[string]any{"user_notes_md": "x"}},
		{http.MethodPost, "/api/v1/meetings/" + betaMtg.ID + "/enhance", map[string]any{}},
		{http.MethodGet, "/api/v1/spaces/" + spaceBeta.Slug + "/meeting-rules", nil},
		{http.MethodPost, "/api/v1/spaces/" + spaceBeta.Slug + "/meeting-rules", map[string]any{"kind": "recipe", "name": "r", "prompt_template": "p"}},
		{http.MethodPost, "/api/v1/meetings/recipes/run", map[string]any{"recipe_id": uuid.NewString(), "meeting_ids": []string{betaMtg.ID}}},
		{http.MethodGet, "/api/v1/meetings/" + betaMtg.ID + "/speakers", nil},
		{http.MethodPost, "/api/v1/meetings/" + betaMtg.ID + "/speakers/rename", map[string]any{"from": "Exec", "to": "X"}},
		{http.MethodGet, "/api/v1/meetings/" + betaMtg.ID + "/attachments", nil},
		{http.MethodGet, "/api/v1/meetings/" + betaMtg.ID + "/export?format=md", nil},
		{http.MethodGet, "/api/v1/meetings/" + betaMtg.ID + "/audio", nil},
	} {
		r, b := k.AuthRequest(t, alice, tc.method, tc.path, tc.body)
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("Space ACL violation: alice %s %s expected 403, got %d: %s", tc.method, tc.path, r.StatusCode, b)
		}
	}

	// 3. Full v1 + v2 workflow by Alice on spaceAlpha
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+spaceAlpha.Slug+"/meetings", map[string]any{
		"title":          "Q4 Product Sync",
		"transcript_raw": "[00:00:10] Speaker 1: We decided to freeze API schema.\n[00:00:45] Speaker 2: Action: @Speaker 1 will publish release notes by 2026-10-15.",
		"format":         "text",
		"consent_ack":    true,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create alpha meeting expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var mtg modmeetings.Meeting
	_ = json.Unmarshal(raw, &mtg)

	// Read-only bob can GET, cannot PATCH notes
	resp, _ = k.AuthRequest(t, bob, http.MethodGet, "/api/v1/meetings/"+mtg.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bob read-only GET expected 200, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, bob, http.MethodPatch, "/api/v1/meetings/"+mtg.ID+"/notes", map[string]any{"user_notes_md": "no"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("bob read-only PATCH notes expected 403, got %d", resp.StatusCode)
	}

	// List filtered, update notes, enhance, update meeting metadata
	resp, raw = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/spaces/"+spaceAlpha.Slug+"/meetings?q=freeze&status=ready&speaker=Speaker", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), mtg.ID) {
		t.Fatalf("filtered list expected mtg %s, got %d: %s", mtg.ID, resp.StatusCode, raw)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodPatch, "/api/v1/meetings/"+mtg.ID+"/notes", map[string]any{
		"user_notes_md": "- API freeze confirmed",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "API freeze confirmed") {
		t.Fatalf("PATCH notes failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/enhance", map[string]any{
		"template_key": "review",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"template_key":"review"`) {
		t.Fatalf("POST enhance failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodPatch, "/api/v1/meetings/"+mtg.ID, map[string]any{
		"title": "Q4 Product Sync v2",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Q4 Product Sync v2") {
		t.Fatalf("PATCH meeting failed: %d %s", resp.StatusCode, raw)
	}

	// Rules & Recipe Run
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+spaceAlpha.Slug+"/meeting-rules", map[string]any{
		"kind":            "recipe",
		"name":            "Weekly Rollup",
		"prompt_template": "Extract all action items",
		"target_table_id": tws.Table.ID,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create recipe rule expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var rule modmeetings.MeetingRule
	_ = json.Unmarshal(raw, &rule)

	resp, raw = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/spaces/"+spaceAlpha.Slug+"/meeting-rules?kind=recipe", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), rule.ID) {
		t.Fatalf("list rules failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/recipes/run", map[string]any{
		"recipe_id":   rule.ID,
		"meeting_ids": []string{mtg.ID},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), tws.Table.ID) {
		t.Fatalf("run recipe failed: %d %s", resp.StatusCode, raw)
	}

	// Speakers, RenameSpeaker, UpdateSegment
	resp, raw = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/"+mtg.ID+"/speakers", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Speaker 1") {
		t.Fatalf("list speakers failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/speakers/rename", map[string]any{
		"from": "Speaker 1",
		"to":   "Alice",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Alice") {
		t.Fatalf("rename speaker failed: %d %s", resp.StatusCode, raw)
	}
	var afterRename modmeetings.Meeting
	_ = json.Unmarshal(raw, &afterRename)
	resp, raw = k.AuthRequest(t, alice, http.MethodPatch, "/api/v1/meetings/"+mtg.ID+"/segments/"+afterRename.Segments[0].ID, map[string]any{
		"text": "We decided to freeze API schema and ship v2.",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "ship v2") {
		t.Fatalf("update segment failed: %d %s", resp.StatusCode, raw)
	}

	// Action item CRUD + Push to Table + Push to Project + Delete
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/action-items", map[string]any{
		"title":     "Publish v2 release notes",
		"owner":     "Alice",
		"due_date":  "2026-10-15",
		"priority":  "high",
		"timestamp": "00:00:45",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create action item failed: %d %s", resp.StatusCode, raw)
	}
	var withAI modmeetings.Meeting
	_ = json.Unmarshal(raw, &withAI)
	aiID := withAI.ActionItems[len(withAI.ActionItems)-1].ID

	resp, raw = k.AuthRequest(t, alice, http.MethodPatch, "/api/v1/meetings/"+mtg.ID+"/action-items/"+aiID, map[string]any{
		"status": "done",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"status":"done"`) {
		t.Fatalf("patch action item failed: %d %s", resp.StatusCode, raw)
	}
	// Push to Table
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/action-items/"+aiID+"/push", map[string]any{
		"target_kind": "table",
		"target_id":   tws.Table.ID,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"record_id"`) {
		t.Fatalf("push action item to table failed: %d %s", resp.StatusCode, raw)
	}
	// Push to Project
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/action-items/"+aiID+"/push", map[string]any{
		"target_kind": "project",
		"target_id":   proj.ID,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"link_id"`) {
		t.Fatalf("push action item to project failed: %d %s", resp.StatusCode, raw)
	}
	// Push missing action item -> 404
	resp, _ = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/action-items/missing/push", map[string]any{
		"target_kind": "table",
		"target_id":   tws.Table.ID,
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("push missing action item expected 404, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodDelete, "/api/v1/meetings/"+mtg.ID+"/action-items/"+aiID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete action item failed: %d", resp.StatusCode)
	}

	// 4. Audio upload, Range 206 stream, Export (md/srt/vtt/invalid), Attachments (md + srt import_as_transcript)
	// No audio yet -> GET /audio returns 404, POST /transcribe returns 400
	resp, _ = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/"+mtg.ID+"/audio", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET audio without audio expected 404, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/transcribe", map[string]any{})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("retry transcribe without audio expected 400, got %d", resp.StatusCode)
	}

	// Missing & empty audio multipart errors
	badAudioReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/meetings/"+mtg.ID+"/audio", "", "", nil, map[string]string{"filename": "x.wav"})
	resp, _ = doRawAuth(t, k, alice, badAudioReq)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing audio file expected 400, got %d", resp.StatusCode)
	}
	emptyAudioReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/meetings/"+mtg.ID+"/audio", "file", "empty.wav", nil, nil)
	resp, _ = doRawAuth(t, k, alice, emptyAudioReq)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty audio file expected 400, got %d", resp.StatusCode)
	}

	// Valid WAV audio upload & HTTP Range 206 streaming
	wavBytes := buildSilentWAVBytes()
	upAudioReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/meetings/"+mtg.ID+"/audio", "audio", "sync.wav", wavBytes, nil)
	resp, raw = doRawAuth(t, k, alice, upAudioReq)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"audio_file_id"`) {
		t.Fatalf("POST audio upload failed: %d %s", resp.StatusCode, raw)
	}

	rangeReq, _ := http.NewRequest(http.MethodGet, k.BaseURL+"/api/v1/meetings/"+mtg.ID+"/audio", nil)
	rangeReq.Header.Set("Range", "bytes=0-15")
	resp, raw = doRawAuth(t, k, alice, rangeReq)
	if resp.StatusCode != http.StatusPartialContent || len(raw) != 16 || resp.Header.Get("Accept-Ranges") != "bytes" {
		t.Fatalf("GET audio Range expected 206 (16 bytes), got %d len=%d accept-ranges=%q", resp.StatusCode, len(raw), resp.Header.Get("Accept-Ranges"))
	}

	// Attachments upload (.md & .srt import_as_transcript=true), list, delete, and validation errors
	badAttReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/meetings/"+mtg.ID+"/attachments", "", "", nil, map[string]string{})
	resp, _ = doRawAuth(t, k, alice, badAttReq)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing attachment expected 400, got %d", resp.StatusCode)
	}
	emptyAttReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/meetings/"+mtg.ID+"/attachments", "file", "empty.md", nil, nil)
	resp, _ = doRawAuth(t, k, alice, emptyAttReq)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty attachment expected 400, got %d", resp.StatusCode)
	}
	mdAttReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/meetings/"+mtg.ID+"/attachments", "file", "agenda.md", []byte("# Agenda\n- Ship v2"), nil)
	resp, raw = doRawAuth(t, k, alice, mdAttReq)
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), "Ship v2") {
		t.Fatalf("upload md attachment failed: %d %s", resp.StatusCode, raw)
	}
	var attResp struct {
		Attachment modmeetings.Attachment `json:"attachment"`
	}
	_ = json.Unmarshal(raw, &attResp)

	srtAttReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/meetings/"+mtg.ID+"/attachments", "file", "sub.srt",
		[]byte("1\n00:00:02,000 --> 00:00:06,000\nAlice: Imported subtitle transcript.\n"),
		map[string]string{"import_as_transcript": "true"})
	resp, raw = doRawAuth(t, k, alice, srtAttReq)
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), "Imported subtitle transcript") {
		t.Fatalf("upload srt import_as_transcript failed: %d %s", resp.StatusCode, raw)
	}

	resp, raw = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/"+mtg.ID+"/attachments", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), attResp.Attachment.ID) {
		t.Fatalf("list attachments failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodDelete, "/api/v1/meetings/"+mtg.ID+"/attachments/"+attResp.Attachment.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete attachment failed: %d", resp.StatusCode)
	}

	// Export md, srt, vtt, and invalid format -> 400
	for _, tc := range []struct {
		fmt, wantCT, needle string
	}{
		{"", "text/markdown", "# Q4 Product Sync v2"},
		{"srt", "application/x-subrip", "00:00:02,000 -->"},
		{"vtt", "text/vtt", "WEBVTT"},
	} {
		path := "/api/v1/meetings/" + mtg.ID + "/export"
		if tc.fmt != "" {
			path += "?format=" + tc.fmt
		}
		resp, raw = k.AuthRequest(t, alice, http.MethodGet, path, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), tc.wantCT) || !strings.Contains(string(raw), tc.needle) {
			t.Fatalf("export %q failed: %d ct=%q body=%s", tc.fmt, resp.StatusCode, resp.Header.Get("Content-Type"), raw)
		}
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/"+mtg.ID+"/export?format=pdf", nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unsupported export format expected 400, got %d", resp.StatusCode)
	}

	// 5. Retry transcribe: unconfigured -> audio_only, then configure ASR for sync, failure, and async!
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/transcribe", map[string]any{})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"status":"audio_only"`) {
		t.Fatalf("retry transcribe unconfigured expected audio_only, got %d: %s", resp.StatusCode, raw)
	}

	longASRText := strings.Repeat("Transcribed segment text for testing preview truncation ", 4)
	mtgSvc.SetASRClient(&stubASRClient{fn: func(_ context.Context, _ modmeetings.TranscribeRequest) (*modmeetings.TranscribeResult, error) {
		return &modmeetings.TranscribeResult{
			Text:        longASRText,
			DurationSec: 10,
			Model:       "mock-whisper",
			Segments: []modmeetings.TranscriptSegment{
				{StartMS: 1000, EndMS: 5000, Speaker: "Alice", Text: "Mock ASR transcribed line."},
			},
		}, nil
	}})

	// Owner ASR test now succeeds with truncated preview > 120 chars.
	resp, raw = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/meetings/asr/test", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"ok":true`) || !strings.Contains(string(raw), "...") {
		t.Fatalf("owner POST asr/test configured expected ok:true + truncated preview, got %d %s", resp.StatusCode, raw)
	}

	// Retry sync transcribe -> ready
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/transcribe", map[string]any{"auto_enhance": true})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Mock ASR transcribed line") {
		t.Fatalf("retry sync transcribe failed: %d %s", resp.StatusCode, raw)
	}

	// Retry async transcribe -> returns transcribing, wait for background goroutine to finish cleanly!
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/transcribe", map[string]any{"async": true, "auto_enhance": true})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("retry async transcribe failed: %d %s", resp.StatusCode, raw)
	}
	waitMeetingStatus(t, k, alice, mtg.ID, modmeetings.StatusReady)

	// 6. POST /api/v1/spaces/{slug}/meetings/transcribe (JSON, Multipart, Compliance gates, Audio-only, Async)
	b64WAV := base64.StdEncoding.EncodeToString(wavBytes)
	// Compliance & input validation gates
	for _, tc := range []struct {
		name string
		body any
		want int
	}{
		{"voiceprint forbidden", map[string]any{"title": "T", "audio_base64": b64WAV, "consent_ack": true, "enable_cross_meeting_voiceprint": true}, http.StatusForbidden},
		{"consent required", map[string]any{"title": "T", "audio_base64": b64WAV}, http.StatusBadRequest},
		{"personal device into team space", map[string]any{"title": "T", "audio_base64": b64WAV, "consent_ack": true, "source": "audio_ingest", "is_personal_device": true}, http.StatusForbidden},
		{"missing title", map[string]any{"title": "", "audio_base64": b64WAV, "consent_ack": true}, http.StatusBadRequest},
		{"bad base64", map[string]any{"title": "T", "audio_base64": "!!!", "consent_ack": true}, http.StatusBadRequest},
	} {
		r, b := k.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+spaceAlpha.Slug+"/meetings/transcribe", tc.body)
		if r.StatusCode != tc.want {
			t.Fatalf("transcribe gate %s: expected %d, got %d: %s", tc.name, tc.want, r.StatusCode, b)
		}
	}

	// Sync JSON transcribe
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+spaceAlpha.Slug+"/meetings/transcribe", map[string]any{
		"title":        "Sync JSON Call",
		"filename":     "call.wav",
		"audio_base64": "data:audio/wav;base64," + b64WAV,
		"consent_ack":  true,
	})
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), "Mock ASR transcribed line") {
		t.Fatalf("sync JSON transcribe failed: %d %s", resp.StatusCode, raw)
	}

	// Sync Multipart transcribe (with hotwords, consent_ack_at, audio field) + invalid consent_ack_at & missing file
	badTimeReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/spaces/"+spaceAlpha.Slug+"/meetings/transcribe", "file", "a.wav", wavBytes, map[string]string{
		"title": "Bad Time", "consent_ack_at": "invalid-date",
	})
	resp, _ = doRawAuth(t, k, alice, badTimeReq)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid consent_ack_at expected 400, got %d", resp.StatusCode)
	}
	noFileReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/spaces/"+spaceAlpha.Slug+"/meetings/transcribe", "", "", nil, map[string]string{"title": "No File"})
	resp, _ = doRawAuth(t, k, alice, noFileReq)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing multipart file expected 400, got %d", resp.StatusCode)
	}
	mpReq, _ := makeMultipartReq(t, http.MethodPost, k.BaseURL+"/api/v1/spaces/"+spaceAlpha.Slug+"/meetings/transcribe", "audio", "clip.wav", wavBytes, map[string]string{
		"title":          "Multipart Call",
		"consent_ack_at": "2026-06-01T08:00:00Z",
		"hotwords":       "FDBase, PG17",
		"auto_enhance":   "true",
	})
	resp, raw = doRawAuth(t, k, alice, mpReq)
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), "Multipart Call") {
		t.Fatalf("multipart transcribe failed: %d %s", resp.StatusCode, raw)
	}

	// Async JSON transcribe -> wait until ready
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+spaceAlpha.Slug+"/meetings/transcribe", map[string]any{
		"title":        "Async JSON Call",
		"audio_base64": b64WAV,
		"consent_ack":  true,
		"async":        true,
		"auto_enhance": true,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("async JSON transcribe failed: %d %s", resp.StatusCode, raw)
	}
	var asyncMtg modmeetings.Meeting
	_ = json.Unmarshal(raw, &asyncMtg)
	waitMeetingStatus(t, k, alice, asyncMtg.ID, modmeetings.StatusReady)

	// Unconfigured ASR on POST /transcribe -> graceful 201 audio_only
	mtgSvc.SetASRClient(nil)
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+spaceAlpha.Slug+"/meetings/transcribe", map[string]any{
		"title":        "Audio Only Fallback",
		"audio_base64": b64WAV,
		"consent_ack":  true,
	})
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), `"status":"audio_only"`) {
		t.Fatalf("audio_only transcribe expected 201 audio_only, got %d: %s", resp.StatusCode, raw)
	}

	// Failing ASR on POST asr/test & retry sync transcribe (502) & async transcribe (status=failed)
	mtgSvc.SetASRClient(&stubASRClient{fn: func(_ context.Context, _ modmeetings.TranscribeRequest) (*modmeetings.TranscribeResult, error) {
		return nil, modmeetings.ErrASRFailed
	}})
	resp, raw = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/meetings/asr/test", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"ok":false`) {
		t.Fatalf("failing asr/test expected ok:false, got %d %s", resp.StatusCode, raw)
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/transcribe", map[string]any{})
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("failing retry sync transcribe expected 502, got %d", resp.StatusCode)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+spaceAlpha.Slug+"/meetings/transcribe", map[string]any{
		"title":        "Async Fail Call",
		"audio_base64": b64WAV,
		"consent_ack":  true,
		"async":        true,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("async fail transcribe create failed: %d %s", resp.StatusCode, raw)
	}
	var asyncFailMtg modmeetings.Meeting
	_ = json.Unmarshal(raw, &asyncFailMtg)
	waitMeetingStatus(t, k, alice, asyncFailMtg.ID, modmeetings.StatusFailed)

	// 7. Burn_24h purge -> 410 Gone on audio stream AND retry transcribe!
	burnTime := time.Now().UTC().Add(-48 * time.Hour)
	burnMtg, err := mtgSvc.IngestTranscript(ctx, modmeetings.IngestInput{
		OrgID:           k.Org.ID,
		SpaceID:         spaceAlpha.ID,
		SpaceSlug:       spaceAlpha.Slug,
		Title:           "Ephemeral Burn Meeting",
		TranscriptRaw:   "[00:00:01] Alice: Secret.",
		Format:          modmeetings.FormatPlain,
		ConsentAck:      true,
		RetentionPolicy: modmeetings.RetentionBurn24h,
		Now:             &burnTime,
	})
	if err != nil {
		t.Fatalf("ingest burn meeting: %v", err)
	}
	if _, err := mtgSvc.PurgeExpiredRaw(ctx, time.Now().UTC()); err != nil {
		t.Fatalf("PurgeExpiredRaw: %v", err)
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/"+burnMtg.ID+"/audio", nil)
	if resp.StatusCode != http.StatusGone {
		t.Fatalf("GET purged audio expected 410, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+burnMtg.ID+"/transcribe", map[string]any{})
	if resp.StatusCode != http.StatusGone {
		t.Fatalf("retry purged transcribe expected 410, got %d", resp.StatusCode)
	}

	// 7b. Enterprise Voiceprint Policy (1A), Enroll/Delete, Claim, and Glossary HTTP routes.
	resp, raw = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/voiceprints/policy", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"policy":"disabled"`) {
		t.Fatalf("GET voiceprints/policy expected disabled, got %d %s", resp.StatusCode, raw)
	}
	// Non-admin member cannot change tenant policy -> 403
	resp, _ = k.AuthRequest(t, alice, http.MethodPut, "/api/v1/meetings/voiceprints/policy", map[string]any{"policy": "org_opt_in"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member PUT voiceprints/policy expected 403, got %d", resp.StatusCode)
	}
	// Enroll while disabled -> 403 MEETINGS_VOICEPRINT_FORBIDDEN
	vec192 := make([]float32, 192)
	vec192[0] = 1.0
	resp, raw = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/meetings/voiceprints", map[string]any{
		"display_name":   "Alice",
		"embedding_192d": vec192,
	})
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(raw), "MEETINGS_VOICEPRINT_FORBIDDEN") {
		t.Fatalf("POST voiceprints under disabled expected 403 MEETINGS_VOICEPRINT_FORBIDDEN, got %d %s", resp.StatusCode, raw)
	}
	// Owner switches policy to org_opt_in -> 200
	resp, raw = k.AuthRequest(t, k.Owner, http.MethodPut, "/api/v1/meetings/voiceprints/policy", map[string]any{"policy": "org_opt_in"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"policy":"org_opt_in"`) {
		t.Fatalf("owner PUT voiceprints/policy expected 200, got %d %s", resp.StatusCode, raw)
	}
	// Enroll -> 201, List -> 200, Delete -> 200 (hard delete)
	resp, raw = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/meetings/voiceprints", map[string]any{
		"display_name":   "Alice",
		"role":           "me",
		"embedding_192d": vec192,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST voiceprints expected 201, got %d %s", resp.StatusCode, raw)
	}
	var createdVP modmeetings.SpeakerVoiceprint
	_ = json.Unmarshal(raw, &createdVP)
	resp, raw = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/voiceprints", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), createdVP.ID) {
		t.Fatalf("GET voiceprints expected %s, got %d %s", createdVP.ID, resp.StatusCode, raw)
	}
	resp, _ = k.AuthRequest(t, k.Owner, http.MethodDelete, "/api/v1/meetings/voiceprints/"+createdVP.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE voiceprints expected 200, got %d", resp.StatusCode)
	}
	// Claim speaker on meeting -> 200
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/"+mtg.ID+"/speakers/claim", map[string]any{
		"speaker_id":      "Alice",
		"display_name":    "Alice Chen",
		"save_voiceprint": true,
		"embedding_192d":  vec192,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Alice Chen") {
		t.Fatalf("POST speakers/claim expected 200, got %d %s", resp.StatusCode, raw)
	}
	// Glossary create, list, evolve/apply + org-level RBAC + regex safety validation
	// Non-admin member cannot mutate org-level global glossary or approve org-level evolution -> 403
	resp, _ = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/glossary", map[string]any{
		"kind": "hotword",
		"term": "UnauthorizedGlobalTerm",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member org-level POST glossary expected 403, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/glossary/evolve/apply", map[string]any{
		"pairs": []map[string]any{{"wrong_text": "bad", "right_text": "good"}},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member org-level POST glossary/evolve/apply expected 403, got %d", resp.StatusCode)
	}
	// Owner can create org-level global glossary -> 201
	resp, raw = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/meetings/glossary", map[string]any{
		"kind":   "hotword",
		"term":   "OrgGlobalTerm",
		"weight": 4.0,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("owner org-level POST glossary expected 201, got %d %s", resp.StatusCode, raw)
	}
	// Malformed or overlong regex correction rule -> 400 INVALID_INPUT (prevents org-wide ASR DoS)
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/glossary", map[string]any{
		"space_slug":    spaceAlpha.Slug,
		"kind":          "correction",
		"wrong_pattern": "[unclosed",
		"right_text":    "fixed",
		"match_mode":    "regex",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid regex glossary term expected 400, got %d %s", resp.StatusCode, raw)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/glossary", map[string]any{
		"space_slug":    spaceAlpha.Slug,
		"kind":          "correction",
		"wrong_pattern": strings.Repeat("a", 257),
		"right_text":    "fixed",
		"match_mode":    "regex",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("overlong regex glossary term expected 400, got %d %s", resp.StatusCode, raw)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/glossary", map[string]any{
		"space_slug":    spaceAlpha.Slug,
		"kind":          "correction",
		"wrong_pattern": "声[闻文]治理",
		"right_text":    "声纹治理",
		"match_mode":    "regex",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("valid regex glossary term expected 201, got %d %s", resp.StatusCode, raw)
	}

	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/glossary", map[string]any{
		"space_slug": spaceAlpha.Slug,
		"kind":       "hotword",
		"term":       "FDBase",
		"weight":     3.0,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST glossary expected 201, got %d %s", resp.StatusCode, raw)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/glossary?space_slug="+spaceAlpha.Slug, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "FDBase") {
		t.Fatalf("GET glossary failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/meetings/glossary/evolve/apply", map[string]any{
		"space_slug": spaceAlpha.Slug,
		"pairs":      []map[string]any{{"wrong_text": "飞书底座", "right_text": "FDBase底座"}},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"applied_count":1`) {
		t.Fatalf("POST glossary/evolve/apply failed: %d %s", resp.StatusCode, raw)
	}

	// 7c. Plugin-only sync transcription (NO Whisper ASRClient configured, ONLY ext-local-asr wire v2 plugin):
	// POST /api/v1/spaces/{slug}/meetings/transcribe with async=false must succeed (201 ready), never 503.
	mtgSvc.SetASRClient(nil)
	mtgSvc.SetScopedFileTicketIssuer(stubRouteTicketIssuer{})
	mtgSvc.SetASRPluginClient(&stubRouteASRPlugin{
		slug: "ext-local-asr",
		fn: func(_ context.Context, req modmeetings.ASRPluginTranscribeRequest) (*modmeetings.ASRPluginTranscribeResult, error) {
			if !strings.HasPrefix(req.AudioTicketURL, "/api/v1/ext/vfs-stream/") {
				return nil, errors.New("missing scoped-ticket stream URL")
			}
			return &modmeetings.ASRPluginTranscribeResult{
				Text:        "Sync plugin transcribed utterance.",
				Language:    "en",
				DurationSec: 4.0,
				BackendMode: "mlx-coreml",
				Segments: []modmeetings.ASRPluginSegment{
					{SpeakerID: "SPEAKER_01", Speaker: "Alice", StartMS: 500, EndMS: 3500, Text: "Sync plugin transcribed utterance."},
				},
			}, nil
		},
	})
	resp, raw = k.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+spaceAlpha.Slug+"/meetings/transcribe", map[string]any{
		"title":        "Plugin Sync Call",
		"filename":     "plugin-sync.wav",
		"audio_base64": b64WAV,
		"consent_ack":  true,
		"async":        false,
	})
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), `"status":"ready"`) || !strings.Contains(string(raw), "Sync plugin transcribed utterance") {
		t.Fatalf("plugin-only sync transcribe expected 201 ready, got %d %s", resp.StatusCode, raw)
	}
	mtgSvc.SetASRPluginClient(nil)
	mtgSvc.SetScopedFileTicketIssuer(nil)

	// 8. Delete meeting -> 200, subsequent GET -> 404
	resp, _ = k.AuthRequest(t, alice, http.MethodDelete, "/api/v1/meetings/"+mtg.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE meeting expected 200, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, alice, http.MethodGet, "/api/v1/meetings/"+mtg.ID, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET deleted meeting expected 404, got %d", resp.StatusCode)
	}
}

func waitMeetingStatus(t *testing.T, k *testkernel.TestKernel, actor testkernel.TestActor, meetingID, wantStatus string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		resp, raw := k.AuthRequest(t, actor, http.MethodGet, "/api/v1/meetings/"+meetingID, nil)
		if resp.StatusCode == http.StatusOK {
			var m modmeetings.Meeting
			if err := json.Unmarshal(raw, &m); err == nil && m.Status == wantStatus {
				return
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for meeting %s to reach status %q", meetingID, wantStatus)
}
