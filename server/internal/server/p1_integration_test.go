package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

type p1TestEnv struct {
	pool           *pgxpool.Pool
	dataDir        string
	vault          *platformcrypto.Vault
	eventBus       *drivers.MemoryEventBus
	kbVFS          *kb.VFSService
	kbRefinery     *refinery.RefineryService
	kbSearch       *kb.SearchService
	cloudAssetsSvc *cloudassets.Service
	meetingsSvc    *meetings.Service
	srv            *httptest.Server
	ownerCookie    string
	orgID          string
	spaceSlug      string
}

func setupP1TestEnv(t *testing.T, extRefinery *refinery.ExternalRefineryClient, asrClient meetings.ASRClient) *p1TestEnv {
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
	// LIFO cleanup: executed last, after HTTP server, services, and test pools have closed.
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

	cloudAssetsMod := cloudassets.NewModule(cloudassets.ServiceConfig{
		Pool:     pool,
		Vault:    vault,
		EventBus: evBus,
		AdapterOptions: cloudassets.AdapterFactoryOptions{
			AllowLoopback: true,
		},
	})
	if err := cloudAssetsMod.Init(ctx, nil); err != nil {
		t.Fatalf("init cloudassets module: %v", err)
	}
	if err := cloudAssetsMod.Start(ctx); err != nil {
		t.Fatalf("start cloudassets module: %v", err)
	}
	t.Cleanup(func() { _ = cloudAssetsMod.Stop(context.Background()) })
	cloudAssetsSvc := cloudAssetsMod.Service()

	var meetingOpts []meetings.ServiceOption
	if asrClient != nil {
		meetingOpts = append(meetingOpts, meetings.WithASRClient(asrClient))
	}
	meetingsMod := meetings.NewModule(pool, evBus, meetingOpts...)
	if err := meetingsMod.Init(ctx, nil); err != nil {
		t.Fatalf("init meetings module: %v", err)
	}
	if err := meetingsMod.Start(ctx); err != nil {
		t.Fatalf("start meetings module: %v", err)
	}
	t.Cleanup(func() { _ = meetingsMod.Stop(context.Background()) })
	meetingsSvc := meetingsMod.Service()

	var srv *httptest.Server
	cfg := config.Config{
		DataDir:   dataDir,
		PublicURL: "http://127.0.0.1",
	}
	router, _ := server.NewTestRouter(server.TestDeps{
		Config:      cfg,
		Store:       pgStore,
		Auth:        authSvc,
		Brand:       brandMgr,
		KBVFS:       kbVFS,
		KBRefinery:  kbRefinery,
		KBSearch:    kbSearch,
		CloudAssets: cloudAssetsSvc,
		Meetings:    meetingsSvc,
		EventBus:    evBus,
	})
	srv = httptest.NewServer(router)
	t.Cleanup(srv.Close)

	// Bootstrap initial owner account and capture authenticated session cookie.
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
		pool:           pool,
		dataDir:        dataDir,
		vault:          vault,
		eventBus:       evBus,
		kbVFS:          kbVFS,
		kbRefinery:     kbRefinery,
		kbSearch:       kbSearch,
		cloudAssetsSvc: cloudAssetsSvc,
		meetingsSvc:    meetingsSvc,
		srv:            srv,
		ownerCookie:    cookieVal,
		orgID:          bootOut.Org.ID,
		spaceSlug:      "org-all",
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

	env := setupP1TestEnv(t, extClient, nil)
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

func TestP1_CloudAssets_S3AndWebDAV_TestConnection_PG17(t *testing.T) {
	const (
		s3AccessKey = "AKIAFDBASETEST123456"
		s3SecretKey = "s3-super-secret-value-never-leak"
		s3Region    = "us-east-1"
		s3Bucket    = "fdbase-p1-bucket"
		davUser     = "fdbase-dav-user"
		davPass     = "dav-super-secret-pass-never-leak"
	)

	var s3HeadHits atomic.Int32
	s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead && strings.Trim(r.URL.Path, "/") == s3Bucket {
			s3HeadHits.Add(1)
			if err := cloudassets.VerifyS3SigV4(r, nil, s3AccessKey, s3SecretKey, s3Region); err != nil {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(s3Srv.Close)

	var davPropHits atomic.Int32
	davSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, pass, ok := r.BasicAuth()
		if !ok || user != davUser || pass != davPass {
			w.Header().Set("WWW-Authenticate", `Basic realm="WebDAV"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Method == "PROPFIND" {
			davPropHits.Add(1)
			w.Header().Set("Content-Type", "application/xml; charset=utf-8")
			w.WriteHeader(http.StatusMultiStatus)
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/remote.php/dav/files/fdbase/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`))
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	t.Cleanup(davSrv.Close)

	env := setupP1TestEnv(t, nil, nil)

	// Helper to mount an asset store via HTTP API.
	mountStore := func(slug, name, provider, rootRef string, creds map[string]any) string {
		t.Helper()
		resp, raw := env.doJSON(t, http.MethodPost, "/api/v1/spaces/"+env.spaceSlug+"/asset-stores", map[string]any{
			"slug":        slug,
			"name":        name,
			"provider":    provider,
			"root_ref":    rootRef,
			"credentials": creds,
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("mount store %s status=%d body=%s", slug, resp.StatusCode, string(raw))
		}
		var created struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &created); err != nil || created.ID == "" {
			t.Fatalf("decode created store %s: %v body=%s", slug, err, string(raw))
		}
		return created.ID
	}

	s3OKID := mountStore("rustfs-ok", "RustFS Production", cloudassets.ProviderS3, s3Bucket, map[string]any{
		"endpoint":          s3Srv.URL,
		"region":            s3Region,
		"bucket":            s3Bucket,
		"access_key_id":     s3AccessKey,
		"secret_access_key": s3SecretKey,
		"use_path_style":    true,
	})
	s3BadID := mountStore("rustfs-bad", "RustFS Bad Secret", cloudassets.ProviderS3, s3Bucket, map[string]any{
		"endpoint":          s3Srv.URL,
		"region":            s3Region,
		"bucket":            s3Bucket,
		"access_key_id":     s3AccessKey,
		"secret_access_key": "wrong-secret-key-xyz",
		"use_path_style":    true,
	})
	davOKID := mountStore("nextcloud-dav", "Nextcloud WebDAV", cloudassets.ProviderWebDAV, "/remote.php/dav/files/fdbase/", map[string]any{
		"endpoint": davSrv.URL,
		"username": davUser,
		"password": davPass,
	})

	// 1) Test valid S3 SigV4 store connectivity via POST /api/v1/spaces/{slug}/asset-stores/{id}/test.
	resp, raw := env.doJSON(t, http.MethodPost, fmt.Sprintf("/api/v1/spaces/%s/asset-stores/%s/test", env.spaceSlug, s3OKID), map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("test S3 ok status=%d body=%s", resp.StatusCode, string(raw))
	}
	if strings.Contains(string(raw), s3SecretKey) {
		t.Fatalf("SECURITY VIOLATION: S3 secret key leaked in test response: %s", string(raw))
	}
	var s3OKOut struct {
		StoreID   string `json:"store_id"`
		Provider  string `json:"provider"`
		OK        bool   `json:"ok"`
		Connected bool   `json:"connected"`
		LatencyMS int64  `json:"latency_ms"`
		Message   string `json:"message"`
	}
	if err := json.Unmarshal(raw, &s3OKOut); err != nil {
		t.Fatalf("decode S3 ok test output: %v", err)
	}
	if !s3OKOut.OK || !s3OKOut.Connected || s3OKOut.Provider != cloudassets.ProviderS3 || s3OKOut.StoreID != s3OKID {
		t.Fatalf("unexpected S3 ok test output: %+v", s3OKOut)
	}

	// 2) Test S3 store with wrong secret key -> returns ok=false with error detail, zero secret leak.
	respBad, rawBad := env.doJSON(t, http.MethodPost, fmt.Sprintf("/api/v1/spaces/%s/asset-stores/%s/test", env.spaceSlug, s3BadID), map[string]any{})
	if respBad.StatusCode != http.StatusOK {
		t.Fatalf("test S3 bad status=%d body=%s", respBad.StatusCode, string(rawBad))
	}
	if strings.Contains(string(rawBad), "wrong-secret-key-xyz") {
		t.Fatalf("SECURITY VIOLATION: bad secret leaked in test response: %s", string(rawBad))
	}
	var s3BadOut struct {
		OK        bool   `json:"ok"`
		Connected bool   `json:"connected"`
		Error     string `json:"error"`
	}
	if err := json.Unmarshal(rawBad, &s3BadOut); err != nil {
		t.Fatalf("decode S3 bad test output: %v", err)
	}
	if s3BadOut.OK || s3BadOut.Connected || strings.TrimSpace(s3BadOut.Error) == "" {
		t.Fatalf("expected failed S3 probe with error message, got %+v", s3BadOut)
	}

	// 3) Test valid WebDAV store connectivity.
	respDAV, rawDAV := env.doJSON(t, http.MethodPost, fmt.Sprintf("/api/v1/spaces/%s/asset-stores/%s/test", env.spaceSlug, davOKID), map[string]any{})
	if respDAV.StatusCode != http.StatusOK {
		t.Fatalf("test WebDAV ok status=%d body=%s", respDAV.StatusCode, string(rawDAV))
	}
	if strings.Contains(string(rawDAV), davPass) {
		t.Fatalf("SECURITY VIOLATION: WebDAV password leaked in test response: %s", string(rawDAV))
	}
	var davOKOut struct {
		Provider  string `json:"provider"`
		OK        bool   `json:"ok"`
		Connected bool   `json:"connected"`
	}
	if err := json.Unmarshal(rawDAV, &davOKOut); err != nil {
		t.Fatalf("decode WebDAV test output: %v", err)
	}
	if !davOKOut.OK || !davOKOut.Connected || davOKOut.Provider != cloudassets.ProviderWebDAV {
		t.Fatalf("unexpected WebDAV ok test output: %+v", davOKOut)
	}

	// 4) Non-existent store ID -> 404 Not Found.
	respMissing, _ := env.doJSON(t, http.MethodPost, fmt.Sprintf("/api/v1/spaces/%s/asset-stores/00000000-0000-0000-0000-000000000099/test", env.spaceSlug), map[string]any{})
	if respMissing.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown asset store id, got %d", respMissing.StatusCode)
	}

	if s3HeadHits.Load() < 2 || davPropHits.Load() < 1 {
		t.Fatalf("expected live upstream hits (s3=%d dav=%d)", s3HeadHits.Load(), davPropHits.Load())
	}
}

func TestP1_Meetings_TranscribeEndpoint_JSONAndMultipart_PG17(t *testing.T) {
	var asrHits atomic.Int32
	var lastFilename atomic.Value
	var lastAuth atomic.Value

	asrSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/audio/transcriptions" {
			http.NotFound(w, r)
			return
		}
		asrHits.Add(1)
		lastAuth.Store(r.Header.Get("Authorization"))
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		f, hdr, err := r.FormFile("file")
		if err != nil {
			http.Error(w, "missing audio file", http.StatusBadRequest)
			return
		}
		defer f.Close()
		audioData, _ := io.ReadAll(f)
		if len(audioData) == 0 {
			http.Error(w, "empty audio file", http.StatusBadRequest)
			return
		}
		lastFilename.Store(hdr.Filename)
		if r.FormValue("response_format") != "verbose_json" {
			http.Error(w, "expected response_format=verbose_json", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"task":     "transcribe",
			"language": "en",
			"duration": 42.6,
			"text":     "Action item: finalize Aurora thermal test report before Friday.",
			"segments": []map[string]any{
				{
					"id":      0,
					"start":   0.0,
					"end":     18.2,
					"speaker": "Alice",
					"text":    "Action item: finalize Aurora thermal test report before Friday.",
				},
				{
					"id":      1,
					"start":   18.2,
					"end":     42.6,
					"speaker": "Bob",
					"text":    "Confirmed, shipping updated BOM to procurement today.",
				},
			},
		})
	}))
	t.Cleanup(asrSrv.Close)

	asrClient, err := meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
		BaseURL: asrSrv.URL,
		APIKey:  "asr-p1-secret",
		Model:   "whisper-1",
	})
	if err != nil {
		t.Fatalf("NewOpenAICompatibleASRClient: %v", err)
	}

	env := setupP1TestEnv(t, nil, asrClient)

	// 1) Compliance gate: missing consent_ack MUST return 400 BEFORE calling upstream ASR.
	respBlocked, rawBlocked := env.doJSON(t, http.MethodPost, "/api/v1/spaces/"+env.spaceSlug+"/meetings/transcribe", map[string]any{
		"title":        "Unconsented Recording",
		"filename":     "unconsented.wav",
		"audio_base64": base64.StdEncoding.EncodeToString([]byte("RIFF-fake-wav-data")),
		"consent_ack":  false,
	})
	if respBlocked.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when consent_ack is missing, got %d body=%s", respBlocked.StatusCode, string(rawBlocked))
	}
	if asrHits.Load() != 0 {
		t.Fatalf("compliance violation: upstream ASR was called despite missing consent_ack (hits=%d)", asrHits.Load())
	}

	// 2) Personal device isolation gate: source=audio_ingest + is_personal_device=true into shared org-all MUST return 403.
	respIso, rawIso := env.doJSON(t, http.MethodPost, "/api/v1/spaces/"+env.spaceSlug+"/meetings/transcribe", map[string]any{
		"title":              "Wearable Memo",
		"source":             meetings.SourceAudioIngest,
		"filename":           "pin.wav",
		"audio_base64":       base64.StdEncoding.EncodeToString([]byte("RIFF-pin-audio")),
		"consent_ack":        true,
		"is_personal_device": true,
	})
	if respIso.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for personal device in shared space, got %d body=%s", respIso.StatusCode, string(rawIso))
	}
	if asrHits.Load() != 0 {
		t.Fatalf("isolation violation: upstream ASR was called despite personal-device block (hits=%d)", asrHits.Load())
	}

	// 3) JSON/base64 transcription E2E -> 201 Created + meeting persisted + polymorphic KB searchable.
	respJSON, rawJSON := env.doJSON(t, http.MethodPost, "/api/v1/spaces/"+env.spaceSlug+"/meetings/transcribe", map[string]any{
		"title":            "Aurora Weekly Sync (JSON)",
		"filename":         "aurora-sync.wav",
		"mime_type":        "audio/wav",
		"audio_base64":     base64.StdEncoding.EncodeToString([]byte("RIFF-valid-audio-bytes-json")),
		"language":         "en",
		"user_notes_md":    "- Verify thermal margin",
		"consent_ack":      true,
		"retention_policy": "burn_24h",
	})
	if respJSON.StatusCode != http.StatusCreated {
		t.Fatalf("JSON transcribe status=%d body=%s", respJSON.StatusCode, string(rawJSON))
	}
	var mtgJSON meetings.Meeting
	if err := json.Unmarshal(rawJSON, &mtgJSON); err != nil {
		t.Fatalf("decode JSON transcribe meeting: %v", err)
	}
	if mtgJSON.ID == "" || mtgJSON.Title != "Aurora Weekly Sync (JSON)" || mtgJSON.RetentionPolicy != "burn_24h" {
		t.Fatalf("unexpected JSON transcribed meeting: %+v", mtgJSON)
	}
	if !strings.Contains(mtgJSON.TranscriptMD, "Aurora thermal test report") {
		t.Fatalf("expected transcript text from Whisper segments, got %q", mtgJSON.TranscriptMD)
	}
	if gotAuth, _ := lastAuth.Load().(string); gotAuth != "Bearer asr-p1-secret" {
		t.Fatalf("expected Bearer auth on ASR call, got %q", gotAuth)
	}

	// Verify GET /api/v1/meetings/{id} and polymorphic KB search hit the transcribed meeting.
	getResp, rawGet := env.doJSON(t, http.MethodGet, "/api/v1/meetings/"+mtgJSON.ID, nil)
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET meeting status=%d body=%s", getResp.StatusCode, string(rawGet))
	}
	searchResp, rawSearch := env.doJSON(t, http.MethodPost, "/api/v1/spaces/"+env.spaceSlug+"/kb/search", map[string]any{
		"query":            "Aurora thermal test report",
		"source_providers": []string{meetings.SourceProvider},
		"top_k":            5,
	})
	if searchResp.StatusCode != http.StatusOK {
		t.Fatalf("KB search for meeting status=%d body=%s", searchResp.StatusCode, string(rawSearch))
	}
	if !strings.Contains(string(rawSearch), "Aurora thermal test report") {
		t.Fatalf("expected polymorphic ext:meetings hit in KB search, got: %s", string(rawSearch))
	}

	// 4) Multipart FormData audio upload E2E -> 201 Created + user_notes_md preserved.
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	fw, err := mw.CreateFormFile("file", "kickoff-recording.webm")
	if err != nil {
		t.Fatalf("create multipart file: %v", err)
	}
	if _, err := fw.Write([]byte("WEBM-BINARY-AUDIO-PAYLOAD-P1")); err != nil {
		t.Fatalf("write multipart file: %v", err)
	}
	_ = mw.WriteField("title", "Q2 Audio Kickoff (Multipart)")
	_ = mw.WriteField("consent_ack", "true")
	_ = mw.WriteField("language", "en")
	_ = mw.WriteField("user_notes_md", "- Keep BOM deadline firm")
	_ = mw.WriteField("retention_policy", "keep")
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}

	mpReq, err := http.NewRequest(http.MethodPost, env.srv.URL+"/api/v1/spaces/"+env.spaceSlug+"/meetings/transcribe", &mpBuf)
	if err != nil {
		t.Fatalf("new multipart req: %v", err)
	}
	mpReq.Header.Set("Content-Type", mw.FormDataContentType())
	mpReq.Header.Set("Cookie", env.ownerCookie)
	mpReq.Header.Set("Origin", env.srv.URL)
	mpResp, err := env.srv.Client().Do(mpReq)
	if err != nil {
		t.Fatalf("do multipart req: %v", err)
	}
	defer mpResp.Body.Close()
	mpRaw, _ := io.ReadAll(mpResp.Body)
	if mpResp.StatusCode != http.StatusCreated {
		t.Fatalf("multipart transcribe status=%d body=%s", mpResp.StatusCode, string(mpRaw))
	}
	var mtgMP meetings.Meeting
	if err := json.Unmarshal(mpRaw, &mtgMP); err != nil {
		t.Fatalf("decode multipart transcribed meeting: %v", err)
	}
	if mtgMP.ID == "" || mtgMP.Title != "Q2 Audio Kickoff (Multipart)" || mtgMP.UserNotesMD != "- Keep BOM deadline firm" {
		t.Fatalf("unexpected multipart transcribed meeting: %+v", mtgMP)
	}
	if fn, _ := lastFilename.Load().(string); fn != "kickoff-recording.webm" {
		t.Fatalf("expected upstream ASR to receive kickoff-recording.webm, got %q", fn)
	}
	if asrHits.Load() != 2 {
		t.Fatalf("expected exactly 2 upstream ASR calls (JSON + multipart), got %d", asrHits.Load())
	}
}
