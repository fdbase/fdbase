package llmproviders

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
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
	if _, ok := LookupPresetOrCatalog("openai"); !ok {
		t.Fatalf("expected openai preset")
	}
	if p, ok := LookupPresetOrCatalog("groq"); !ok || p.Slug != "groq" {
		t.Fatalf("expected groq from catalogdata fallback, got %+v ok=%v", p, ok)
	}
	if _, ok := LookupPresetOrCatalog("definitely-not-a-provider-xyz"); ok {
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
