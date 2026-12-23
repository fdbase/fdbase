package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	platformha "github.com/realchendahuang/fdbase/server/internal/platform/ha"
)

type issue11MockBackend struct {
	candidates  map[string][]*ResolvedModel
	locals      []ProviderSecret
	spacePolicy map[string]string
	piiPolicy   map[string]string
	budgetErr   error
	usage       []UsageRecord
}

func newIssue11MockBackend() *issue11MockBackend {
	return &issue11MockBackend{
		candidates:  make(map[string][]*ResolvedModel),
		spacePolicy: make(map[string]string),
		piiPolicy:   make(map[string]string),
	}
}

func (m *issue11MockBackend) ResolveModelForProtocol(_ context.Context, _, _, alias string) (*ResolvedModel, error) {
	if list := m.candidates[alias]; len(list) > 0 {
		return list[0], nil
	}
	return nil, ErrModelNotFound
}

func (m *issue11MockBackend) ResolveModelCandidates(_ context.Context, _, _, alias string) ([]*ResolvedModel, error) {
	if list := m.candidates[alias]; len(list) > 0 {
		return append([]*ResolvedModel(nil), list...), nil
	}
	return nil, ErrModelNotFound
}

func (m *issue11MockBackend) ListLocalProviders(_ context.Context, _ string) ([]ProviderSecret, error) {
	return append([]ProviderSecret(nil), m.locals...), nil
}

func (m *issue11MockBackend) SpaceModelPolicy(_ context.Context, _, spaceID string) (string, error) {
	if p, ok := m.spacePolicy[spaceID]; ok {
		return p, nil
	}
	return ModelPolicyAny, nil
}

func (m *issue11MockBackend) SpacePIIPolicy(_ context.Context, spaceID string) (string, error) {
	if p, ok := m.piiPolicy[spaceID]; ok {
		return p, nil
	}
	return PIIPolicyOff, nil
}

func (m *issue11MockBackend) CheckBudgetLimit(_ context.Context, _, _, _, _ string, _ int64) error {
	return m.budgetErr
}

func (m *issue11MockBackend) RecordUsage(_ context.Context, rec UsageRecord) error {
	m.usage = append(m.usage, rec)
	return nil
}

func TestProxy_Issue11_MethodAndPathConfinement(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"ok","choices":[{"message":{"role":"assistant","content":"hi"}}]}`))
	}))
	defer upstream.Close()

	vault := newTestVault(t)
	tokens, err := NewRunTokenManager(vault, 10*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}
	backend := newMockProxyBackend()
	backend.resolved["default"] = &ResolvedModel{
		Alias:         "default",
		UpstreamModel: "gpt-4.1-mini",
		Provider: Provider{
			ID:       "00000000-0000-0000-0000-000000000901",
			Slug:     "openai",
			Protocol: ProtocolOpenAI,
			BaseURL:  upstream.URL + "/v1",
			Enabled:  true,
		},
		APIKey: "sk-master-org-key",
	}
	backend.resolved[""] = backend.resolved["default"]

	proxy, err := NewProxyHandler(tokens, backend, WithHTTPClient(upstream.Client()), WithSyncUsage(true))
	if err != nil {
		t.Fatalf("NewProxyHandler: %v", err)
	}
	gw := httptest.NewServer(proxy)
	defer gw.Close()

	runTok, err := tokens.Issue(RunTokenClaims{
		RunID:       "run-path-1",
		OrgID:       "00000000-0000-0000-0000-000000000010",
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	blockedCases := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{"get_org_api_keys", http.MethodGet, "/gateway/openai/v1/organization/api_keys", ""},
		{"delete_files", http.MethodDelete, "/gateway/openai/v1/files", ""},
		{"delete_file_id", http.MethodDelete, "/gateway/openai/v1/files/file-123", ""},
		{"post_batches", http.MethodPost, "/gateway/openai/v1/batches", `{"model":"default"}`},
		{"traversal_dotdot", http.MethodPost, "/gateway/openai/v1/../organization/api_keys", `{"model":"default"}`},
		{"traversal_encoded", http.MethodPost, "/gateway/openai/v1/%2e%2e/organization/api_keys", `{"model":"default"}`},
		{"get_chat_completions", http.MethodGet, "/gateway/openai/v1/chat/completions", ""},
		{"anthropic_unknown", http.MethodGet, "/gateway/anthropic/v1/models", ""},
		{"gemini_traversal", http.MethodPost, "/gateway/gemini/v1beta/models/gemini-2.5-flash/..:generateContent", `{}`},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(tc.method, gw.URL+tc.path, strings.NewReader(tc.body))
			if err != nil {
				t.Fatalf("NewRequest: %v", err)
			}
			req.Header.Set("Authorization", "Bearer "+runTok)
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("Do: %v", err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden && resp.StatusCode != http.StatusNotFound {
				t.Fatalf("%s %s expected 403 or 404, got %d", tc.method, tc.path, resp.StatusCode)
			}
		})
	}

	if upstreamHits.Load() != 0 {
		t.Fatalf("upstream received %d hits from disallowed proxy routes", upstreamHits.Load())
	}
}

func TestRunToken_Issue11_ClampsPresetExpiresAt(t *testing.T) {
	vault := newTestVault(t)
	mgr, err := NewRunTokenManager(vault, 15*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	mgr.SetClock(func() time.Time { return now })

	farFuture := now.Add(365 * 24 * time.Hour).Unix()
	tok, err := mgr.Issue(RunTokenClaims{
		RunID:       "run-clamp-1",
		OrgID:       "org-1",
		ModelPolicy: ModelPolicyAny,
		ExpiresAt:   farFuture,
	}, 15*time.Minute)
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	claims, err := mgr.Verify(tok)
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	maxAllowed := now.Add(MaxRunTokenTTL).Unix()
	if claims.ExpiresAt > maxAllowed {
		t.Fatalf("Issue failed to clamp pre-set ExpiresAt: got %d > max %d", claims.ExpiresAt, maxAllowed)
	}
}

func TestProxy_Issue11_StreamingPIICross4KiBChunkBoundary(t *testing.T) {
	// Pad first SSE chunk so "[REDACTED_EMAIL_1]" straddles the exact 4096-byte ProxyHandler read buffer boundary.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), "alice.secret@acme.test") {
			t.Errorf("PII leaked to upstream: %s", string(body))
		}
		if !strings.Contains(string(body), "[REDACTED_EMAIL_1]") {
			t.Errorf("expected redacted placeholder in upstream body, got: %s", string(body))
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)

		// Build chunk 1 of exact length 4096 ending with "[REDACTED_" (10 bytes).
		prefix := "data: {\"choices\":[{\"delta\":{\"content\":\""
		padLen := 4096 - len(prefix) - len("[REDACTED_")
		chunk1 := prefix + strings.Repeat("x", padLen) + "[REDACTED_"
		if len(chunk1) != 4096 {
			t.Errorf("test bug: chunk1 len=%d want 4096", len(chunk1))
		}
		_, _ = w.Write([]byte(chunk1))
		flusher.Flush()

		time.Sleep(15 * time.Millisecond)
		chunk2 := "EMAIL_1] done\"}}]}\n\ndata: [DONE]\n\n"
		_, _ = w.Write([]byte(chunk2))
		flusher.Flush()
	}))
	defer upstream.Close()

	vault := newTestVault(t)
	tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
	backend := newIssue11MockBackend()
	backend.piiPolicy["space-pii-stream"] = PIIPolicyRedact
	backend.candidates["default"] = []*ResolvedModel{
		{
			Alias:         "default",
			UpstreamModel: "gpt-4.1",
			Provider: Provider{
				ID:       "00000000-0000-0000-0000-000000000902",
				Slug:     "openai",
				Protocol: ProtocolOpenAI,
				BaseURL:  upstream.URL + "/v1",
				Enabled:  true,
			},
			APIKey: "sk-test",
		},
	}

	proxy, _ := NewProxyHandler(tokens, backend, WithHTTPClient(upstream.Client()), WithSyncUsage(true))
	gw := httptest.NewServer(proxy)
	defer gw.Close()

	runTok, _ := tokens.Issue(RunTokenClaims{
		RunID:       "run-pii-chunk",
		OrgID:       "00000000-0000-0000-0000-000000000010",
		SpaceID:     "space-pii-stream",
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)

	req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions",
		strings.NewReader(`{"model":"default","stream":true,"messages":[{"role":"user","content":"Email me at alice.secret@acme.test"}]}`))
	req.Header.Set("Authorization", "Bearer "+runTok)
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("ReadAll: %v", err)
	}
	if !strings.Contains(string(raw), "alice.secret@acme.test done") {
		t.Fatalf("cross-4KiB-chunk PII placeholder was NOT restored intact! tail=%q", string(raw[max(0, len(raw)-120):]))
	}
	if strings.Contains(string(raw), "[REDACTED_EMAIL_1]") {
		t.Fatalf("unrestored placeholder remained in response")
	}
}

func TestProxy_Issue11_OpenAIStreamInjectsIncludeUsageAndPreResponseCancelSkipsBilling(t *testing.T) {
	t.Run("injects_stream_options_include_usage_respecting_compat_flags", func(t *testing.T) {
		var sawStreamOpts map[string]any
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			sawStreamOpts, _ = body["stream_options"].(map[string]any)
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}\n\ndata: [DONE]\n\n"))
		}))
		defer upstream.Close()

		vault := newTestVault(t)
		tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
		backend := newIssue11MockBackend()
		backend.candidates["default"] = []*ResolvedModel{
			{
				Alias:         "default",
				UpstreamModel: "gpt-4.1",
				Provider: Provider{
					ID:       "00000000-0000-0000-0000-000000000903",
					Slug:     "openai",
					Protocol: ProtocolOpenAI,
					BaseURL:  upstream.URL + "/v1",
					Enabled:  true,
				},
				APIKey: "sk-test",
			},
		}

		proxy, _ := NewProxyHandler(tokens, backend, WithHTTPClient(upstream.Client()), WithSyncUsage(true))
		gw := httptest.NewServer(proxy)
		defer gw.Close()

		runTok, _ := tokens.Issue(RunTokenClaims{RunID: "run-usage-opt", OrgID: "org-1", ModelPolicy: ModelPolicyAny}, 10*time.Minute)
		req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions",
			strings.NewReader(`{"model":"default","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
		req.Header.Set("Authorization", "Bearer "+runTok)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do: %v", err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()

		if sawStreamOpts == nil || sawStreamOpts["include_usage"] != true {
			t.Fatalf("expected stream_options.include_usage=true injected on OpenAI stream, got %+v", sawStreamOpts)
		}

		// When compat_flags.supportsUsageInStreaming=false, stream_options MUST NOT be injected.
		sawStreamOpts = nil
		backend.candidates["default"][0].Provider.CompatFlags = map[string]any{"supportsUsageInStreaming": false}
		req2, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions",
			strings.NewReader(`{"model":"default","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
		req2.Header.Set("Authorization", "Bearer "+runTok)
		req2.Header.Set("Content-Type", "application/json")
		resp2, err := http.DefaultClient.Do(req2)
		if err != nil {
			t.Fatalf("Do #2: %v", err)
		}
		_, _ = io.ReadAll(resp2.Body)
		_ = resp2.Body.Close()
		if sawStreamOpts != nil {
			t.Fatalf("expected stream_options omitted when supportsUsageInStreaming=false, got %+v", sawStreamOpts)
		}
	})

	t.Run("mid_stream_upstream_reset_marks_aborted_estimated", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Content-Length", "99999")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"halfway\"}}]}\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			// Hijack and forcibly close TCP socket mid-stream without EOF/Content-Length completion.
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, err := hj.Hijack(); err == nil {
					_ = conn.Close()
				}
			}
		}))
		defer upstream.Close()

		vault := newTestVault(t)
		tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
		backend := newMockProxyBackend()
		backend.resolved["default"] = &ResolvedModel{
			Alias:         "default",
			UpstreamModel: "gpt-4.1",
			Provider: Provider{
				ID:       "00000000-0000-0000-0000-000000000908",
				Slug:     "openai",
				Protocol: ProtocolOpenAI,
				BaseURL:  upstream.URL + "/v1",
				Enabled:  true,
			},
			APIKey: "sk-test",
		}
		proxy, _ := NewProxyHandler(tokens, backend, WithHTTPClient(upstream.Client()), WithSyncUsage(true))
		gw := httptest.NewServer(proxy)
		defer gw.Close()

		runTok, _ := tokens.Issue(RunTokenClaims{RunID: "run-reset-1", OrgID: "org-1", ModelPolicy: ModelPolicyAny}, 10*time.Minute)
		req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions",
			strings.NewReader(`{"model":"default","stream":true,"messages":[{"role":"user","content":"tell me a story"}]}`))
		req.Header.Set("Authorization", "Bearer "+runTok)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err == nil && resp != nil {
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
		}
		select {
		case rec := <-backend.usageCh:
			if !rec.IsEstimated {
				t.Fatalf("expected IsEstimated=true (aborted=true) on mid-stream upstream reset, got %+v", rec)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for usage record on mid-stream upstream reset")
		}
	})

	t.Run("pre_response_client_cancel_skips_billing", func(t *testing.T) {
		started := make(chan struct{})
		release := make(chan struct{})
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			close(started)
			<-release
		}))
		defer func() {
			close(release)
			upstream.Close()
		}()

		vault := newTestVault(t)
		tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
		backend := newMockProxyBackend()
		backend.resolved["default"] = &ResolvedModel{
			Alias:         "default",
			UpstreamModel: "gpt-4.1",
			Provider: Provider{
				ID:       "00000000-0000-0000-0000-000000000904",
				Slug:     "openai",
				Protocol: ProtocolOpenAI,
				BaseURL:  upstream.URL + "/v1",
				Enabled:  true,
			},
			APIKey: "sk-test",
		}

		proxy, _ := NewProxyHandler(tokens, backend, WithHTTPClient(upstream.Client()), WithSyncUsage(true))
		gw := httptest.NewServer(proxy)
		defer gw.Close()

		runTok, _ := tokens.Issue(RunTokenClaims{RunID: "run-cancel-pre", OrgID: "org-1", ModelPolicy: ModelPolicyAny}, 10*time.Minute)
		ctx, cancel := context.WithCancel(context.Background())
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions",
			bytes.NewBufferString(`{"model":"default","messages":[{"role":"user","content":"hello"}]}`))
		req.Header.Set("Authorization", "Bearer "+runTok)
		req.Header.Set("Content-Type", "application/json")

		done := make(chan struct{})
		go func() {
			defer close(done)
			resp, err := http.DefaultClient.Do(req)
			if err == nil && resp != nil {
				_ = resp.Body.Close()
			}
		}()

		<-started
		cancel()
		<-done
		time.Sleep(50 * time.Millisecond)

		select {
		case rec := <-backend.usageCh:
			t.Fatalf("expected ZERO billing when client canceled before upstream responded, got %+v", rec)
		default:
		}
	})
}

func TestClient_Issue11_EnforcesBudgetAndPII(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":5,"completion_tokens":2}}`))
	}))
	defer upstream.Close()

	backend := newIssue11MockBackend()
	backend.budgetErr = NewGatewayError(ErrCodeQuotaExceeded, "space monthly LLM budget exceeded")
	backend.candidates["default"] = []*ResolvedModel{
		{
			Alias:         "default",
			UpstreamModel: "gpt-4.1",
			Provider: Provider{
				ID:       "00000000-0000-0000-0000-000000000905",
				Slug:     "openai",
				Protocol: ProtocolOpenAI,
				BaseURL:  upstream.URL + "/v1",
				Enabled:  true,
			},
			APIKey: "sk-test",
		},
	}

	cl := NewClient(backend, WithClientHTTP(upstream.Client()))
	_, err := cl.ChatCompletion(context.Background(), ChatRequest{
		OrgID:      "org-1",
		SpaceID:    "space-1",
		UserID:     "user-1",
		ModelAlias: "default",
		Messages:   []ChatMessage{{Role: "user", Content: "hi"}},
	})
	if err == nil {
		t.Fatalf("expected gateway.Client to enforce budget limit and fail")
	}
	if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeQuotaExceeded {
		t.Fatalf("expected ErrCodeQuotaExceeded from gateway.Client, got %v", err)
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("upstream called despite budget exceeded")
	}

	// Now clear budget error and enforce PII block.
	backend.budgetErr = nil
	backend.piiPolicy["space-pii-block"] = PIIPolicyBlock
	_, err = cl.ChatCompletion(context.Background(), ChatRequest{
		OrgID:      "org-1",
		SpaceID:    "space-pii-block",
		UserID:     "user-1",
		ModelAlias: "default",
		Messages:   []ChatMessage{{Role: "user", Content: "My SSN is 123-45-6789 and email is bob@example.com"}},
	})
	if err == nil {
		t.Fatalf("expected gateway.Client to enforce PII block")
	}
	if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodePIIBlocked {
		t.Fatalf("expected ErrCodePIIBlocked from gateway.Client, got %v", err)
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("upstream called despite PII block")
	}

	// Embed must also enforce budget & PII block.
	backend.budgetErr = NewGatewayError(ErrCodeQuotaExceeded, "space monthly LLM budget exceeded")
	if _, err := cl.Embed(context.Background(), EmbedRequest{
		OrgID:      "org-1",
		SpaceID:    "space-1",
		ModelAlias: "default",
		Texts:      []string{"hello world"},
	}); err == nil {
		t.Fatalf("expected gateway.Client.Embed to enforce budget limit")
	} else if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeQuotaExceeded {
		t.Fatalf("expected ErrCodeQuotaExceeded from Embed, got %v", err)
	}
	backend.budgetErr = nil
	if _, err := cl.Embed(context.Background(), EmbedRequest{
		OrgID:      "org-1",
		SpaceID:    "space-pii-block",
		ModelAlias: "default",
		Texts:      []string{"email bob@example.com"},
	}); err == nil {
		t.Fatalf("expected gateway.Client.Embed to enforce PII block")
	} else if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodePIIBlocked {
		t.Fatalf("expected ErrCodePIIBlocked from Embed, got %v", err)
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("upstream called despite Embed budget/PII enforcement")
	}
}

func TestProbeDraft_Issue11_BlocksPrivateLANWhenDisabled(t *testing.T) {
	_, err := ProbeDraft(context.Background(), ProbeDraftInput{
		Protocol: "openai",
		BaseURL:  "http://10.0.0.5:8080/v1",
		Model:    "qwen2.5",
		IsLocal:  true,
	}, NetworkPolicyConfig{AllowPrivateLAN: false})
	if err == nil {
		t.Fatalf("expected ProbeDraft with is_local=true to block RFC1918 LAN scan when AllowPrivateLAN=false")
	}
	if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeSSRFBlocked {
		t.Fatalf("expected ErrCodeSSRFBlocked for draft LAN scan, got %v", err)
	}
}

func TestCheckBudgetLimit_Issue11_SubCentBypassAndCrossOrgAlias_PG17(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()
	vault := newTestVault(t)
	store, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	orgA := "11111111-1111-1111-1111-111111111011"
	orgB := "22222222-2222-2222-2222-222222222011"
	spaceA := "33333333-3333-3333-3333-333333333011"
	userA := "44444444-4444-4444-4444-444444444011"

	cleanup := func() {
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(c, `DELETE FROM llm_usage_logs WHERE org_id IN ($1, $2)`, orgA, orgB)
		_, _ = pool.Exec(c, `DELETE FROM organizations WHERE id IN ($1, $2)`, orgA, orgB)
	}
	cleanup()
	t.Cleanup(cleanup)

	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, 'sec11-org-a', 'Sec11 Org A', 'enterprise', 'USD'),
		       ($2, 'sec11-org-b', 'Sec11 Org B', 'enterprise', 'USD')
	`, orgA, orgB); err != nil {
		t.Fatalf("insert orgs: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy, monthly_budget_cents)
		VALUES ($1, $2, 'department', 'sec11-space', 'Sec11 Space', 'spaces/sec11', 'local_only', 1)
	`, spaceA, orgA); err != nil {
		t.Fatalf("insert space: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, org_id, username, display_name, role, monthly_budget_cents)
		VALUES ($1, $2, 'sec11_user', 'Sec11 User', 'member', 1)
	`, userA, orgA); err != nil {
		t.Fatalf("insert user: %v", err)
	}

	provA, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID:          orgA,
		Slug:           "org-a-secret-prov",
		Name:           "Org A Prov",
		ProviderPreset: "openai",
		APIKey:         "sk-orga-key",
	})
	if err != nil {
		t.Fatalf("CreateProvider orgA: %v", err)
	}

	// 1. Cross-org UpsertAlias MUST fail (orgB cannot bind orgA's provider).
	if _, err := store.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:         orgB,
		Alias:         "stolen",
		ProviderID:    provA.ID,
		UpstreamModel: "gpt-4.1",
	}); err == nil {
		t.Fatalf("SECURITY BUG: orgB succeeded in binding orgA's provider in UpsertAlias")
	}

	// 2. Repeated sub-cent calls (< 5000 micros each, so estimated_cost_cents == 0) MUST trip 1-cent budget (10,000 micros)!
	micros4k := int64(4_000)
	for i := 0; i < 3; i++ {
		if err := store.RecordUsage(ctx, UsageRecord{
			OrgID:            orgA,
			SpaceID:          spaceA,
			UserID:           userA,
			ProviderID:       provA.ID,
			Model:            "gpt-4.1-mini",
			OriginalCurrency: "USD",
			CostMicros:       &micros4k,
		}); err != nil {
			t.Fatalf("RecordUsage #%d: %v", i, err)
		}
	}
	// Total = 12,000 micros >= 1 cent (10,000 micros), while SUM(estimated_cost_cents) == 0.
	err = store.CheckBudgetLimit(ctx, orgA, spaceA, "", "gpt-4.1-mini", 0)
	if err == nil {
		t.Fatalf("SECURITY BUG: sub-cent calls bypassed Space monthly_budget_cents=1 (12,000 micros >= 10,000 micros)")
	}
	if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeQuotaExceeded {
		t.Fatalf("expected ErrCodeQuotaExceeded for Space sub-cent budget, got %v", err)
	}

	err = store.CheckBudgetLimit(ctx, orgA, "", userA, "gpt-4.1-mini", 0)
	if err == nil {
		t.Fatalf("SECURITY BUG: sub-cent calls bypassed User monthly_budget_cents=1 (12,000 micros >= 10,000 micros)")
	}
	if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeQuotaExceeded {
		t.Fatalf("expected ErrCodeQuotaExceeded for User sub-cent budget, got %v", err)
	}

	// Keep errors package referenced cleanly.
	_ = errors.Is
}

func TestSpaceModelPolicyAndRevocationDurabilityHA_Issue11_PG17(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()
	vault := newTestVault(t)
	store, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	orgA := uuid.NewString()
	orgB := uuid.NewString()
	spaceA := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, $3, 'Policy Org A', 'enterprise', 'USD'),
		       ($2, $4, 'Policy Org B', 'enterprise', 'USD')
	`, orgA, orgB, "pol-a-"+orgA[:8], "pol-b-"+orgB[:8]); err != nil {
		t.Fatalf("insert orgs: %v", err)
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(c, `DELETE FROM organizations WHERE id IN ($1, $2)`, orgA, orgB)
		_, _ = pool.Exec(c, `DELETE FROM run_token_revocations WHERE target_id LIKE 'issue11-%'`)
	})
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy)
		VALUES ($1, $2, 'department', $3, 'Local Space', $4, 'local_only')
	`, spaceA, orgA, "pol-sp-"+spaceA[:8], "spaces/pol-"+spaceA[:8]); err != nil {
		t.Fatalf("insert space: %v", err)
	}

	// 1. SpaceModelPolicy returns local_only for valid (orgA, spaceA), and FAILS CLOSED for wrong org, missing space, invalid UUID, and DB error.
	pol, err := store.SpaceModelPolicy(ctx, orgA, spaceA)
	if err != nil || pol != ModelPolicyLocalOnly {
		t.Fatalf("SpaceModelPolicy(orgA, spaceA) = (%q, %v), want (%q, nil)", pol, err, ModelPolicyLocalOnly)
	}
	if _, err := store.SpaceModelPolicy(ctx, orgB, spaceA); !errors.Is(err, ErrNotFound) {
		t.Fatalf("SpaceModelPolicy(wrongOrg, spaceA) must fail closed with ErrNotFound, got %v", err)
	}
	if _, err := store.SpaceModelPolicy(ctx, orgA, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("SpaceModelPolicy(missingSpace) must fail closed with ErrNotFound, got %v", err)
	}
	if _, err := store.SpaceModelPolicy(ctx, orgA, "not-a-uuid"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("SpaceModelPolicy(invalidUUID) must fail closed with ErrInvalid, got %v", err)
	}

	// Closed pool DB error must fail closed for both SpaceModelPolicy and CheckBudgetLimit.
	closedPool, err := pgxpool.New(ctx, pool.Config().ConnString())
	if err != nil {
		t.Fatalf("open temp pool: %v", err)
	}
	closedPool.Close()
	closedStore, _ := NewStore(closedPool, vault)
	if _, err := closedStore.SpaceModelPolicy(ctx, orgA, spaceA); err == nil {
		t.Fatalf("SpaceModelPolicy on DB error MUST fail closed, got nil")
	}
	if err := closedStore.CheckBudgetLimit(ctx, orgA, spaceA, "", "gpt-4.1", 100); err == nil {
		t.Fatalf("CheckBudgetLimit on DB error MUST fail closed, got nil")
	}

	// 2. RunToken revocation persistence across restart + HA ControlBus EventRunRevoked broadcast.
	chName := "fdb_rt_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	busA, err := platformha.NewControlBus(platformha.BusConfig{
		DirectPool: pool,
		NodeID:     "node-a",
		Channel:    chName,
	})
	if err != nil {
		t.Fatalf("NewControlBus A: %v", err)
	}
	busB, err := platformha.NewControlBus(platformha.BusConfig{
		DirectPool: pool,
		NodeID:     "node-b",
		Channel:    chName,
	})
	if err != nil {
		t.Fatalf("NewControlBus B: %v", err)
	}
	if err := busA.Start(ctx); err != nil {
		t.Fatalf("start busA: %v", err)
	}
	defer busA.Close()
	if err := busB.Start(ctx); err != nil {
		t.Fatalf("start busB: %v", err)
	}
	defer busB.Close()
	waitCtx, waitCancel := context.WithTimeout(ctx, 5*time.Second)
	defer waitCancel()
	if err := busA.WaitReady(waitCtx); err != nil {
		t.Fatalf("busA WaitReady: %v", err)
	}
	if err := busB.WaitReady(waitCtx); err != nil {
		t.Fatalf("busB WaitReady: %v", err)
	}

	mgrA, _ := NewRunTokenManager(vault, 10*time.Minute)
	if err := mgrA.AttachPool(ctx, pool); err != nil {
		t.Fatalf("mgrA.AttachPool: %v", err)
	}
	mgrA.SetControlBus(busA)

	mgrB, _ := NewRunTokenManager(vault, 10*time.Minute)
	mgrB.SetControlBus(busB)

	runID := "issue11-run-" + uuid.NewString()[:8]
	userID := "issue11-user-" + uuid.NewString()[:8]
	tokRun, err := mgrA.Issue(RunTokenClaims{RunID: runID, OrgID: orgA, ModelPolicy: ModelPolicyAny}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue run tok: %v", err)
	}
	tokUser, err := mgrA.Issue(RunTokenClaims{RunID: "issue11-u-" + uuid.NewString()[:8], OrgID: orgA, UserID: userID, ModelPolicy: ModelPolicyAny}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue user tok: %v", err)
	}

	// Revoke on node A -> node B must receive EventRunRevoked over HA ControlBus and reject tokRun!
	mgrA.RevokeRun(runID)
	mgrA.RevokeUser(userID)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := mgrB.Verify(tokRun); errors.Is(err, ErrRunTokenRevoked) {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if _, err := mgrB.Verify(tokRun); !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("expected node B to reject tokRun via HA EventRunRevoked broadcast, got %v", err)
	}

	// Simulated process restart: fresh RunTokenManager attached to PG pool MUST still reject both revoked tokens!
	mgrRestarted, _ := NewRunTokenManager(vault, 10*time.Minute)
	if err := mgrRestarted.AttachPool(ctx, pool); err != nil {
		t.Fatalf("mgrRestarted.AttachPool: %v", err)
	}
	if _, err := mgrRestarted.Verify(tokRun); !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("restarted RunTokenManager resurrected revoked run token: got %v", err)
	}
	if _, err := mgrRestarted.Verify(tokUser); !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("restarted RunTokenManager resurrected revoked user token: got %v", err)
	}

	// Verify revokedUsers GC prunes expired entries when clock advances beyond MaxRunTokenTTL.
	now := time.Now().UTC()
	mgrGC, _ := NewRunTokenManager(vault, 10*time.Minute)
	mgrGC.SetClock(func() time.Time { return now })
	mgrGC.RevokeUser("gc-user-1")
	now = now.Add(MaxRunTokenTTL + 2*time.Minute)
	mgrGC.RevokeUser("gc-user-2")
	mgrGC.mu.RLock()
	_, staleExists := mgrGC.revokedUsers["gc-user-1"]
	mgrGC.mu.RUnlock()
	if staleExists {
		t.Fatalf("expected stale revokedUsers entry to be garbage collected after MaxRunTokenTTL")
	}
}
