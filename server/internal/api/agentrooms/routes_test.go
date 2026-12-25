package agentrooms

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	coreconv "github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestAgentRoomsErrorMappings_AndDefaultEngine(t *testing.T) {
	cases := []struct {
		err      error
		wantCode int
	}{
		{modagentrooms.ErrExternalAgentBlocked, http.StatusForbidden},
		{modagentrooms.ErrNotFound, http.StatusNotFound},
		{modagentrooms.ErrConflict, http.StatusConflict},
		{modagentrooms.ErrRoomStopped, http.StatusConflict},
		{modagentrooms.ErrLoopCircuitTripped, http.StatusTooManyRequests},
		{modagentrooms.ErrBudgetExceeded, http.StatusTooManyRequests},
		{modagentrooms.ErrImportTooLarge, http.StatusRequestEntityTooLarge},
		{modagentrooms.ErrInvalidInput, http.StatusBadRequest},
		{modagentrooms.ErrUnsupportedFormat, http.StatusBadRequest},
	}
	for _, tc := range cases {
		wrapped := fmt.Errorf("wrap: %w", tc.err)
		statusErr, ok := httpx.MapErr(wrapped).(huma.StatusError)
		if !ok || statusErr.GetStatus() != tc.wantCode {
			t.Fatalf("MapErr(%v) expected HTTP %d, got %v", tc.err, tc.wantCode, statusErr)
		}
	}

	if defaultAgentEngine(modagentrooms.AgentKindExternalACP, "") != modagentrooms.EngineACPCodex ||
		defaultAgentEngine(modagentrooms.AgentKindExternalMCP, "") != modagentrooms.EngineMCP ||
		defaultAgentEngine(modagentrooms.AgentKindWebhookBot, "") != modagentrooms.EngineWebhook ||
		defaultAgentEngine(modagentrooms.AgentKindInternal, "") != modagentrooms.EnginePi ||
		defaultAgentEngine(modagentrooms.AgentKindInternal, "custom") != "custom" {
		t.Fatalf("defaultAgentEngine mismatch")
	}
}

func TestAgentRoomsHandler_NilServiceDegradedPaths(t *testing.T) {
	h := &Handler{}
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("AgentRooms Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/agent-profiles", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
		t.Fatalf("GET /api/v1/agent-profiles nil svc: code=%d body=%s", rec.Code, rec.Body.String())
	}

	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/agent-profiles", `{"slug":"a","name":"A","kind":"internal"}`},
		{http.MethodPatch, "/api/v1/agent-profiles/abc", `{"name":"B"}`},
		{http.MethodDelete, "/api/v1/agent-profiles/abc", ""},
		{http.MethodPost, "/api/v1/conversations/abc/promote-kb", `{"seq":1}`},
		{http.MethodPost, "/api/v1/conversations/abc/room-turn", `{"content":"hi"}`},
		{http.MethodPost, "/api/v1/conversations/abc/room-stop", ""},
		{http.MethodPost, "/api/v1/spaces/demo/conversations/import", `{"format":"whatsapp_txt","raw_text":"x"}`},
	} {
		var req *http.Request
		if tc.body != "" {
			req = httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
		} else {
			req = httptest.NewRequest(tc.method, tc.path, nil)
		}
		rec = httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil svc expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestAgentRoomsAPI_TestKernel_Profiles_RoomTurn_PromoteKB_Import_AndACL(t *testing.T) {
	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := coreconv.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}
	if err := modagentrooms.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("agentrooms.Migrate: %v", err)
	}

	convSvc := coreconv.NewService(coreconv.NewPGStore(tk.Pool), coreconv.NewHub(1<<20), nil, nil)
	arSvc := modagentrooms.NewService(
		tk.Pool,
		modagentrooms.WithConversationRoomBridge(coreconv.NewPGRoomBridge(tk.Pool)),
		modagentrooms.WithEventBus(tk.EventBus),
	)
	arSvc.SetKBChunkIndexer(modagentrooms.KBChunkIndexerFunc(func(_ context.Context, in modagentrooms.KBChunkInput) (string, error) {
		return "chunk-" + in.SourceURI, nil
	}))

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.AgentRooms = arSvc
	h.Conversations = apibridge.NewRoomConversations(convSvc)

	// Spaces & actors: owner, writer (member granted write), outsider (member with zero grants)
	sp := tk.CreateSpace(t, "rooms-api", "Rooms API Space")
	localSp := tk.CreateSpace(t, "rooms-local", "Rooms Local Space", testkernel.WithSpaceModelPolicy(modagentrooms.SpaceModelPolicyLocalOnly))
	writer := tk.CreateUser(t, "roomwriter", "roomwriter@testkernel.local", "WriterPass!2026", "member")
	outsider := tk.CreateUser(t, "roomoutsider", "roomoutsider@testkernel.local", "OutsiderPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, writer.User.ID, "write")

	// 1. Agent Profile CRUD + Space ACL 403 + local_only 403
	// Outsider cannot create or list profiles for sp
	resp, _ := tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/agent-profiles", map[string]any{
		"space_slug": sp.Slug, "slug": "nope", "name": "Nope", "kind": "internal",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST agent-profile expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/agent-profiles?space_slug="+sp.Slug, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET agent-profiles by space_slug expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/agent-profiles?space_id="+sp.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET agent-profiles by space_id expected 403, got %d", resp.StatusCode)
	}

	// local_only blocks external_acp -> 403
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/agent-profiles", map[string]any{
		"space_slug": localSp.Slug, "slug": "blocked-ext", "name": "Blocked Ext", "kind": modagentrooms.AgentKindExternalACP,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("local_only external_acp expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// Writer creates two profiles in sp (researcher + moderator)
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent-profiles", map[string]any{
		"space_slug": sp.Slug,
		"slug":       "analyst",
		"name":       "Analyst",
		"kind":       modagentrooms.AgentKindInternal,
		"persona_md": "Analyze facts carefully.",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("writer POST analyst expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var pAnalyst modagentrooms.AgentProfile
	_ = json.Unmarshal(raw, &pAnalyst)

	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent-profiles", map[string]any{
		"space_id":     sp.ID,
		"slug":         "synth",
		"name":         "Synthesizer",
		"kind":         modagentrooms.AgentKindInternal,
		"capabilities": map[string]any{"role": "moderator"},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("writer POST synth expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var pSynth modagentrooms.AgentProfile
	_ = json.Unmarshal(raw, &pSynth)

	// Owner creates an org-wide profile; writer cannot PATCH or DELETE org-wide profile -> 403
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/agent-profiles", map[string]any{
		"slug": "org-helper",
		"name": "Org Helper",
		"kind": modagentrooms.AgentKindInternal,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("owner POST org-wide expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var pOrg modagentrooms.AgentProfile
	_ = json.Unmarshal(raw, &pOrg)

	resp, _ = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/agent-profiles/"+pOrg.ID, map[string]any{"name": "Hijack"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member PATCH org-wide profile expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodDelete, "/api/v1/agent-profiles/"+pOrg.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member DELETE org-wide profile expected 403, got %d", resp.StatusCode)
	}

	// Outsider cannot PATCH or DELETE space-scoped profile -> 403
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPatch, "/api/v1/agent-profiles/"+pAnalyst.ID, map[string]any{"name": "Nope"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider PATCH space profile expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodDelete, "/api/v1/agent-profiles/"+pAnalyst.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider DELETE space profile expected 403, got %d", resp.StatusCode)
	}

	// Writer PATCH space profile -> 200, GET list -> 200
	resp, raw = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/agent-profiles/"+pAnalyst.ID, map[string]any{"name": "Senior Analyst"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"Senior Analyst"`) {
		t.Fatalf("writer PATCH space profile expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/agent-profiles?space_slug="+sp.Slug+"&kind=internal&status=active", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), pAnalyst.ID) || !strings.Contains(string(raw), pOrg.ID) {
		t.Fatalf("writer GET list expected 200 with space+org profiles, got %d: %s", resp.StatusCode, raw)
	}

	// Owner DELETE org-wide profile -> 200, second delete -> 404
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/agent-profiles/"+pOrg.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), pOrg.ID) {
		t.Fatalf("owner DELETE org-wide expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/agent-profiles/"+pOrg.ID, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second DELETE expected 404, got %d", resp.StatusCode)
	}

	// 2. Create a conversation in sp for room-turn, room-stop, promote-kb
	conv, err := convSvc.CreateConversation(ctx, coreconv.CreateConversationInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Kind:    coreconv.KindGroup,
		Mode:    modagentrooms.ModeParallelSynthesis,
		Title:   "Architecture Review",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	// Promote-kb on empty conversation with no seq -> 400
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/promote-kb", map[string]any{})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("promote-kb empty conv expected 400, got %d: %s", resp.StatusCode, raw)
	}

	// Outsider blocked on room-turn, room-stop, promote-kb -> 403
	for _, ep := range []struct {
		path string
		body map[string]any
	}{
		{"/api/v1/conversations/" + conv.ID + "/room-turn", map[string]any{"content": "hello"}},
		{"/api/v1/conversations/" + conv.ID + "/room-stop", nil},
		{"/api/v1/conversations/" + conv.ID + "/promote-kb", map[string]any{"seq": 1}},
	} {
		resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, ep.path, ep.body)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("outsider POST %s expected 403, got %d", ep.path, resp.StatusCode)
		}
	}

	// Writer executes parallel_synthesis room-turn -> 200 with synthesis, replies, messages, summary!
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/room-turn", map[string]any{
		"content":      "Should we use event sourcing?",
		"mode":         modagentrooms.ModeParallelSynthesis,
		"moderator_id": pSynth.ID,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer POST room-turn expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var turnOut struct {
		ConversationID string `json:"conversation_id"`
		Mode           string `json:"mode"`
		Summary        string `json:"summary"`
		Replies        []any  `json:"replies"`
		Messages       []any  `json:"messages"`
		LastSeq        int64  `json:"last_seq"`
	}
	if err := json.Unmarshal(raw, &turnOut); err != nil {
		t.Fatalf("decode room-turn output: %v", err)
	}
	if turnOut.ConversationID != conv.ID || turnOut.Mode != modagentrooms.ModeParallelSynthesis || turnOut.Summary == "" || len(turnOut.Replies) == 0 || turnOut.LastSeq < 2 {
		t.Fatalf("unexpected room-turn output: %+v raw=%s", turnOut, raw)
	}

	// Writer triggers room-stop -> 200
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/room-stop", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"all_stopped":true`) {
		t.Fatalf("writer POST room-stop expected 200 all_stopped, got %d: %s", resp.StatusCode, raw)
	}

	// Writer promotes latest message (omitted seq) AND explicit seqs -> 200
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/promote-kb", map[string]any{})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"count":1`) {
		t.Fatalf("promote-kb default latest expected 200 count=1, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/promote-kb", map[string]any{
		"seq":  1,
		"seqs": []int64{2},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"count":2`) {
		t.Fatalf("promote-kb explicit seq+seqs expected 200 count=2, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Import conversation history into space: outsider 403, writer 201 + idempotent deduplication!
	waRaw := "01/02/2026, 10:00 - Alice: Hello team\n01/02/2026, 10:01 - Bob: Ready for launch!\n"
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/conversations/import", map[string]any{
		"format":   modagentrooms.FormatWhatsAppTXT,
		"raw_text": waRaw,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST import expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/conversations/import", map[string]any{
		"format":              modagentrooms.FormatWhatsAppTXT,
		"title":               "Launch Thread",
		"external_thread_key": "wa:launch-1",
		"raw_text":            waRaw,
	})
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), `"imported_count":2`) {
		t.Fatalf("writer POST import expected 201 imported_count=2, got %d: %s", resp.StatusCode, raw)
	}
	// Re-import identical payload -> deduplicated_count == 2, imported_count == 0
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/conversations/import", map[string]any{
		"format":              modagentrooms.FormatWhatsAppTXT,
		"title":               "Launch Thread",
		"external_thread_key": "wa:launch-1",
		"raw_text":            waRaw,
	})
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), `"deduplicated_count":2`) {
		t.Fatalf("writer re-import expected 201 deduplicated_count=2, got %d: %s", resp.StatusCode, raw)
	}
	// Unsupported format -> 400
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/conversations/import", map[string]any{
		"format":   "invalid_format",
		"raw_text": "hi",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unsupported format expected 400, got %d", resp.StatusCode)
	}
	// Unknown space -> 404
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/no-such-space/conversations/import", map[string]any{
		"format":   modagentrooms.FormatWhatsAppTXT,
		"raw_text": waRaw,
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown space import expected 404, got %d", resp.StatusCode)
	}
}
