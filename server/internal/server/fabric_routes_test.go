package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

type stubFabricRunner struct {
	engine            string
	supportsLocalOnly bool
}

func (r stubFabricRunner) Engine() string { return r.engine }
func (r stubFabricRunner) Capabilities() conversations.RunnerCapabilities {
	return conversations.RunnerCapabilities{
		Engine:            r.engine,
		DisplayName:       r.engine,
		Protocol:          "pi-rpc",
		BillingMode:       conversations.BillingModeBYOK,
		SupportsStreaming: true,
		SupportsLocalOnly: r.supportsLocalOnly,
		Locality:          conversations.LocalityServerProcess,
	}
}
func (r stubFabricRunner) Probe(_ context.Context) conversations.ProbeResult {
	return conversations.ProbeResult{
		Available: true,
		AuthReady: true,
		Version:   "test-1.0",
		Caps:      r.Capabilities(),
	}
}
func (r stubFabricRunner) Run(_ context.Context, _ conversations.RunRequest, emit func(conversations.RunEvent)) (conversations.RunResult, error) {
	if emit != nil {
		emit(conversations.RunEvent{Type: conversations.RunEventTextDelta, Delta: "ok"})
	}
	return conversations.RunResult{ContentMD: "ok"}, nil
}

func TestFabricCatalogPasteDraftProbeDiscoverAndStaticIcons(t *testing.T) {
	dir := t.TempDir()

	// Build a minimal SPA dist directory with index.html and a single provider icon.
	distDir := filepath.Join(dir, "dist")
	iconsDir := filepath.Join(distDir, "provider-icons")
	if err := os.MkdirAll(iconsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte("<html><!--FDBASE_BRAND--><body>SPA</body></html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(iconsDir, "openai.svg"), []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`), 0o644); err != nil {
		t.Fatal(err)
	}

	// Local mock upstream for draft probe and draft discover.
	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"chatcmpl-probe","choices":[{"message":{"role":"assistant","content":"hi"}}]}`))
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen2.5:14b","owned_by":"local"},{"id":"deepseek-r1:14b","owned_by":"local"}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockUpstream.Close()

	reg := conversations.NewRunnerRegistry(
		conversations.WithLocalDiscovery(func(context.Context) []conversations.ProbeResult { return nil }),
	)
	_ = reg.Register(stubFabricRunner{engine: "pi", supportsLocalOnly: true})

	r, _ := server.NewTestRouter(server.TestDeps{
		Config:         config.Config{Port: "18080", DataDir: dir, WebDistDir: distDir},
		RunnerRegistry: reg,
		LocalModelProbe: func(context.Context) []conversations.RemoteLocalModel {
			return []conversations.RemoteLocalModel{
				{
					Engine:   "ollama",
					BaseURL:  "http://127.0.0.1:11434/v1",
					Protocol: "openai",
					Status:   "online",
					Models:   []string{"qwen2.5:14b"},
				},
			}
		},
	})

	// 1. GET /api/v1/gateway/catalog
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/gateway/catalog?limit=10", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("catalog expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var catResp struct {
		Items        []gateway.CatalogEntry `json:"items"`
		Total        int                    `json:"total"`
		CuratedCount int                    `json:"curated_count"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &catResp); err != nil {
		t.Fatalf("decode catalog: %v", err)
	}
	if catResp.Total < 220 || catResp.CuratedCount < 50 || len(catResp.Items) != 10 {
		t.Fatalf("unexpected catalog counts: total=%d curated=%d items=%d", catResp.Total, catResp.CuratedCount, len(catResp.Items))
	}

	// Filtered search by query & region
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/gateway/catalog?q=deepseek&region=cn", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("catalog filtered expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var filteredCat struct {
		Items []gateway.CatalogEntry `json:"items"`
		Total int                    `json:"total"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &filteredCat)
	if filteredCat.Total == 0 || filteredCat.Items[0].Slug != "deepseek" {
		t.Fatalf("expected deepseek in filtered catalog, got %+v", filteredCat)
	}

	// 2. POST /api/v1/gateway/providers/parse-paste (valid key pool -> never echoes plaintext key)
	secret1 := "sk-ant-api03-supersecretvalue1234567890"
	secret2 := "sk-ant-api03-secondsecretvalue0987654321"
	pasteReqBody, _ := json.Marshal(map[string]string{"raw": secret1 + "\n" + secret2})
	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/parse-paste", bytes.NewReader(pasteReqBody))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("parse-paste expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), secret1) || strings.Contains(rec.Body.String(), secret2) {
		t.Fatalf("parse-paste leaked plaintext secret in response: %s", rec.Body.String())
	}
	var pasteOut gateway.PasteParseResult
	_ = json.Unmarshal(rec.Body.Bytes(), &pasteOut)
	if pasteOut.ProviderSlug != "anthropic" || pasteOut.KeyCount != 2 || !pasteOut.HasAPIKey {
		t.Fatalf("unexpected parse-paste output: %+v", pasteOut)
	}

	// Invalid paste returns frozen GatewayError envelope
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/parse-paste", strings.NewReader(`{"raw":"   "}`))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid parse-paste expected 400, got %d: %s", rec.Code, rec.Body.String())
	}
	var errEnv map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &errEnv)
	if errEnv["ok"] != false || errEnv["code"] != gateway.ErrCodeInvalidPasteInput {
		t.Fatalf("expected frozen INVALID_PASTE_INPUT envelope, got: %s", rec.Body.String())
	}

	// 3. POST /api/v1/gateway/providers/probe — rejects provider_id with 403 SSRF_BLOCKED
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/probe", strings.NewReader(`{"provider_id":"00000000-0000-0000-0000-000000000099","protocol":"openai","base_url":"https://api.openai.com/v1","model":"gpt-4o-mini"}`))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("draft probe with provider_id expected 403, got %d: %s", rec.Code, rec.Body.String())
	}
	errEnv = nil
	_ = json.Unmarshal(rec.Body.Bytes(), &errEnv)
	if errEnv["ok"] != false || errEnv["code"] != gateway.ErrCodeSSRFBlocked {
		t.Fatalf("expected SSRF_BLOCKED envelope, got: %s", rec.Body.String())
	}

	// Draft probe against local httptest server with is_local=true succeeds
	draftProbeBody, _ := json.Marshal(map[string]any{
		"protocol": "openai",
		"base_url": mockUpstream.URL + "/v1",
		"api_key":  "sk-local-test",
		"model":    "qwen2.5:14b",
		"is_local": true,
	})
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/probe", bytes.NewReader(draftProbeBody))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("draft probe local expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var probeRes gateway.ProbeModelResult
	_ = json.Unmarshal(rec.Body.Bytes(), &probeRes)
	if !probeRes.OK || probeRes.HealthStatus != gateway.HealthStatusHealthy {
		t.Fatalf("expected healthy probe result, got: %+v", probeRes)
	}

	// 4. POST /api/v1/gateway/providers/discover — rejects provider_id with 403 SSRF_BLOCKED
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/discover", strings.NewReader(`{"provider_id":"00000000-0000-0000-0000-000000000099","protocol":"openai","base_url":"https://api.openai.com/v1"}`))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("draft discover with provider_id expected 403, got %d: %s", rec.Code, rec.Body.String())
	}
	errEnv = nil
	_ = json.Unmarshal(rec.Body.Bytes(), &errEnv)
	if errEnv["ok"] != false || errEnv["code"] != gateway.ErrCodeSSRFBlocked {
		t.Fatalf("expected SSRF_BLOCKED envelope on draft discover, got: %s", rec.Body.String())
	}

	// Draft discover against local httptest server with is_local=true succeeds
	draftDiscBody, _ := json.Marshal(map[string]any{
		"protocol": "openai",
		"base_url": mockUpstream.URL + "/v1",
		"is_local": true,
	})
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/discover", bytes.NewReader(draftDiscBody))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("draft discover local expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var discRes gateway.DiscoverModelsResult
	_ = json.Unmarshal(rec.Body.Bytes(), &discRes)
	if !discRes.OK || len(discRes.Models) != 2 {
		t.Fatalf("expected 2 discovered models, got: %+v", discRes)
	}

	// 5. GET /api/v1/runtimes returns server engines + host local_models
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/runtimes", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("runtimes expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var rtResp struct {
		ModelPolicy string                           `json:"model_policy"`
		Items       []conversations.RuntimeInfo      `json:"items"`
		LocalModels []conversations.RemoteLocalModel `json:"local_models"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &rtResp)
	if len(rtResp.Items) == 0 || rtResp.Items[0].Engine != "pi" || len(rtResp.LocalModels) != 1 || rtResp.LocalModels[0].Engine != "ollama" {
		t.Fatalf("unexpected runtimes response: %+v", rtResp)
	}

	// 6. Static /provider-icons/* serving & non-SPA 404 guarantee
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/provider-icons/openai.svg", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "<svg") {
		t.Fatalf("expected 200 SVG for /provider-icons/openai.svg, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("expected immutable Cache-Control header, got %q", rec.Header().Get("Cache-Control"))
	}

	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/provider-icons/missing-icon-xyz.svg", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing provider icon must return 404 (never SPA index.html), got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestFabricFullStackPG17_GatewayOptimisticLockAliasDeleteRuntimesAndReverseWS(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 fabric full-stack test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_fabric_" + hex.EncodeToString(rnd[:])

	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	testDSN := u.String()

	pool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("kernel migrate: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}
	if err := storage.EnsureMonthlyPartitions(ctx, pool, time.Now().UTC()); err != nil {
		t.Fatalf("partitions: %v", err)
	}

	dir := t.TempDir()
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{DataDir: dir, DisableEnv: true})
	if err != nil {
		t.Fatal(err)
	}
	eventBus := drivers.NewMemoryEventBus()
	defer func() { _ = eventBus.Close() }()

	authSvc := auth.NewService(pool, eventBus)
	gwStore, err := gateway.NewStore(pool, vault)
	if err != nil {
		t.Fatal(err)
	}
	runTokens, err := gateway.NewRunTokenManager(vault, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	gwProxy, err := gateway.NewProxyHandler(runTokens, gwStore, gateway.WithSyncUsage(true))
	if err != nil {
		t.Fatal(err)
	}

	devMod, err := devstudio.NewModule(devstudio.ServiceConfig{
		Pool:         pool,
		DirectPool:   pool,
		Vault:        vault,
		EventBus:     eventBus,
		ArtifactsDir: filepath.Join(dir, "apps"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := devMod.Init(ctx, nil); err != nil {
		t.Fatal(err)
	}
	devSvc := devMod.Service()

	var nodeHub *bridge.ComputeNodeWSHub
	nodeHub = bridge.NewComputeNodeWSHub(
		bridge.WithOnNodeCapabilities(func(nCtx context.Context, node conversations.OnlineComputeNode) {
			agents := make([]devstudio.InstalledAgentInfo, 0, len(node.InstalledAgents))
			for _, a := range node.InstalledAgents {
				agents = append(agents, devstudio.InstalledAgentInfo{
					ID:          a.ID,
					DisplayName: a.DisplayName,
					Available:   a.Available,
					Version:     a.Version,
					Protocol:    a.Protocol,
					AuthReady:   a.AuthReady,
				})
			}
			models := make([]devstudio.LocalModelServerInfo, 0, len(node.LocalModels))
			for _, m := range node.LocalModels {
				models = append(models, devstudio.LocalModelServerInfo{
					Engine:   m.Engine,
					BaseURL:  m.BaseURL,
					Protocol: m.Protocol,
					Status:   m.Status,
					Models:   m.Models,
				})
			}
			_, _ = devSvc.UpdateNodeCapabilities(nCtx, node.Slug, devstudio.UpdateNodeCapabilitiesInput{
				Name:            node.Name,
				Kind:            node.Kind,
				Transport:       devstudio.NodeTransportReverseWS,
				InstalledAgents: agents,
				LocalModels:     models,
				Status:          devstudio.NodeStatusOnline,
			})
		}),
	)
	defer func() { _ = nodeHub.Close() }()

	reg := conversations.NewRunnerRegistry(
		conversations.WithNodeBridge(nodeHub),
		conversations.WithLocalDiscovery(func(context.Context) []conversations.ProbeResult { return nil }),
		conversations.WithSpacePolicyResolver(func(pCtx context.Context, spaceID string) (string, error) {
			if p, ok := auth.PrincipalFromContext(pCtx); ok && strings.TrimSpace(p.Org.ID) != "" {
				return gwStore.SpaceModelPolicy(pCtx, p.Org.ID, spaceID)
			}
			return storage.NewPostgresStore(pool).GetSpaceModelPolicy(pCtx, spaceID)
		}),
	)
	_ = reg.Register(stubFabricRunner{engine: "pi", supportsLocalOnly: true})
	_ = reg.Register(stubFabricRunner{engine: "acp:codex", supportsLocalOnly: false})

	convStore := conversations.NewPGStore(pool)
	convHub := conversations.NewHub(0)
	memAdm := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: 4096})
	convSvc := conversations.NewService(convStore, convHub, memAdm, reg)

	// Mock local LLM upstream for saved provider probe + discover + Gemini gateway proxy.
	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/chat/completions":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"chatcmpl-saved","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"llama3.3:8b","owned_by":"ollama"}]}`))
		case strings.Contains(r.URL.Path, ":generateContent"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"candidates":[{"content":{"role":"model","parts":[{"text":"gemini ok"}]}}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":2}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockUpstream.Close()

	router, _ := server.NewTestRouter(server.TestDeps{
		Config:         config.Config{Port: "18080", DataDir: dir},
		DBPool:         pool,
		Store:          storage.NewPostgresStore(pool),
		Auth:           authSvc,
		Gateway:        gwStore,
		RunTokens:      runTokens,
		GatewayProxy:   gwProxy,
		Conversations:  convSvc,
		RunnerRegistry: reg,
		ComputeNodeHub: nodeHub,
		DevStudio:      devSvc,
		LocalModelProbe: func(context.Context) []conversations.RemoteLocalModel {
			return []conversations.RemoteLocalModel{}
		},
	})

	ts := httptest.NewServer(router)
	defer ts.Close()

	// 1. Pre-bootstrap uninitialized state allows parse-paste and runtimes (without remote nodes)
	resp, err := http.Post(ts.URL+"/api/v1/gateway/providers/parse-paste", "application/json", strings.NewReader(`{"raw":"sk-or-v1-test1234567890abcdef"}`))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("uninitialized parse-paste expected 200, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	resp, err = http.Get(ts.URL + "/api/v1/runtimes")
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("uninitialized runtimes expected 200, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// 2. Bootstrap setup with owner + initial provider (gemini protocol + extra_headers)
	bootBody, _ := json.Marshal(map[string]any{
		"org_name": "Fabric Org",
		"mode":     "enterprise",
		"username": "owner",
		"password": "StrongPassword123!",
		"provider": map[string]any{
			"preset_slug":   "gemini-local",
			"name":          "Gemini Local",
			"protocol":      "gemini",
			"base_url":      mockUpstream.URL + "/v1beta",
			"api_key":       "AIzaSy-test-key-1234567890",
			"is_local":      true,
			"extra_headers": map[string]string{"X-Test-Header": "ok"},
			"default_model": "gemini-2.5-flash",
		},
	})
	resp, err = http.Post(ts.URL+"/api/v1/setup/bootstrap", "application/json", bytes.NewReader(bootBody))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap expected 201, got %d", resp.StatusCode)
	}
	var bootOut struct {
		Org             auth.Organization `json:"org"`
		User            auth.User         `json:"user"`
		PersonalSpaceID string            `json:"personal_space_id"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&bootOut)
	_ = resp.Body.Close()

	// After initialization, unauthenticated parse-paste and runtimes must return 401
	resp, err = http.Get(ts.URL + "/api/v1/runtimes")
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("post-bootstrap unauthenticated runtimes expected 401, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// Create owner PAT and member PAT
	ownerPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "owner-pat", []string{"*"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	memberUser, err := authSvc.CreateUser(ctx, bootOut.User, auth.CreateUserInput{
		Username:    "alice",
		DisplayName: "Alice",
		Password:    "MemberPass123!",
		Role:        auth.RoleMember,
	})
	if err != nil {
		t.Fatal(err)
	}
	memberPAT, err := authSvc.CreateAPIToken(ctx, memberUser, "member-pat", []string{"*"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	doAuthJSON := func(token, method, path string, body any) (*http.Response, []byte) {
		var rdr *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req, _ := http.NewRequest(method, ts.URL+path, rdr)
		req.Header.Set("Authorization", "Bearer "+token)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		defer res.Body.Close()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(res.Body)
		return res, buf.Bytes()
	}

	// 3. Test Gemini data plane mount (/gateway/gemini/v1beta/*)
	runTok, err := runTokens.Issue(gateway.RunTokenClaims{
		RunID:       "run-gemini-1",
		OrgID:       bootOut.Org.ID,
		ModelPolicy: gateway.ModelPolicyAny,
	}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	gReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/gateway/gemini/v1beta/models/default:generateContent", strings.NewReader(`{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`))
	gReq.Header.Set("x-goog-api-key", runTok)
	gReq.Header.Set("Content-Type", "application/json")
	gResp, err := http.DefaultClient.Do(gReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = gResp.Body.Close()
	if gResp.StatusCode != http.StatusOK {
		t.Fatalf("gemini gateway proxy expected 200, got %d", gResp.StatusCode)
	}

	// 4. Create local OpenAI provider, probe, discover, PATCH with optimistic lock, PUT & DELETE alias
	res, raw := doAuthJSON(ownerPAT.RawToken, http.MethodPost, "/api/v1/gateway/providers", map[string]any{
		"slug":       "local-vllm",
		"name":       "Local vLLM",
		"protocol":   "openai",
		"auth_mode":  "none",
		"base_url":   mockUpstream.URL + "/v1",
		"is_local":   true,
		"compat_flags": map[string]any{
			"supportsDeveloperRole": true,
		},
	})
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("create provider expected 201, got %d: %s", res.StatusCode, string(raw))
	}
	var prov gateway.Provider
	_ = json.Unmarshal(raw, &prov)

	// Saved provider probe
	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodPost, "/api/v1/gateway/providers/"+prov.ID+"/probe", map[string]any{
		"model": "llama3.3:8b",
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("saved probe expected 200, got %d: %s", res.StatusCode, string(raw))
	}

	// Saved provider discover
	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodPost, "/api/v1/gateway/providers/"+prov.ID+"/discover", nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("saved discover expected 200, got %d: %s", res.StatusCode, string(raw))
	}

	// PATCH with matching expected_revision -> 200 & revision increments
	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodPatch, "/api/v1/gateway/providers/"+prov.ID, map[string]any{
		"name":              "Local vLLM Updated",
		"expected_revision": prov.Revision,
		"request_options":   map[string]any{"transport": "sse"},
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("patch provider expected 200, got %d: %s", res.StatusCode, string(raw))
	}
	var updatedProv gateway.Provider
	_ = json.Unmarshal(raw, &updatedProv)
	if updatedProv.Revision != prov.Revision+1 || updatedProv.Name != "Local vLLM Updated" {
		t.Fatalf("unexpected patched provider: %+v", updatedProv)
	}

	// PATCH with stale expected_revision -> 409 SETTINGS_CONFLICT frozen envelope
	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodPatch, "/api/v1/gateway/providers/"+prov.ID, map[string]any{
		"name":              "Should Fail",
		"expected_revision": prov.Revision,
	})
	if res.StatusCode != http.StatusConflict {
		t.Fatalf("stale patch expected 409, got %d: %s", res.StatusCode, string(raw))
	}
	var conflictEnv map[string]any
	_ = json.Unmarshal(raw, &conflictEnv)
	if conflictEnv["ok"] != false || conflictEnv["code"] != gateway.ErrCodeSettingsConflict {
		t.Fatalf("expected SETTINGS_CONFLICT envelope, got: %s", string(raw))
	}

	// PUT alias with fallback_chain + routing_strategy + limits, then DELETE alias
	rpm := 60
	budget := int64(5_000_000)
	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodPut, "/api/v1/gateway/aliases", map[string]any{
		"alias":               "reasoning",
		"provider_id":         prov.ID,
		"upstream_model":      "llama3.3:8b",
		"routing_strategy":    "failover",
		"rate_limit_rpm":      rpm,
		"daily_budget_micros": budget,
		"pricing_currency":    "CNY",
		"fallback_chain": []map[string]any{
			{"provider_id": prov.ID, "model": "llama3.3:8b"},
		},
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("upsert alias expected 200, got %d: %s", res.StatusCode, string(raw))
	}
	var aliasOut gateway.ModelAlias
	_ = json.Unmarshal(raw, &aliasOut)
	if aliasOut.RoutingStrategy != "failover" || aliasOut.PricingCurrency != "CNY" || len(aliasOut.FallbackChain) != 1 {
		t.Fatalf("unexpected alias output: %+v", aliasOut)
	}

	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodDelete, "/api/v1/gateway/aliases/reasoning", nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("delete alias expected 200, got %d: %s", res.StatusCode, string(raw))
	}
	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodDelete, "/api/v1/gateway/aliases/reasoning", nil)
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("delete missing alias expected 404, got %d: %s", res.StatusCode, string(raw))
	}
	var notFoundEnv map[string]any
	_ = json.Unmarshal(raw, &notFoundEnv)
	if notFoundEnv["ok"] != false || notFoundEnv["code"] != gateway.ErrCodeAliasNotFound {
		t.Fatalf("expected ALIAS_NOT_FOUND envelope, got: %s", string(raw))
	}

	// 5. GET /api/v1/runtimes with local_only space annotates allowed_in_space
	if _, err := pool.Exec(ctx, `UPDATE spaces SET model_policy = 'local_only' WHERE id = $1::uuid`, bootOut.PersonalSpaceID); err != nil {
		t.Fatal(err)
	}
	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodGet, "/api/v1/runtimes?space_id="+bootOut.PersonalSpaceID, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("runtimes local_only expected 200, got %d: %s", res.StatusCode, string(raw))
	}
	var rtLocalResp struct {
		ModelPolicy string                      `json:"model_policy"`
		Items       []conversations.RuntimeInfo `json:"items"`
	}
	_ = json.Unmarshal(raw, &rtLocalResp)
	if rtLocalResp.ModelPolicy != "local_only" {
		t.Fatalf("expected model_policy=local_only, got %q", rtLocalResp.ModelPolicy)
	}
	foundPiAllowed := false
	foundCodexBlocked := false
	for _, it := range rtLocalResp.Items {
		if it.Engine == "pi" && it.AllowedInSpace {
			foundPiAllowed = true
		}
		if it.Engine == "acp:codex" && !it.AllowedInSpace && it.BlockedReason == "LOCAL_ONLY_VIOLATION" {
			foundCodexBlocked = true
		}
	}
	if !foundPiAllowed || !foundCodexBlocked {
		t.Fatalf("expected pi allowed and acp:codex blocked in local_only space, got: %+v", rtLocalResp.Items)
	}

	// 6. Compute node enroll (member personal OK, member org 403), heartbeat with node_token, and Reverse WS tunnel
	res, raw = doAuthJSON(memberPAT.RawToken, http.MethodPost, "/api/v1/compute-nodes/enroll", map[string]any{
		"slug":  "org-gpu-forbidden",
		"scope": "org",
	})
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("member enrolling org node expected 403, got %d: %s", res.StatusCode, string(raw))
	}

	res, raw = doAuthJSON(memberPAT.RawToken, http.MethodPost, "/api/v1/compute-nodes/enroll", map[string]any{
		"slug":  "alice-macbook",
		"name":  "Alice MacBook",
		"scope": "personal",
	})
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("member enroll personal node expected 201, got %d: %s", res.StatusCode, string(raw))
	}
	var enrolled devstudio.EnrollComputeNodeResult
	_ = json.Unmarshal(raw, &enrolled)
	if !strings.HasPrefix(enrolled.NodeToken, devstudio.NodeTokenPrefix) || enrolled.WSPath != "/api/v1/compute-nodes/alice-macbook/ws" {
		t.Fatalf("unexpected enroll result: %+v", enrolled)
	}

	// Heartbeat with Bearer <node_token> on both canonical and /devstudio alias paths
	res, raw = doAuthJSON(enrolled.NodeToken, http.MethodPost, "/api/v1/compute-nodes/heartbeat", map[string]any{
		"slug":      "alice-macbook",
		"transport": "reverse_ws",
		"installed_agents": []map[string]any{
			{"id": "opencode", "available": true, "auth_ready": true, "version": "1.2.3"},
		},
		"local_models": []map[string]any{
			{"engine": "mlx", "status": "online", "models": []string{"qwen2.5-coder-32b"}},
		},
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("node_token heartbeat expected 200, got %d: %s", res.StatusCode, string(raw))
	}
	res, raw = doAuthJSON(enrolled.NodeToken, http.MethodPost, "/api/v1/devstudio/compute-nodes/heartbeat", map[string]any{
		"slug":      "alice-macbook",
		"transport": "reverse_ws",
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("devstudio alias node_token heartbeat expected 200, got %d: %s", res.StatusCode, string(raw))
	}

	// Reverse WS dial: bad token -> 401
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + enrolled.WSPath
	_, badResp, dialErr := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer fdbnode_invalidtokenvalue1234567890"}},
	})
	if dialErr == nil || (badResp != nil && badResp.StatusCode != http.StatusUnauthorized) {
		t.Fatalf("expected 401 on invalid node_token WS dial, err=%v resp=%v", dialErr, badResp)
	}

	// Reverse WS dial: valid node_token -> upgraded + node.register_capabilities populates /api/v1/runtimes
	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + enrolled.NodeToken}},
	})
	if err != nil {
		t.Fatalf("valid node_token WS dial failed: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "done")

	regFrame := bridge.NodeRPCFrame{
		JSONRPC: "2.0",
		ID:      json.RawMessage(`"cap-1"`),
		Method:  bridge.MethodNodeRegisterCapabilities,
		Params: json.RawMessage(`{
			"slug":"alice-macbook",
			"name":"Alice MacBook",
			"kind":"desktop_local",
			"installed_agents":[{"id":"opencode","display_name":"OpenCode","available":true,"auth_ready":true,"version":"1.2.3","protocol":"acp-stdio"}],
			"local_models":[{"engine":"mlx","status":"online","models":["qwen2.5-coder-32b"]}]
		}`),
	}
	regBytes, _ := json.Marshal(regFrame)
	if err := wsConn.Write(ctx, websocket.MessageText, regBytes); err != nil {
		t.Fatalf("write register_capabilities: %v", err)
	}
	_, ackBytes, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("read register_capabilities ack: %v", err)
	}
	if !strings.Contains(string(ackBytes), `"ok":true`) {
		t.Fatalf("expected ok ack from hub, got: %s", string(ackBytes))
	}

	// Member sees her online personal compute node in GET /api/v1/runtimes
	res, raw = doAuthJSON(memberPAT.RawToken, http.MethodGet, "/api/v1/runtimes", nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("member runtimes expected 200, got %d: %s", res.StatusCode, string(raw))
	}
	if !strings.Contains(string(raw), "alice-macbook") || !strings.Contains(string(raw), "acp:opencode") {
		t.Fatalf("expected online node alice-macbook and acp:opencode in runtimes, got: %s", string(raw))
	}

	// 7. POST /api/v1/conversations/{id}/messages forwards engine + compute_node_id
	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_id": bootOut.PersonalSpaceID,
		"title":    "Fabric Engine Test",
	})
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("create conversation expected 201, got %d: %s", res.StatusCode, string(raw))
	}
	var conv conversations.Conversation
	_ = json.Unmarshal(raw, &conv)

	res, raw = doAuthJSON(ownerPAT.RawToken, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", map[string]any{
		"content": "hello from fabric",
		"engine":  "pi",
	})
	if res.StatusCode != http.StatusAccepted {
		t.Fatalf("send conversation message expected 202, got %d: %s", res.StatusCode, string(raw))
	}
	var sendOut conversations.SendUserMessageResult
	_ = json.Unmarshal(raw, &sendOut)
	if sendOut.Run == nil || sendOut.Run.Engine != "pi" {
		t.Fatalf("expected run with engine=pi, got: %+v", sendOut)
	}
}
