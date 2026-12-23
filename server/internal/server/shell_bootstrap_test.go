package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"

	apiext "github.com/realchendahuang/fdbase/server/internal/api/extensions"
	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestShellBootstrap_UIManifest_WireV2_AndWSPathFixes(t *testing.T) {
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(context.Background()) }()

	// Register a dynamic UI slot via Cordis Scope to verify ui-manifest and ETag caching.
	slotScope := c.RootScope().Fork("plugin:demo-ui", extsdk.ScopeLevelHost)
	slotScope.RegisterUISlot(extsdk.UISlotContribution{
		ID:         "demo-panel",
		PluginSlug: "demo-ui",
		Slot:       extsdk.UISlotSpaceRightPanel,
		Title:      map[string]string{"en": "Demo Panel", "zh-CN": "演示面板"},
		Order:      10,
	})

	wireHub := extwire.NewHub(extwire.HubOptions{})
	defer func() { _ = wireHub.Close() }()

	reg := registry.New()

	handler, _ := server.NewTestRouter(server.TestDeps{
		Config:          config.Config{Profile: config.ProfileWorkspace},
		ExtRegistry:     reg,
		Container:       c,
		WireHub:         wireHub,
		HasPGVector:     false,
		RefineryEnabled: false,
	})

	// 1. GET /api/v1/extensions/ui-manifest -> 200 with ETag + dynamic slot + pgvector=false + 304 on If-None-Match.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("ui-manifest expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	etag := rec.Header().Get("ETag")
	if etag == "" {
		t.Fatalf("expected ETag header on ui-manifest")
	}
	var manifest httpx.UIManifestPayload
	if err := json.Unmarshal(rec.Body.Bytes(), &manifest); err != nil {
		t.Fatalf("decode ui-manifest: %v", err)
	}
	if manifest.Profile != config.ProfileWorkspace {
		t.Fatalf("expected profile=workspace, got %q", manifest.Profile)
	}
	if manifest.Capabilities["pgvector"] || manifest.Capabilities["refinery"] || !manifest.Capabilities["fts"] {
		t.Fatalf("unexpected capabilities for pure PG17 workspace: %+v", manifest.Capabilities)
	}
	if len(manifest.Slots) != 1 || manifest.Slots[0].ID != "demo-panel" {
		t.Fatalf("expected 1 dynamic Cordis slot (demo-panel), got %+v", manifest.Slots)
	}

	condReq := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	condReq.Header.Set("If-None-Match", etag)
	condRec := httptest.NewRecorder()
	handler.ServeHTTP(condRec, condReq)
	if condRec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified for matching ETag, got %d", condRec.Code)
	}

	// 2. GET /api/v1/shell/bootstrap -> 1 RTT aggregated payload + 304 on If-None-Match.
	bReq := httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil)
	bRec := httptest.NewRecorder()
	handler.ServeHTTP(bRec, bReq)
	if bRec.Code != http.StatusOK {
		t.Fatalf("shell/bootstrap expected 200, got %d: %s", bRec.Code, bRec.Body.String())
	}
	var boot server.ShellBootstrapResponse
	if err := json.Unmarshal(bRec.Body.Bytes(), &boot); err != nil {
		t.Fatalf("decode shell/bootstrap: %v", err)
	}
	if boot.Profile != config.ProfileWorkspace || !boot.Setup.Initialized || boot.Brand.BrandName == "" {
		t.Fatalf("unexpected shell/bootstrap payload: %+v", boot)
	}
	if len(boot.UIManifest.Slots) != 1 || boot.UIManifest.Slots[0].ID != "demo-panel" {
		t.Fatalf("expected embedded ui_manifest with demo-panel, got %+v", boot.UIManifest)
	}
	bETag := bRec.Header().Get("ETag")
	bCondReq := httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil)
	bCondReq.Header.Set("If-None-Match", bETag)
	bCondRec := httptest.NewRecorder()
	handler.ServeHTTP(bCondRec, bCondReq)
	if bCondRec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified on shell/bootstrap, got %d", bCondRec.Code)
	}

	// 3. Verify ALL 7 official channel catalog manifests + scaffold use unified /api/v1/ext/channels/{slug}/ws (zero legacy /channels/plugins/ paths).
	catReq := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/catalog", nil)
	catRec := httptest.NewRecorder()
	handler.ServeHTTP(catRec, catReq)
	if catRec.Code != http.StatusOK {
		t.Fatalf("catalog expected 200, got %d", catRec.Code)
	}
	if strings.Contains(catRec.Body.String(), "/api/v1/channels/plugins/") {
		t.Fatalf("legacy WS path /api/v1/channels/plugins/ still present in /api/v1/extensions/catalog!")
	}
	var catOut struct {
		Channels []apiext.ExtensionCatalogItem `json:"channels"`
	}
	if err := json.Unmarshal(catRec.Body.Bytes(), &catOut); err != nil {
		t.Fatalf("decode catalog: %v", err)
	}
	if len(catOut.Channels) != 7 {
		t.Fatalf("expected 7 official channel plugins, got %d", len(catOut.Channels))
	}

	scafReq := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/scaffold", strings.NewReader(`{"template":"channel_sidecar","slug":"channel-test"}`))
	scafReq.Header.Set("Content-Type", "application/json")
	scafRec := httptest.NewRecorder()
	handler.ServeHTTP(scafRec, scafReq)
	if scafRec.Code != http.StatusOK {
		t.Fatalf("scaffold expected 200, got %d: %s", scafRec.Code, scafRec.Body.String())
	}
	if !strings.Contains(scafRec.Body.String(), "/api/v1/ext/channels/channel-test/ws") || strings.Contains(scafRec.Body.String(), "/api/v1/channels/plugins/") {
		t.Fatalf("scaffold produced wrong WS endpoint: %s", scafRec.Body.String())
	}

	// 4. Live ext/wire v2 WebSocket handshake on /api/v1/ext/wire/ws.
	ts := httptest.NewServer(handler)
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ext/wire/ws"
	dialCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	peer, err := extwire.DialWS(dialCtx, wsURL, "", extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("DialWS /api/v1/ext/wire/ws failed: %v", err)
	}
	defer func() { _ = peer.Close() }()

	regParams, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug: "ext-wire-smoke",
		Version:    "1.0.0",
		Transport:  string(extsdk.TransportReverseWS),
	})
	rawRes, _, err := peer.Call(dialCtx, extwire.MethodPluginRegister, regParams)
	if err != nil {
		t.Fatalf("wire v2 plugin.register failed: %v", err)
	}
	var regRes extwire.RegisterResult
	if err := json.Unmarshal(rawRes, &regRes); err != nil || !regRes.Accepted || regRes.PluginSlug != "ext-wire-smoke" {
		t.Fatalf("unexpected plugin.register response: %s (err=%v)", string(rawRes), err)
	}

	// 4b. Client-initiated plugin.health heartbeat over /api/v1/ext/wire/ws.
	rawHB, _, err := peer.Call(dialCtx, extwire.MethodPluginHealth, json.RawMessage(`{"state":"ready","message":"alive"}`))
	if err != nil {
		t.Fatalf("wire v2 plugin.health heartbeat failed: %v", err)
	}
	var hbAck extwire.HealthAckResult
	if err := json.Unmarshal(rawHB, &hbAck); err != nil || !hbAck.OK || hbAck.ReceivedAt.IsZero() {
		t.Fatalf("unexpected plugin.health ack: %s (err=%v)", string(rawHB), err)
	}
	if st, ok := wireHub.LastReportedHealth("ext-wire-smoke"); !ok || !st.Healthy || st.State != "ready" {
		t.Fatalf("expected wireHub to record LastReportedHealth, got ok=%v st=%+v", ok, st)
	}

	// 5. GET /api/v1/approvals/count returns 200 with count fields.
	cntReq := httptest.NewRequest(http.MethodGet, "/api/v1/approvals/count?status=pending", nil)
	cntRec := httptest.NewRecorder()
	handler.ServeHTTP(cntRec, cntReq)
	if cntRec.Code != http.StatusOK || !strings.Contains(cntRec.Body.String(), `"count":0`) {
		t.Fatalf("approvals/count expected 200 with count:0, got %d: %s", cntRec.Code, cntRec.Body.String())
	}
}

func TestRouter_ServerErrorLogger_CapturesHuma500(t *testing.T) {
	handler, api := server.NewRouter(server.ShellConfig{
		Config: config.Config{Profile: config.ProfileMinimal},
	})
	huma.Register(api, huma.Operation{
		OperationID: "test-trigger-500",
		Method:      http.MethodGet,
		Path:        "/api/v1/test/trigger-500",
	}, func(_ context.Context, _ *struct{}) (*struct{}, error) {
		return nil, httpx.MapErr(errors.New(`ERROR: column "external_message_id" does not exist (SQLSTATE 42703)`))
	})

	var logBuf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelError})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	req := httptest.NewRequest(http.MethodGet, "/api/v1/test/trigger-500?secret=do_not_log", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	req.Header.Set("Authorization", "Bearer do_not_log_token")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500, got %d", rec.Code)
	}
	logged := logBuf.String()
	for _, want := range []string{
		`"msg":"http server error"`,
		`"method":"GET"`,
		`"path":"/api/v1/test/trigger-500"`,
		`"status":500`,
		`SQLSTATE 42703`,
	} {
		if !strings.Contains(logged, want) {
			t.Fatalf("expected 5xx slog entry to contain %s, got:\n%s", want, logged)
		}
	}
	if strings.Contains(logged, "do_not_log") {
		t.Fatalf("5xx slog entry leaked sensitive query/header data:\n%s", logged)
	}
}
