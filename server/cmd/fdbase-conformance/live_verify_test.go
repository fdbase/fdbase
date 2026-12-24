package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newMockLiveVerifyHost(t *testing.T, validToken string, planRejectStatus int) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/api/v1/readyz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","ready":true}`))
	})
	mux.HandleFunc("/metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		_, _ = w.Write([]byte("# HELP fdbase_up Host up\n# TYPE fdbase_up gauge\nfdbase_up 1\n"))
	})
	mux.HandleFunc("/openapi.json", func(w http.ResponseWriter, _ *http.Request) {
		paths := make(map[string]any, len(requiredOpenAPIPaths))
		for _, p := range requiredOpenAPIPaths {
			paths[p] = map[string]any{"get": map[string]any{"responses": map[string]any{"200": map[string]any{"description": "OK"}}}}
		}
		doc := map[string]any{
			"openapi": "3.1.0",
			"info":    map[string]any{"title": "FDBase", "version": "0.3.0"},
			"components": map[string]any{
				"securitySchemes": map[string]any{
					"bearerAuth": map[string]any{"type": "http", "scheme": "bearer"},
				},
			},
			"paths": paths,
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(doc)
	})
	mux.HandleFunc("/api/v1/brand", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"brandName":"FDBase","brandNameZh":"FDBase","tagline":"AI Workspace","primaryColor":"#111111","defaultLocale":"en","palette":{"accentColor":"#111111"},"designSystem":{"name":"Tone UI","version":"1.3"},"locales":{"en":{"brandName":"FDBase","tagline":"AI Workspace"},"zh-CN":{"brandName":"FDBase","tagline":"AI 工作空间"}}}`))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<!doctype html><html><head><script>window.__FDBASE_BRAND__={"brandName":"FDBase"};</script></head><body></body></html>`))
	})
	mux.HandleFunc("/api/v1/setup/status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"initialized":true,"auth_enabled":true,"mode":"enterprise","base_currency":"USD","default_locale":"en","default_timezone":"UTC","brand":{"brandName":"FDBase"}}`))
	})
	mux.HandleFunc("/api/v1/auth/me", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+validToken {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"user":{"id":"u1","role":"owner"}}`))
	})
	mux.HandleFunc("/api/v1/extensions", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[]}`))
	})
	mux.HandleFunc("/api/v1/extensions/ui-manifest", func(w http.ResponseWriter, r *http.Request) {
		etag := `"sha256:0123456789abcdef0123456789abcdef"`
		w.Header().Set("ETag", etag)
		if r.Header.Get("If-None-Match") == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"profile":"enterprise","etag":"\"sha256:0123456789abcdef0123456789abcdef\"","capabilities":{"fts":true},"extensions":[],"slots":[{"id":"fitout.demo.board","slot":"view.route","meta":{"tone_ir":{"schema_version":"tone.blocks/v1","id":"demo-board","title":"Demo","root":{"id":"p1","type":"AppPage"}}}}]}`))
	})
	mux.HandleFunc("/api/v1/shell/bootstrap", func(w http.ResponseWriter, r *http.Request) {
		etag := `"sha256:fedcba9876543210fedcba9876543210"`
		w.Header().Set("ETag", etag)
		if r.Header.Get("If-None-Match") == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"profile":"enterprise","ui_manifest":{"profile":"enterprise","slots":[]}}`))
	})
	mux.HandleFunc("/api/v1/ext/wire/ws", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	})
	mux.HandleFunc("/api/v1/ext/wire/stream", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	})
	mux.HandleFunc("/api/v1/mcp", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+validToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		var rpcReq struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&rpcReq)
		w.Header().Set("Mcp-Session-Id", "mcp-live-verify-001")
		switch rpcReq.Method {
		case "initialize":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","serverInfo":{"name":"fdbase-mock"}}}`))
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"list_spaces\"}]}}\n\n"))
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	})
	mux.HandleFunc("/api/v1/resources/resolve", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+validToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		uri := r.URL.Query().Get("uri")
		if !strings.HasPrefix(uri, "fdb://") {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid fdb:// uri"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"uri":"` + uri + `","found":false,"kind":"file"}`))
	})
	mux.HandleFunc("/api/v1/extensions/fitouts/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+validToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/effective") {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"forbidden space"}`))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/plan") {
			if planRejectStatus > 0 {
				w.WriteHeader(planRejectStatus)
				_, _ = w.Write([]byte(`{"code":"FITOUT_INCOMPATIBLE","message":"missing required capabilities [ext-workflows]"}`))
				return
			}
			var body struct {
				Version              string   `json:"version"`
				RequiresCoreVersion  string   `json:"requires_core_version"`
				RequiredCapabilities []string `json:"required_capabilities"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"slug":                         "sales-crm-starter",
				"action":                       "install",
				"to_version":                   body.Version,
				"added_keys":                   []string{"default_currency"},
				"updated_keys":                 []string{},
				"conflicting_tenant_overrides": []string{},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	})
	return httptest.NewServer(mux)
}

func TestHostConformance_LiveVerifyPassAndFailWithoutToken(t *testing.T) {
	const tok = "fdb_test_live_verify_owner_token"
	srv := newMockLiveVerifyHost(t, tok, 0)
	defer srv.Close()

	// 1. --live-verify with valid token passes all standard + live checks (including SSE MCP tools/list!).
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{
		"host", "--url", srv.URL, "--token", tok, "--live-verify", "--json",
	}, cliEnv{stdout: &stdout, stderr: &stderr, httpClient: srv.Client()})
	if code != exitPass {
		t.Fatalf("expected exitPass for host --live-verify, got %d\nSTDOUT:\n%s\nSTDERR:\n%s", code, stdout.String(), stderr.String())
	}
	var rep Report
	if err := json.Unmarshal(stdout.Bytes(), &rep); err != nil {
		t.Fatalf("decode host live-verify JSON: %v", err)
	}
	if !rep.Passed {
		t.Fatalf("expected passed=true, got %+v", rep)
	}
	seen := map[string]bool{}
	for _, c := range rep.Checks {
		seen[c.ID] = c.Status == StatusPass
	}
	for _, wantID := range []string{"live.ui_manifest_auth", "live.mcp_protocol", "live.resources_resolve", "live.auth_negative_isolation"} {
		if !seen[wantID] {
			t.Fatalf("expected live check %q to pass, got checks=%+v", wantID, rep.Checks)
		}
	}

	// 2. --live-verify without --token / --cookie MUST fail closed.
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{
		"host", "--url", srv.URL, "--live-verify", "--json",
	}, cliEnv{stdout: &stdout, stderr: &stderr, httpClient: srv.Client()})
	if code != exitFail {
		t.Fatalf("expected exitFail when --live-verify has no credentials, got %d", code)
	}
}

func TestFitoutConformance_LiveVerifyPlanPassAndFailClosed(t *testing.T) {
	const tok = "fdb_test_fitout_live_token"
	packDir, err := filepath.Abs(filepath.Join("..", "..", "..", "plugins", "packs", "sales-crm-starter"))
	if err != nil {
		t.Fatalf("resolve pack dir: %v", err)
	}
	if _, err := os.Stat(packDir); err != nil {
		t.Skipf("starter pack dir unavailable: %v", err)
	}

	// 1. Live plan succeeds (HTTP 200) -> Gold pass!
	srvOK := newMockLiveVerifyHost(t, tok, 0)
	defer srvOK.Close()

	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{
		"fitout", packDir, "--live-verify", "--url", srvOK.URL, "--token", tok, "--json",
	}, cliEnv{stdout: &stdout, stderr: &stderr, httpClient: srvOK.Client()})
	if code != exitPass {
		t.Fatalf("expected exitPass for fitout --live-verify, got %d\nSTDOUT:\n%s\nSTDERR:\n%s", code, stdout.String(), stderr.String())
	}
	var repOK Report
	if err := json.Unmarshal(stdout.Bytes(), &repOK); err != nil {
		t.Fatalf("decode fitout live-verify JSON: %v", err)
	}
	if !repOK.Passed || repOK.Certification != TierGold {
		t.Fatalf("expected Gold pass with live plan, got %+v", repOK)
	}
	foundLivePlan := false
	for _, c := range repOK.Checks {
		if c.ID == "fitout.live_plan" && c.Status == StatusPass {
			foundLivePlan = true
		}
	}
	if !foundLivePlan {
		t.Fatalf("expected passing fitout.live_plan check, got %+v", repOK.Checks)
	}

	// 2. Live plan rejects incompatible bundle (HTTP 422) -> fail closed!
	srvReject := newMockLiveVerifyHost(t, tok, http.StatusUnprocessableEntity)
	defer srvReject.Close()

	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{
		"fitout", packDir, "--live-verify", "--url", srvReject.URL, "--token", tok, "--json",
	}, cliEnv{stdout: &stdout, stderr: &stderr, httpClient: srvReject.Client()})
	if code != exitFail {
		t.Fatalf("expected exitFail when live plan returns 422, got %d\nSTDOUT:\n%s", code, stdout.String())
	}
	var repFail Report
	if err := json.Unmarshal(stdout.Bytes(), &repFail); err != nil {
		t.Fatalf("decode failed fitout live-verify JSON: %v", err)
	}
	if repFail.Passed {
		t.Fatalf("expected passed=false when live plan rejected bundle")
	}
}
