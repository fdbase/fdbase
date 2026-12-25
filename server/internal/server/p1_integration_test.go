package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/refinery"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformmem "github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/server"
	"github.com/fdbase/fdbase/server/internal/storage"
)

type p1TestEnv struct {
	pool        *pgxpool.Pool
	dataDir     string
	vault       *platformcrypto.Vault
	eventBus    *drivers.MemoryEventBus
	kbVFS       *kb.VFSService
	kbRefinery  *refinery.RefineryService
	kbSearch    *kb.SearchService
	srv         *httptest.Server
	ownerCookie string
	orgID       string
	spaceSlug   string
}

func setupP1TestEnv(t *testing.T, extRefinery *refinery.ExternalRefineryClient) *p1TestEnv {
	t.Helper()

	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 P1 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_p1test_" + hex.EncodeToString(rnd[:])

	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		if _, dropErr := adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB)); dropErr != nil {
			t.Errorf("drop isolated test db %s: %v", tempDB, dropErr)
		}
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	testDSN := u.String()

	pool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("connect test pool: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("migrate temp db: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}
	if err := storage.EnsureMonthlyPartitions(ctx, pool, time.Now().UTC()); err != nil {
		t.Fatalf("ensure monthly partitions: %v", err)
	}

	dataDir := t.TempDir()
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
		DataDir:   dataDir,
	})
	if err != nil {
		t.Fatalf("init vault: %v", err)
	}

	evBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = evBus.Close() })

	memAdmission := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: 4096})
	pgStore := storage.NewPostgresStore(pool)
	authSvc := auth.NewService(pool, evBus)
	brandMgr := brand.NewManager(dataDir)

	kbVFS, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   dataDir,
		Pool:      pool,
		EventBus:  evBus,
		Admission: memAdmission,
	})
	if err != nil {
		t.Fatalf("init kbVFS: %v", err)
	}
	t.Cleanup(func() { _ = kbVFS.Close() })

	kbRefinery, err := refinery.NewRefineryService(refinery.RefineryConfig{
		DataDir:        dataDir,
		VFS:            kbVFS,
		EventBus:       evBus,
		Admission:      memAdmission,
		ExternalClient: extRefinery,
	})
	if err != nil {
		t.Fatalf("init kbRefinery: %v", err)
	}
	t.Cleanup(func() { _ = kbRefinery.Close() })

	kbSearch := kb.NewSearchService(pool)

	cfg := config.Config{
		DataDir:   dataDir,
		PublicURL: "http://127.0.0.1",
	}
	router, _ := server.NewTestRouter(server.TestDeps{
		Config:     cfg,
		Store:      pgStore,
		Auth:       authSvc,
		Brand:      brandMgr,
		KBVFS:      kbVFS,
		KBRefinery: kbRefinery,
		KBSearch:   kbSearch,
		EventBus:   evBus,
	})
	srv := httptest.NewServer(router)
	t.Cleanup(srv.Close)

	bootBody := `{"org_name":"P1 Test Org","mode":"enterprise","username":"p1owner","email":"p1owner@example.com","password":"StrongPassword123!"}`
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/api/v1/setup/bootstrap", strings.NewReader(bootBody))
	if err != nil {
		t.Fatalf("new bootstrap req: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", srv.URL)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("bootstrap request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("bootstrap status=%d body=%s", resp.StatusCode, string(raw))
	}
	var bootOut struct {
		Org struct {
			ID string `json:"id"`
		} `json:"org"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&bootOut); err != nil {
		t.Fatalf("decode bootstrap: %v", err)
	}

	var cookieVal string
	for _, c := range resp.Cookies() {
		if c.Name == auth.SessionCookieName {
			cookieVal = c.Name + "=" + c.Value
			break
		}
	}
	if cookieVal == "" {
		t.Fatalf("bootstrap did not set %s cookie", auth.SessionCookieName)
	}

	return &p1TestEnv{
		pool:        pool,
		dataDir:     dataDir,
		vault:       vault,
		eventBus:    evBus,
		kbVFS:       kbVFS,
		kbRefinery:  kbRefinery,
		kbSearch:    kbSearch,
		srv:         srv,
		ownerCookie: cookieVal,
		orgID:       bootOut.Org.ID,
		spaceSlug:   "org-all",
	}
}

func (e *p1TestEnv) doJSON(t *testing.T, method, path string, body any) (*http.Response, []byte) {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal json body: %v", err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.srv.URL+path, r)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, path, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Cookie", e.ownerCookie)
	req.Header.Set("Origin", e.srv.URL)
	resp, err := e.srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do request %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response %s %s: %v", method, path, err)
	}
	return resp, raw
}

func TestP1_ConfigLoad_RefineryAndASREnvVars(t *testing.T) {
	t.Setenv("FDBASE_REFINERY_URL", "http://127.0.0.1:5001")
	t.Setenv("FDBASE_REFINERY_API_KEY", "ref-key-test")
	t.Setenv("FDBASE_REFINERY_ENGINE", "Docling")
	t.Setenv("FDBASE_ASR_URL", "http://127.0.0.1:8000")
	t.Setenv("FDBASE_ASR_API_KEY", "asr-key-test")
	t.Setenv("FDBASE_ASR_MODEL", "whisper-large-v3")

	cfg := config.Load()
	if cfg.RefineryURL != "http://127.0.0.1:5001" {
		t.Fatalf("unexpected RefineryURL=%q", cfg.RefineryURL)
	}
	if cfg.RefineryAPIKey != "ref-key-test" {
		t.Fatalf("unexpected RefineryAPIKey=%q", cfg.RefineryAPIKey)
	}
	if cfg.RefineryEngine != "docling" {
		t.Fatalf("expected lowercased RefineryEngine=docling, got %q", cfg.RefineryEngine)
	}
	if cfg.ASRURL != "http://127.0.0.1:8000" {
		t.Fatalf("unexpected ASRURL=%q", cfg.ASRURL)
	}
	if cfg.ASRAPIKey != "asr-key-test" {
		t.Fatalf("unexpected ASRAPIKey=%q", cfg.ASRAPIKey)
	}
	if cfg.ASRModel != "whisper-large-v3" {
		t.Fatalf("unexpected ASRModel=%q", cfg.ASRModel)
	}
}

func TestP1_ExternalDoclingRefinery_BBoxPersistAndSearch_PG17(t *testing.T) {
	var failMode atomic.Bool
	var authSeen atomic.Value
	var reqCount atomic.Int32

	doclingSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqCount.Add(1)
		authSeen.Store(r.Header.Get("Authorization"))
		if failMode.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"docling temporarily overloaded"}`))
			return
		}
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if _, _, err := r.FormFile("files"); err != nil {
			if _, _, errLegacy := r.FormFile("file"); errLegacy != nil {
				http.Error(w, "missing file", http.StatusBadRequest)
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"engine":   "docling",
			"markdown": "# Q2 Supplier Pricing\n\nUnit price for Titan Servo Controller is $418.50 with 28% gross margin guarantee.",
			"anchors": []map[string]any{
				{
					"page":        2,
					"bbox":        []float64{0.12, 0.34, 0.88, 0.46},
					"snippet":     "Titan Servo Controller is $418.50",
					"chunk_index": 0,
				},
			},
		})
	}))
	t.Cleanup(doclingSrv.Close)

	extClient, err := refinery.NewExternalRefineryClient(refinery.ExternalRefineryConfig{
		BaseURL:              doclingSrv.URL,
		APIKey:               "docling-p1-secret",
		Engine:               refinery.RefineryEngineDocling,
		AllowPrivateLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewExternalRefineryClient: %v", err)
	}

	env := setupP1TestEnv(t, extClient)
	ctx := context.Background()

	// 1) Write a PDF into space VFS and refine through external mock Docling.
	pdfBytes := []byte("%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n")
	if _, err := env.kbVFS.WriteFile(ctx, env.spaceSlug, "specs/q2-pricing.pdf", pdfBytes, "application/pdf", ""); err != nil {
		t.Fatalf("write pdf to VFS: %v", err)
	}
	res, err := env.kbRefinery.RefineFileDetailed(ctx, env.spaceSlug, "specs/q2-pricing.pdf")
	if err != nil {
		t.Fatalf("RefineFileDetailed: %v", err)
	}
	if res.Fallback {
		t.Fatalf("expected external Docling success without fallback, got fallback_reason=%q", res.FallbackReason)
	}
	if res.Engine != "docling" {
		t.Fatalf("expected engine=docling, got %q", res.Engine)
	}
	if gotAuth, _ := authSeen.Load().(string); gotAuth != "Bearer docling-p1-secret" {
		t.Fatalf("expected Bearer auth header on docling request, got %q", gotAuth)
	}

	// 2) Verify persisted bbox anchor is returned over real HTTP /api/v1/spaces/{slug}/kb/search.
	searchResp, rawSearch := env.doJSON(t, http.MethodPost, "/api/v1/spaces/"+env.spaceSlug+"/kb/search", map[string]any{
		"query": "Titan Servo Controller",
		"top_k": 5,
	})
	if searchResp.StatusCode != http.StatusOK {
		t.Fatalf("kb search status=%d body=%s", searchResp.StatusCode, string(rawSearch))
	}
	var searchOut struct {
		Items []struct {
			Content    string         `json:"content"`
			AnchorMeta map[string]any `json:"anchor_meta"`
		} `json:"items"`
	}
	if err := json.Unmarshal(rawSearch, &searchOut); err != nil {
		t.Fatalf("decode kb search output: %v", err)
	}
	if len(searchOut.Items) == 0 {
		t.Fatalf("expected at least 1 KB search hit for Docling-refined PDF, got 0")
	}
	meta := searchOut.Items[0].AnchorMeta
	if pageVal, ok := meta["page"].(float64); !ok || int(pageVal) != 2 {
		t.Fatalf("expected anchor_meta.page=2, got %#v", meta)
	}
	rawBBox, ok := meta["bbox"].([]any)
	if !ok || len(rawBBox) != 4 {
		t.Fatalf("expected 4-element anchor_meta.bbox, got %#v", meta["bbox"])
	}
	wantBBox := []float64{0.12, 0.34, 0.88, 0.46}
	for i, want := range wantBBox {
		got, _ := rawBBox[i].(float64)
		if got < want-0.0001 || got > want+0.0001 {
			t.Fatalf("bbox[%d]=%v, want %v (full meta=%#v)", i, got, want, meta)
		}
	}

	// 3) Verify graceful fallback when external Docling returns HTTP 503.
	failMode.Store(true)
	fallbackPDF := []byte("%PDF-1.4\n1 0 obj <<>> endobj\n(Nebula Telemetry resilience fallback text) Tj\ntrailer <<>>\n%%EOF\n")
	if _, err := env.kbVFS.WriteFile(ctx, env.spaceSlug, "specs/fallback-503.pdf", fallbackPDF, "application/pdf", ""); err != nil {
		t.Fatalf("write fallback-503.pdf: %v", err)
	}
	fbRes, err := env.kbRefinery.RefineFileDetailed(ctx, env.spaceSlug, "specs/fallback-503.pdf")
	if err != nil {
		t.Fatalf("expected graceful fallback on 503, got error: %v", err)
	}
	if !fbRes.Fallback {
		t.Fatalf("expected Fallback=true when external refinery returned 503")
	}
	if reqCount.Load() < 2 {
		t.Fatalf("expected at least 2 external refinery calls, got %d", reqCount.Load())
	}
}
