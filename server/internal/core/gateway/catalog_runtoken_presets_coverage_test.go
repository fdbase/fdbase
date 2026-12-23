package gateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCatalogFunctionsAndRemoteRefresh(t *testing.T) {
	// Save & restore global refresh URL
	prevURL := GetCatalogRefreshURL()
	t.Cleanup(func() { SetCatalogRefreshURL(prevURL) })

	SetCatalogRefreshURL("  https://catalog.example.com/v1.json  ")
	if got := GetCatalogRefreshURL(); got != "https://catalog.example.com/v1.json" {
		t.Fatalf("GetCatalogRefreshURL = %q", got)
	}

	// Empty URL error
	SetCatalogRefreshURL("")
	if _, err := FetchCatalogSnapshot(context.Background(), "", false, nil); err == nil {
		t.Fatalf("expected error when refresh URL is empty")
	}

	// SSRF blocked with nil client
	if _, err := FetchCatalogSnapshot(context.Background(), "http://127.0.0.1:9999/cat.json", false, nil); err == nil {
		t.Fatalf("expected SSRF error on loopback")
	}

	// Remote httptest server scenarios: object wrapper, bare array, 500 error, bad JSON, >4MiB
	var mode string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode {
		case "wrapper":
			_, _ = w.Write([]byte(`{"providers":[{"slug":"custom-1","name":"Custom 1"}]}`))
		case "array":
			_, _ = w.Write([]byte(`[{"slug":"custom-2","name":"Custom 2"}]`))
		case "http500":
			w.WriteHeader(http.StatusInternalServerError)
		case "badjson":
			_, _ = w.Write([]byte(`{not-json`))
		case "toolarge":
			_, _ = w.Write(bytes.Repeat([]byte("a"), maxCatalogRefreshBytes+10))
		}
	}))
	defer srv.Close()

	mode = "wrapper"
	SetCatalogRefreshURL(srv.URL)
	entries, err := FetchCatalogSnapshot(context.Background(), "", false, srv.Client())
	if err != nil || len(entries) != 1 || entries[0].Slug != "custom-1" {
		t.Fatalf("wrapper FetchCatalogSnapshot = %+v, %v", entries, err)
	}

	mode = "array"
	entries, err = FetchCatalogSnapshot(context.Background(), srv.URL, false, srv.Client())
	if err != nil || len(entries) != 1 || entries[0].Slug != "custom-2" {
		t.Fatalf("array FetchCatalogSnapshot = %+v, %v", entries, err)
	}

	for _, errMode := range []string{"http500", "badjson", "toolarge"} {
		mode = errMode
		if _, err := FetchCatalogSnapshot(context.Background(), srv.URL, false, srv.Client()); err == nil {
			t.Fatalf("expected error for mode %s", errMode)
		}
	}

	// AllCatalog, CuratedCatalog, lookupPresetOrCatalog, InferModelCapabilities
	if len(AllCatalog()) == 0 || len(CuratedCatalog()) == 0 {
		t.Fatalf("expected non-empty embedded catalog")
	}
	if _, ok := lookupPresetOrCatalog("openai"); !ok {
		t.Fatalf("expected openai preset")
	}
	if p, ok := lookupPresetOrCatalog("groq"); !ok || p.Slug != "groq" {
		t.Fatalf("expected groq from catalogdata fallback, got %+v ok=%v", p, ok)
	}
	if _, ok := lookupPresetOrCatalog("definitely-not-a-provider-xyz"); ok {
		t.Fatalf("expected false for unknown provider")
	}
	if caps := InferModelCapabilities(""); caps["tools"] != false {
		t.Fatalf("empty model caps = %+v", caps)
	}
	if caps := InferModelCapabilities("bge-m3"); caps["embedding"] != true {
		t.Fatalf("bge-m3 should be embedding: %+v", caps)
	}
	if caps := InferModelCapabilities("gpt-5.4"); caps["reasoning"] != true || caps["vision"] != true || caps["tools"] != true || caps["context_window"] != 400000 {
		t.Fatalf("gpt-5.4 caps unexpected: %+v", caps)
	}
}

func TestRunTokenManager_EdgeCasesAndFiles(t *testing.T) {
	if _, err := NewRunTokenManager(nil, 0); err == nil {
		t.Fatalf("nil vault should fail")
	}
	vault := newTestVault(t)
	mgr, err := NewRunTokenManager(vault, 0) // defaults to DefaultRunTokenTTL
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}
	// Nil/empty safe no-ops
	var nilMgr *RunTokenManager
	if err := nilMgr.AttachPool(context.Background(), nil); err != nil {
		t.Fatalf("nil AttachPool = %v", err)
	}
	nilMgr.SetControlBus(nil)
	mgr.SetControlBus(nil)
	mgr.SetClock(nil)
	mgr.RevokeRunLocal("")
	mgr.RevokeRun("")
	mgr.RevokeUser("")

	// Issue validation errors & TTL clamping
	if _, err := mgr.Issue(RunTokenClaims{OrgID: "o1"}, time.Minute); !errors.Is(err, ErrRunTokenInvalid) {
		t.Fatalf("missing run_id should fail: %v", err)
	}
	if _, err := mgr.Issue(RunTokenClaims{RunID: "r1"}, time.Minute); !errors.Is(err, ErrRunTokenInvalid) {
		t.Fatalf("missing org_id should fail: %v", err)
	}
	if _, err := mgr.Issue(RunTokenClaims{RunID: "r1", OrgID: "o1", ModelPolicy: "bogus"}, time.Minute); !errors.Is(err, ErrRunTokenInvalid) {
		t.Fatalf("bad model_policy should fail: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	mgr.SetClock(func() time.Time { return now })
	tok, err := mgr.Issue(RunTokenClaims{
		RunID:     "run-clamp",
		OrgID:     "org-1",
		UserID:    "user-1",
		ExpiresAt: now.Add(999 * time.Hour).Unix(),
	}, 999*time.Hour)
	if err != nil {
		t.Fatalf("Issue clamp: %v", err)
	}
	claims, err := mgr.Verify(tok)
	if err != nil {
		t.Fatalf("Verify clamped: %v", err)
	}
	if claims.ExpiresAt > now.Add(MaxRunTokenTTL).Unix() {
		t.Fatalf("ExpiresAt was not clamped: %d", claims.ExpiresAt)
	}

	// IsRunRevoked before and after RevokeRun
	if mgr.IsRunRevoked("run-clamp") {
		t.Fatalf("expected run not revoked yet")
	}
	mgr.RevokeRun("run-clamp")
	if !mgr.IsRunRevoked("run-clamp") {
		t.Fatalf("expected run revoked")
	}
	if _, err := mgr.Verify(tok); !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("expected ErrRunTokenRevoked, got %v", err)
	}

	// Verify malformed tokens
	for _, bad := range []string{"bad", "fdrt_v1.a.b.c", "wrong.a.b", "fdrt_v1.a.!!!badb64!!!"} {
		if _, err := mgr.Verify(bad); !errors.Is(err, ErrRunTokenInvalid) {
			t.Fatalf("Verify(%q) = %v, want ErrRunTokenInvalid", bad, err)
		}
	}
	// Valid HMAC over invalid JSON / missing run_id
	badPayload := base64.RawURLEncoding.EncodeToString([]byte(`{bad`))
	sig, _ := vault.HMACSign("run_token", []byte("fdrt_v1."+badPayload))
	if _, err := mgr.Verify("fdrt_v1." + badPayload + "." + base64.RawURLEncoding.EncodeToString(sig)); !errors.Is(err, ErrRunTokenInvalid) {
		t.Fatalf("bad json payload should return ErrRunTokenInvalid, got %v", err)
	}

	// Token file helpers
	if err := WriteTokenFile("", "tok"); err == nil {
		t.Fatalf("empty token file path should fail")
	}
	tmpDir := t.TempDir()
	tokPath := filepath.Join(tmpDir, "sub", "agent.tok")
	if err := WriteTokenFileForAgent(tokPath, "secret-token", os.Getgid()); err != nil {
		t.Fatalf("WriteTokenFileForAgent: %v", err)
	}
	raw, err := os.ReadFile(tokPath)
	if err != nil || string(raw) != "secret-token" {
		t.Fatalf("read token file = %q, %v", string(raw), err)
	}
	if err := ClearTokenFileForAgent(tokPath, -1); err != nil {
		t.Fatalf("ClearTokenFileForAgent: %v", err)
	}
	raw2, _ := os.ReadFile(tokPath)
	if len(raw2) != 0 {
		t.Fatalf("expected cleared token file, got %q", string(raw2))
	}
}

func TestPresetsValidators(t *testing.T) {
	if IsValidProtocol("bogus") || !IsValidProtocol(ProtocolOpenAI) {
		t.Fatalf("IsValidProtocol mismatch")
	}
	if NormalizeProtocol("openai-responses") != ProtocolOpenAIResponses || NormalizeProtocol("google") != ProtocolGemini {
		t.Fatalf("NormalizeProtocol mismatch")
	}
	if IsValidAuthMode("bogus") || !IsValidAuthMode(AuthModeNone) {
		t.Fatalf("IsValidAuthMode mismatch")
	}
	if IsValidHealthStatus("bogus") || !IsValidHealthStatus(HealthStatusHealthy) {
		t.Fatalf("IsValidHealthStatus mismatch")
	}
	if IsValidRoutingStrategy("bogus") || !IsValidRoutingStrategy(RoutingStrategyCost) {
		t.Fatalf("IsValidRoutingStrategy mismatch")
	}
	if _, ok := LookupPreset("nonexistent"); ok {
		t.Fatalf("LookupPreset nonexistent should be false")
	}
}
