package workflowexec

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestValidateWebhookURL_SSRFProtection(t *testing.T) {
	ctx := context.Background()
	blocked := []struct {
		name string
		url  string
	}{
		{"loopback_ipv4", "http://127.0.0.1:8080/hook"},
		{"loopback_ipv6", "http://[::1]:8080/hook"},
		{"localhost", "http://localhost:8080/hook"},
		{"rfc1918_10", "http://10.0.0.5/hook"},
		{"rfc1918_172_16", "http://172.16.10.2/hook"},
		{"rfc1918_192_168", "http://192.168.1.10/hook"},
		{"link_local_metadata", "http://169.254.169.254/latest/meta-data/"},
		{"dot_internal_hostname", "http://metadata.corp.internal/v1/"},
		{"custom_internal_hostname", "https://billing.svc.internal/webhook"},
		{"non_http_scheme", "file:///etc/passwd"},
	}

	for _, tc := range blocked {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := validateWebhookURL(ctx, tc.url, false); err == nil {
				t.Fatalf("expected SSRF error for %q, got nil", tc.url)
			}
		})
	}

	if u, err := validateWebhookURL(ctx, "http://127.0.0.1:8080/hook", true); err != nil || u == nil {
		t.Fatalf("allowPrivate=true should allow loopback, got u=%v err=%v", u, err)
	}
}

func TestHardenedWebhookClient_RedirectCapAndPerHopSSRF(t *testing.T) {
	clientAllow := newHardenedWebhookClient(true)
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/hop4", nil)
	via3 := []*http.Request{req, req, req}
	if err := clientAllow.CheckRedirect(req, via3); err == nil || !strings.Contains(err.Error(), "3 redirects") {
		t.Fatalf("expected 3-redirect cap error, got %v", err)
	}

	clientStrict := newHardenedWebhookClient(false)
	hopToLoopback := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/admin", nil)
	if err := clientStrict.CheckRedirect(hopToLoopback, []*http.Request{hopToLoopback}); err == nil {
		t.Fatalf("expected redirect to loopback to be blocked by SSRF policy")
	}

	var hops int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hops++
		http.Redirect(w, r, "/next", http.StatusFound)
	}))
	defer srv.Close()

	resp, err := clientAllow.Get(srv.URL + "/start")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "3 redirects") {
		t.Fatalf("expected redirect loop to stop after 3 redirects, got err=%v (hops=%d)", err, hops)
	}
}

func TestBuildHardenedExecutor_CoreActionsAndErrors(t *testing.T) {
	ctx := context.Background()
	sc := workflows.StepContext{
		OrgID:        "org-1",
		SpaceID:      "space-1",
		SpaceSlug:    "org-all",
		WorkflowID:   "wf-1",
		WorkflowName: "Test Workflow",
		RunID:        "run-1",
		StepIndex:    0,
	}

	strictExec := BuildHardenedExecutor(Deps{AllowPrivateWebhooks: false})
	if _, err := strictExec.HTTPWebhook(ctx, sc, json.RawMessage(`{"url":"http://127.0.0.1:9999/hook"}`)); err == nil {
		t.Fatalf("expected strict executor to block loopback webhook")
	}
	if _, err := strictExec.HTTPWebhook(ctx, sc, json.RawMessage(`{}`)); err == nil {
		t.Fatalf("expected error on missing webhook url")
	}
	if _, err := strictExec.TableUpsert(ctx, sc, json.RawMessage(`{}`)); err == nil {
		t.Fatalf("expected error when TablesStore is nil")
	}
	if _, _, err := strictExec.CreateApproval(ctx, sc, workflows.ApprovalCreateRequest{Title: "approve?"}); err == nil {
		t.Fatalf("expected error when ApprovalSvc is nil")
	}
	if _, err := strictExec.AgentPrompt(ctx, sc, json.RawMessage(`{"prompt":"hi"}`)); err == nil {
		t.Fatalf("expected error when ConvSvc is nil")
	}
	if _, err := strictExec.Notify(ctx, sc, json.RawMessage(`{"message":"hello"}`)); err == nil {
		t.Fatalf("expected Notify without event bus to return error")
	}
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	busExec := BuildHardenedExecutor(Deps{EventBus: bus})
	if _, err := busExec.Notify(ctx, sc, json.RawMessage(`{"message":"hello"}`)); err != nil {
		t.Fatalf("expected Notify with event bus to succeed, got %v", err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"received":true}`))
		case "/fail":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`upstream down`))
		case "/slow":
			time.Sleep(300 * time.Millisecond)
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	privExec := BuildHardenedExecutor(Deps{AllowPrivateWebhooks: true})
	rawOut, err := privExec.HTTPWebhook(ctx, sc, json.RawMessage(`{"url":"`+srv.URL+`/ok","method":"POST","body":{"hello":"world"}}`))
	if err != nil {
		t.Fatalf("expected loopback webhook success with AllowPrivateWebhooks=true, got %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(rawOut, &out); err != nil || out["status_code"] != float64(http.StatusOK) {
		t.Fatalf("expected status_code=200, got raw=%s err=%v", rawOut, err)
	}

	if _, err := privExec.HTTPWebhook(ctx, sc, json.RawMessage(`{"url":"`+srv.URL+`/fail","method":"POST"}`)); err == nil {
		t.Fatalf("expected error on 502 webhook response")
	}

	shortCtx, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
	defer cancel()
	if _, err := privExec.HTTPWebhook(shortCtx, sc, json.RawMessage(`{"url":"`+srv.URL+`/slow","method":"GET"}`)); err == nil {
		t.Fatalf("expected timeout error on slow webhook")
	}
}
