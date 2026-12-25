package ops

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestRedactSensitiveTextMatchesGoldenContract(t *testing.T) {
	goldenPath := filepath.Join("..", "..", "..", "..", "docs", "contracts", "diagnostics-redaction-golden.json")
	raw, err := os.ReadFile(goldenPath)
	if err != nil {
		t.Fatalf("read golden contract %s: %v", goldenPath, err)
	}
	var doc struct {
		SchemaVersion int `json:"schema_version"`
		Cases         []struct {
			Name           string   `json:"name"`
			Input          string   `json:"input"`
			MustNotContain []string `json:"must_not_contain"`
			MustContain    []string `json:"must_contain"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal golden contract: %v", err)
	}
	if len(doc.Cases) < 8 {
		t.Fatalf("expected at least 8 golden redaction cases, got %d", len(doc.Cases))
	}
	for _, tc := range doc.Cases {
		got := RedactSensitiveText(tc.Input)
		for _, forbidden := range tc.MustNotContain {
			if strings.Contains(got, forbidden) {
				t.Errorf("case %s leaked %q in output %q", tc.Name, forbidden, got)
			}
		}
		for _, expected := range tc.MustContain {
			if !strings.Contains(got, expected) {
				t.Errorf("case %s missing %q in output %q", tc.Name, expected, got)
			}
		}
	}
}

func TestDiagnosticsPreferencesPersistenceAndEnvLocks(t *testing.T) {
	dir := t.TempDir()
	svc, err := NewDiagnosticsService(DiagnosticsConfig{
		DataDir: dir,
		Version: "0.9.0",
	})
	if err != nil {
		t.Fatalf("NewDiagnosticsService: %v", err)
	}
	prefs := svc.GetPreferences()
	if !prefs.CrashReportingEnabled || !prefs.TelemetryEnabled {
		t.Fatalf("expected opt-out defaults true, got crash=%v telemetry=%v", prefs.CrashReportingEnabled, prefs.TelemetryEnabled)
	}
	if prefs.InstallID == "" {
		t.Fatalf("expected generated install_id")
	}

	falseVal := false
	updated, err := svc.UpdatePreferences(DiagnosticsPreferencesPatch{
		CrashReportingEnabled: &falseVal,
		TelemetryEnabled:      &falseVal,
	})
	if err != nil {
		t.Fatalf("UpdatePreferences: %v", err)
	}
	if updated.CrashReportingEnabled || updated.TelemetryEnabled {
		t.Fatalf("expected toggles disabled after opt-out, got %+v", updated)
	}

	// Reload from disk to verify atomic persistence.
	reloaded, err := NewDiagnosticsService(DiagnosticsConfig{DataDir: dir, Version: "0.9.0"})
	if err != nil {
		t.Fatalf("reload NewDiagnosticsService: %v", err)
	}
	rPrefs := reloaded.GetPreferences()
	if rPrefs.InstallID != prefs.InstallID || rPrefs.CrashReportingEnabled || rPrefs.TelemetryEnabled {
		t.Fatalf("persisted state mismatch: %+v vs %+v", rPrefs, prefs)
	}

	// Reset install_id.
	rotated, err := reloaded.ResetInstallID()
	if err != nil {
		t.Fatalf("ResetInstallID: %v", err)
	}
	if rotated.InstallID == prefs.InstallID {
		t.Fatalf("expected install_id rotation")
	}

	// Env lock overrides persisted state.
	envFalse := false
	lockedSvc, err := NewDiagnosticsService(DiagnosticsConfig{
		DataDir:               dir,
		Version:               "0.9.0",
		EnvTelemetryEnabled:   &envFalse,
		EnvCrashReportEnabled: &envFalse,
	})
	if err != nil {
		t.Fatalf("locked NewDiagnosticsService: %v", err)
	}
	trueVal := true
	lPrefs, err := lockedSvc.UpdatePreferences(DiagnosticsPreferencesPatch{
		CrashReportingEnabled: &trueVal,
		TelemetryEnabled:      &trueVal,
	})
	if err != nil {
		t.Fatalf("locked UpdatePreferences: %v", err)
	}
	if lPrefs.TelemetryEnabled || lPrefs.CrashReportingEnabled || !lPrefs.TelemetryLockedByEnv || !lPrefs.CrashReportingLockedByEnv {
		t.Fatalf("expected env lock to hold false, got %+v", lPrefs)
	}
}

func TestDiagnosticsOfflineModeZeroOutboundRequests(t *testing.T) {
	var hits atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer ts.Close()

	svc, err := NewDiagnosticsService(DiagnosticsConfig{
		DataDir:     t.TempDir(),
		Version:     "0.9.0",
		OfflineMode: true,
		IngestURL:   ts.URL,
		HTTPClient:  ts.Client(),
	})
	if err != nil {
		t.Fatalf("NewDiagnosticsService: %v", err)
	}
	sent, err := svc.FlushTelemetryNow(context.Background())
	if err != nil || sent {
		t.Fatalf("expected offline telemetry no-op, got sent=%v err=%v", sent, err)
	}
	crashRes, err := svc.SubmitClientCrash(context.Background(), CrashReportInput{
		Client: "web",
		Error:  CrashErrorDetail{Type: "TypeError", Message: "boom"},
	})
	if err != nil || !crashRes.Offline || crashRes.Forwarded || !crashRes.SavedLocally {
		t.Fatalf("expected offline local-only crash result, got %+v err=%v", crashRes, err)
	}
	fbRes, err := svc.SubmitFeedback(context.Background(), "org-1", FeedbackInput{
		Category:    "bug",
		Description: "cannot export in air-gapped env",
	})
	if !errors.Is(err, ErrDiagnosticsOfflineExportRequired) || !fbRes.ExportNeeded {
		t.Fatalf("expected ErrDiagnosticsOfflineExportRequired, got res=%+v err=%v", fbRes, err)
	}
	if hits.Load() != 0 {
		t.Fatalf("OFFLINE_MODE violated: expected 0 outbound requests, got %d", hits.Load())
	}
}

func TestDiagnosticsOnlineDeliveryAndOfflineZipBundle(t *testing.T) {
	var gotTelemetry atomic.Int32
	var gotCrash atomic.Int32
	var gotFeedback atomic.Int32

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		switch r.URL.Path {
		case "/v1/telemetry":
			gotTelemetry.Add(1)
			if r.Header.Get("X-FDBase-Schema") != "1" {
				t.Errorf("missing schema header")
			}
			w.WriteHeader(http.StatusAccepted)
		case "/v1/crashes":
			gotCrash.Add(1)
			if strings.Contains(string(body), "sk-live-secret999") {
				t.Errorf("secret leaked in crash payload: %s", string(body))
			}
			w.WriteHeader(http.StatusCreated)
		case "/v1/feedback":
			gotFeedback.Add(1)
			if strings.Contains(string(body), "s3cr3tPass") {
				t.Errorf("secret leaked in feedback payload: %s", string(body))
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"ok":true,"feedback_id":"fb-1","ticket_code":"FB-20261225-ABCD"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	svc, err := NewDiagnosticsService(DiagnosticsConfig{
		DataDir:    t.TempDir(),
		Version:    "0.9.1",
		DeployMode: "docker",
		Profile:    "fde",
		IngestURL:  ts.URL,
		HTTPClient: ts.Client(),
		OfficialPluginsProvider: func() ([]string, int) {
			return []string{"ext-rag-pgvector", "ext-pm"}, 3
		},
	})
	if err != nil {
		t.Fatalf("NewDiagnosticsService: %v", err)
	}

	// 1. Telemetry preview & flush.
	preview := svc.BuildTelemetryPreview(context.Background())
	if preview.ThirdPartyPluginCount != 3 || len(preview.OfficialPlugins) != 2 {
		t.Fatalf("unexpected plugin summary: %+v", preview)
	}
	if sent, err := svc.FlushTelemetryNow(context.Background()); err != nil || !sent {
		t.Fatalf("FlushTelemetryNow failed: sent=%v err=%v", sent, err)
	}

	// 2. Crash report redaction & delivery.
	crashRes, err := svc.SubmitClientCrash(context.Background(), CrashReportInput{
		Client: "web",
		Source: "web_boundary",
		Error: CrashErrorDetail{
			Type:    "RuntimeError",
			Message: "failed auth using sk-live-secret999",
			Frames:  []CrashFrame{{File: "/Users/alice/app/main.tsx", Fn: "render", Line: 42}},
		},
		TriggeredBy: "user_confirmed",
	})
	if err != nil || !crashRes.Forwarded || crashRes.Fingerprint == "" {
		t.Fatalf("SubmitClientCrash failed: %+v err=%v", crashRes, err)
	}

	// 3. Feedback with valid PNG screenshot + secret redaction.
	validPNG := []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D}
	fbRes, err := svc.SubmitFeedback(context.Background(), "org-1", FeedbackInput{
		Category:           "bug",
		Title:              "Export bug",
		Description:        "DSN postgres://admin:s3cr3tPass@db.local:5432/fdbase failed",
		IncludeDiagnostics: true,
		Screenshots: []FeedbackScreenshot{
			{Filename: "shot.png", DataBase64: base64.StdEncoding.EncodeToString(validPNG)},
		},
	})
	if err != nil || !fbRes.Forwarded || fbRes.TicketCode != "FB-20261225-ABCD" {
		t.Fatalf("SubmitFeedback failed: %+v err=%v", fbRes, err)
	}

	// 4. Reject spoofed image magic bytes.
	if _, err := svc.SubmitFeedback(context.Background(), "org-1", FeedbackInput{
		Category:    "bug",
		Description: "spoofed image",
		Screenshots: []FeedbackScreenshot{
			{Filename: "evil.png", DataBase64: base64.StdEncoding.EncodeToString([]byte("<html>not a png image</html>"))},
		},
	}); !errors.Is(err, ErrInvalidFeedbackInput) {
		t.Fatalf("expected invalid magic bytes rejection, got %v", err)
	}

	// 5. Offline feedback ZIP bundle contains redacted JSON and valid attachment.
	var zbuf bytes.Buffer
	if err := svc.BuildOfflineFeedbackBundle(context.Background(), &zbuf, "org-1", FeedbackInput{
		Category:           "help",
		Description:        "secret fdb_live_1234567890",
		IncludeDiagnostics: true,
		Screenshots: []FeedbackScreenshot{
			{Filename: "shot.png", DataBase64: base64.StdEncoding.EncodeToString(validPNG)},
		},
	}); err != nil {
		t.Fatalf("BuildOfflineFeedbackBundle: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(zbuf.Bytes()), int64(zbuf.Len()))
	if err != nil {
		t.Fatalf("invalid offline zip: %v", err)
	}
	foundFeedback := false
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open zip entry %s: %v", f.Name, err)
		}
		data, _ := io.ReadAll(rc)
		_ = rc.Close()
		if strings.Contains(string(data), "fdb_live_1234567890") {
			t.Fatalf("secret leaked inside offline zip entry %s", f.Name)
		}
		if f.Name == "feedback.json" {
			foundFeedback = true
		}
	}
	if !foundFeedback {
		t.Fatalf("feedback.json missing from offline zip")
	}

	// 6. Panic middleware records redacted panic and re-panics for chi Recoverer.
	handler := svc.RecoverMiddleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic("boom with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.abc1234567890")
	}))
	func() {
		defer func() {
			if rec := recover(); rec == nil {
				t.Fatalf("expected RecoverMiddleware to re-panic for outer chi Recoverer")
			}
		}()
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/test", nil))
	}()
	crashes := svc.ListRecentCrashes()
	if len(crashes) < 2 || strings.Contains(crashes[0].Error.Message, "eyJhbGciOi") {
		t.Fatalf("expected redacted panic recorded at head, got %+v", crashes)
	}
	// Give async panic post a brief moment, then verify totals.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && gotCrash.Load() < 2 {
		time.Sleep(20 * time.Millisecond)
	}
	if gotTelemetry.Load() != 1 || gotFeedback.Load() != 1 || gotCrash.Load() < 2 {
		t.Fatalf("unexpected ingest hit counts: telemetry=%d feedback=%d crash=%d", gotTelemetry.Load(), gotFeedback.Load(), gotCrash.Load())
	}
}
