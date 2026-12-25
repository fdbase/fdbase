package channels

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	corechannels "github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestChannelsHandler_NilServiceDegradedPaths(t *testing.T) {
	h := &Handler{}
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("Channels Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)

	// GET /api/v1/channels -> 200 empty items
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/channels", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
		t.Fatalf("GET /api/v1/channels nil svc: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// Mutations + Test + Raw WS/Webhook -> 503
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/channels", `{"kind":"official_builtin","driver":"feishu_larkws","transport":"builtin","slug":"feishu","name":"Feishu"}`},
		{http.MethodPatch, "/api/v1/channels/abc", `{"name":"Renamed"}`},
		{http.MethodPost, "/api/v1/channels/abc/test", ""},
		{http.MethodDelete, "/api/v1/channels/abc", ""},
		{http.MethodGet, "/api/v1/ext/channels/feishu/ws", ""},
		{http.MethodPost, "/api/v1/ext/channels/feishu/events", `{}`},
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

type apiTestInboundSink struct {
	mu      sync.Mutex
	inbound []corechannels.InboundRecordInput
}

func (s *apiTestInboundSink) RecordInbound(_ context.Context, in corechannels.InboundRecordInput) (corechannels.InboundRecordResult, error) {
	s.mu.Lock()
	s.inbound = append(s.inbound, in)
	s.mu.Unlock()
	return corechannels.InboundRecordResult{ConversationID: "conv-wh-1", MessageSeq: 1}, nil
}

func TestChannelsAPI_TestKernel_CRUD_RBAC_Webhook_AndReverseWS(t *testing.T) {
	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := corechannels.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("channels.Migrate: %v", err)
	}

	sink := &apiTestInboundSink{}
	store := corechannels.NewStore(tk.Pool, tk.Vault)
	svc := corechannels.NewService(corechannels.ServiceConfig{
		Store:       store,
		EventBus:    tk.EventBus,
		InboundSink: sink,
	})
	h.Auth = tk.Auth
	h.Channels = svc

	member := tk.CreateUser(t, "chanmember", "chanmember@testkernel.local", "MemberPass!2026", "member")

	// 1. RBAC: member cannot create channel -> 403
	resp, raw := tk.AuthRequest(t, member, http.MethodPost, "/api/v1/channels", map[string]any{
		"kind":      corechannels.KindExternalPlugin,
		"driver":    corechannels.DriverPlugin,
		"transport": corechannels.TransportWebhook,
		"slug":      "member-blocked",
		"name":      "Blocked",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member POST /api/v1/channels expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Owner: unofficial_bridge without risk_ack -> 400 RISK_ACK_REQUIRED
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/channels", map[string]any{
		"kind":       corechannels.KindExternalPlugin,
		"driver":     corechannels.DriverPlugin,
		"transport":  corechannels.TransportWebhook,
		"slug":       "unofficial-no-ack",
		"name":       "Unofficial",
		"risk_level": corechannels.RiskUnofficialBridge,
		"risk_ack":   false,
	})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(raw), "RISK_ACK_REQUIRED") {
		t.Fatalf("expected 400 RISK_ACK_REQUIRED, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Owner: create webhook channel -> 201 with masked secrets
	const whSecret = "whsec-api-test-secret-9999"
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/channels", map[string]any{
		"kind":                corechannels.KindExternalPlugin,
		"driver":              corechannels.DriverPlugin,
		"transport":           corechannels.TransportWebhook,
		"slug":                "api-hook",
		"name":                "API Hook",
		"plugin_endpoint_url": "https://plugin.example.com/hook",
		"credentials":         map[string]any{"api_key": "plain-secret-key"},
		"webhook_secret":      whSecret,
		"enabled":             true,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/channels expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var created corechannels.Channel
	if err := json.Unmarshal(raw, &created); err != nil {
		t.Fatalf("unmarshal created channel: %v", err)
	}
	if created.ID == "" || !created.HasCredentials || !created.HasWebhookSecret || strings.Contains(string(raw), "plain-secret-key") || strings.Contains(string(raw), whSecret) {
		t.Fatalf("created channel response invalid or leaked secret: %s", raw)
	}

	// Duplicate slug -> 409 CONFLICT
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/channels", map[string]any{
		"kind":      corechannels.KindExternalPlugin,
		"driver":    corechannels.DriverPlugin,
		"transport": corechannels.TransportWebhook,
		"slug":      "api-hook",
		"name":      "Dup",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate slug expected 409, got %d: %s", resp.StatusCode, raw)
	}

	// 4. List channels (member can read) -> 200
	resp, raw = tk.AuthRequest(t, member, http.MethodGet, "/api/v1/channels", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), created.ID) {
		t.Fatalf("GET /api/v1/channels expected 200 with created ID, got %d: %s", resp.StatusCode, raw)
	}

	// 5. Test channel: member -> 403, owner -> 200 ready
	resp, _ = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/channels/"+created.ID+"/test", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member POST /test expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/channels/"+created.ID+"/test", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"status":"ready"`) {
		t.Fatalf("owner POST /test expected 200 ready, got %d: %s", resp.StatusCode, raw)
	}

	// 6. Update channel: member -> 403, owner -> 200
	resp, _ = tk.AuthRequest(t, member, http.MethodPatch, "/api/v1/channels/"+created.ID, map[string]any{"name": "Nope"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member PATCH expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/channels/"+created.ID, map[string]any{
		"name":              "API Hook v2",
		"clear_credentials": true,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"API Hook v2"`) || !strings.Contains(string(raw), `"has_credentials":false`) {
		t.Fatalf("owner PATCH expected 200 updated, got %d: %s", resp.StatusCode, raw)
	}
	// Missing ID -> 404
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/channels/00000000-0000-0000-0000-000000000001", map[string]any{"name": "Ghost"})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("PATCH missing expected 404, got %d", resp.StatusCode)
	}

	// 7. Mode B HMAC Webhook: bad sig rejected, valid signed event accepted & routed to InboundSink
	evPayload := []byte(`{"delivery_id":"dlv-api-1","type":"inbound_message","external_thread_key":"th-1","sender_handle":"u1","content_markdown":"hello webhook"}`)
	ts := fmt.Sprintf("%d", time.Now().UTC().Unix())

	badResp, _ := tk.DoRequest(t, http.MethodPost, "/api/v1/ext/channels/api-hook/events", nil, "", map[string]string{
		imcard.HeaderTimestamp:  ts,
		imcard.HeaderSignature:  "sha256=deadbeef",
		imcard.HeaderDeliveryID: "dlv-api-bad",
	}, json.RawMessage(evPayload))
	if badResp.StatusCode < 400 {
		t.Fatalf("expected bad HMAC signature to be rejected, got %d", badResp.StatusCode)
	}

	sig := imcard.SignWebhook(whSecret, ts, evPayload)
	okResp, okRaw := tk.DoRequest(t, http.MethodPost, "/api/v1/ext/channels/api-hook/events", nil, "", map[string]string{
		imcard.HeaderTimestamp:  ts,
		imcard.HeaderSignature:  sig,
		imcard.HeaderDeliveryID: "dlv-api-1",
	}, json.RawMessage(evPayload))
	if okResp.StatusCode != http.StatusOK || !strings.Contains(string(okRaw), `"ok":true`) {
		t.Fatalf("valid HMAC webhook expected 200 ok, got %d: %s", okResp.StatusCode, okRaw)
	}
	// Retired legacy /api/v1/channels/plugins/* path aliases must return 404.
	if legacyEventsResp, _ := tk.DoRequest(t, http.MethodPost, "/api/v1/channels/plugins/api-hook/events", nil, "", map[string]string{
		imcard.HeaderTimestamp:  ts,
		imcard.HeaderSignature:  sig,
		imcard.HeaderDeliveryID: "dlv-api-legacy",
	}, json.RawMessage(evPayload)); legacyEventsResp.StatusCode != http.StatusNotFound {
		t.Fatalf("retired legacy POST /api/v1/channels/plugins/{slug}/events expected 404, got %d", legacyEventsResp.StatusCode)
	}
	if legacyWSResp, _ := tk.DoRequest(t, http.MethodGet, "/api/v1/channels/plugins/api-hook/ws", nil, "", nil, nil); legacyWSResp.StatusCode != http.StatusNotFound {
		t.Fatalf("retired legacy GET /api/v1/channels/plugins/{slug}/ws expected 404, got %d", legacyWSResp.StatusCode)
	}
	sink.mu.Lock()
	gotIn := len(sink.inbound)
	sink.mu.Unlock()
	if gotIn != 1 {
		t.Fatalf("expected 1 inbound message routed from webhook, got %d", gotIn)
	}

	// 8. Mode A Reverse WebSocket channel: connect over live TestKernel server, verify connected=true
	const wsSecret = "ws-bearer-secret-42"
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/channels", map[string]any{
		"kind":           corechannels.KindExternalPlugin,
		"driver":         corechannels.DriverPlugin,
		"transport":      corechannels.TransportReverseWS,
		"slug":           "api-ws-sidecar",
		"name":           "API WS Sidecar",
		"webhook_secret": wsSecret,
		"enabled":        true,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create ws channel expected 201, got %d: %s", resp.StatusCode, raw)
	}
	wsURL := strings.Replace(tk.BaseURL, "http://", "ws://", 1) + "/api/v1/ext/channels/api-ws-sidecar/ws"

	// Unauthorized WS dial fails
	if c, _, err := websocket.Dial(ctx, wsURL, nil); err == nil {
		_ = c.Close(websocket.StatusNormalClosure, "")
		t.Fatalf("expected unauthorized WS dial to fail")
	}

	// Authorized WS dial succeeds & registers as connected
	wsCtx, wsCancel := context.WithTimeout(ctx, 5*time.Second)
	defer wsCancel()
	conn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + wsSecret}},
	})
	if err != nil {
		t.Fatalf("authorized WS dial failed: %v", err)
	}
	// Perform plugin.hello handshake if expected, or wait briefly for hub registration
	_ = wsjson.Write(wsCtx, conn, map[string]any{
		"jsonrpc": "2.0",
		"id":      "h1",
		"method":  "plugin.hello",
		"params": map[string]any{
			"slug":    "api-ws-sidecar",
			"version": "1.0.0",
		},
	})
	deadline := time.Now().Add(2 * time.Second)
	connected := false
	for time.Now().Before(deadline) {
		if svc.Hub().IsConnected("api-ws-sidecar") {
			connected = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !connected {
		t.Fatalf("expected ReverseWSHub to report api-ws-sidecar connected")
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/channels", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"connected":true`) {
		t.Fatalf("expected GET /api/v1/channels to report connected=true, got %d: %s", resp.StatusCode, raw)
	}
	_ = conn.Close(websocket.StatusNormalClosure, "done")

	// 9. Delete channel: member -> 403, owner -> 200, second delete -> 404
	resp, _ = tk.AuthRequest(t, member, http.MethodDelete, "/api/v1/channels/"+created.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member DELETE expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/channels/"+created.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), created.ID) {
		t.Fatalf("owner DELETE expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/channels/"+created.ID, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second DELETE expected 404, got %d", resp.StatusCode)
	}
}
