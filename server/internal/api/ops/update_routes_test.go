package ops

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/platform/updater"
)

type testManifestFetcher struct {
	manifestBytes []byte
	sigBytes      []byte
	calls         int
}

func (f *testManifestFetcher) Fetch(_ context.Context, _ string) (*updater.FetchResult, error) {
	f.calls++
	return &updater.FetchResult{
		ManifestBytes: f.manifestBytes,
		SigBytes:      f.sigBytes,
		ETag:          fmt.Sprintf(`"seq-%d"`, f.calls),
		SourceURL:     "https://releases.test/manifest.json",
		FetchedAt:     time.Now().UTC(),
	}, nil
}

func makeSignedManifest(t *testing.T, m updater.Manifest) ([]byte, []byte, []updater.RootKey) {
	t.Helper()
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	cert := updater.ReleaseKeyCert{
		KeyID:     "rel-ops-test",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: now.Add(-time.Hour),
		NotAfter:  now.Add(24 * time.Hour),
		RootKeyID: "root-ops-test",
	}
	cert, err = updater.SignKeyCert("root-ops-test", rootPriv, cert)
	if err != nil {
		t.Fatal(err)
	}
	mBytes, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	sigBytes, err := updater.SignManifest(mBytes, relPriv, cert, now)
	if err != nil {
		t.Fatal(err)
	}
	return mBytes, sigBytes, []updater.RootKey{{ID: "root-ops-test", PublicKey: rootPub}}
}

func mountOpsTestRouter(h *Handler) chi.Router {
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("Ops Test", "0.3.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, func(method, pattern string, fn http.HandlerFunc) {
		r.MethodFunc(method, pattern, fn)
	})
	return r
}

func TestOpsUpdateRoutes_FullLifecycleAndCLIContract(t *testing.T) {
	dataDir := t.TempDir()
	now := time.Now().UTC()

	tarPayload := []byte("fake-fdbase-binary-archive")
	tarSum := sha256.Sum256(tarPayload)

	manifest := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           10,
		PublishedAt:   now,
		ExpiresAt:     now.Add(48 * time.Hour),
		Channels: map[string]updater.ChannelInfo{
			"stable": {Latest: "0.5.0"},
			"beta":   {Latest: "0.6.0-rc.1"},
			"lts":    {Latest: "0.4.2"},
		},
		Releases: map[string]updater.ReleaseInfo{
			"0.4.2": {
				Version:       "0.4.2",
				MigrationRisk: updater.MigrationRiskBackupRecommended,
			},
			"0.5.0": {
				Version:       "0.5.0",
				MigrationRisk: updater.MigrationRiskSafe,
				UpgradeGraph: &updater.UpgradeGraph{
					MandatoryHops: []updater.MandatoryHop{
						{WhenBelow: "0.4.0", MustInstall: "0.4.2", ReasonEN: "Schema bridge"},
					},
				},
				ReleaseNotes: &updater.ReleaseNotes{
					SummaryEN:    "Major release 0.5.0",
					HighlightsEN: []string{"Faster search"},
				},
				Artifacts: &updater.ReleaseArtifacts{
					LinuxTarball: map[string]updater.FileArtifact{
						"amd64": {
							Filename: "fdbase_0.5.0_linux_amd64.tar.gz",
							SHA256:   hex.EncodeToString(tarSum[:]),
						},
					},
				},
			},
			"0.6.0-rc.1": {
				Version:       "0.6.0-rc.1",
				MigrationRisk: updater.MigrationRiskSafe,
			},
		},
	}
	mBytes, sigBytes, rootKeys := makeSignedManifest(t, manifest)
	fetcher := &testManifestFetcher{manifestBytes: mBytes, sigBytes: sigBytes}

	// Mock privileged fdbase-updater Unix socket daemon (short /tmp dir for macOS 104-byte sun_path limit).
	sockDir, err := os.MkdirTemp("/tmp", "fdbupd-*")
	if err != nil {
		t.Fatalf("mkdirtemp sockDir: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "u.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix socket: %v", err)
	}
	defer ln.Close()
	updaterSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/upgrade":
				w.WriteHeader(http.StatusAccepted)
				_ = json.NewEncoder(w).Encode(coreops.UpdaterJobResponse{
					Accepted:      true,
					JobID:         "job-upg-001",
					Phase:         "preflight",
					TargetVersion: "0.5.0",
					Message:       "upgrade accepted",
				})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/rollback":
				w.WriteHeader(http.StatusAccepted)
				_ = json.NewEncoder(w).Encode(coreops.UpdaterJobResponse{
					Accepted: true,
					JobID:    "job-rb-001",
					Phase:    "rollback",
					Message:  "rollback accepted",
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}),
	}
	go func() { _ = updaterSrv.Serve(ln) }()
	defer updaterSrv.Close()

	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		DataDir:            dataDir,
		CurrentVersion:     "0.3.0",
		DeployMode:         "oem",
		OfflineMode:        false,
		UpdateCheckEnabled: true,
		Channel:            "stable",
		UpdaterSocketPath:  sockPath,
		Fetcher:            fetcher,
		RootKeys:           rootKeys,
		ManualCooldown:     time.Minute,
	})
	if err != nil {
		t.Fatalf("NewUpdateService: %v", err)
	}
	backupMgr, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir:   dataDir,
		PgDumpBin: "nonexistent-pg-dump-for-test",
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	router := mountOpsTestRouter(&Handler{
		DataDir: dataDir,
		Backups: backupMgr,
		Updates: updateSvc,
	})

	// 1. GET /api/v1/system/update before check
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/system/update", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/system/update status=%d body=%s", rec.Code, rec.Body.String())
	}
	var st0 SystemUpdateStatusView
	if err := json.Unmarshal(rec.Body.Bytes(), &st0); err != nil {
		t.Fatal(err)
	}
	if !st0.UpdaterAvailable || !st0.UpdaterSocketReady {
		t.Fatalf("expected updater_available=true and updater_socket_ready=true, got %+v", st0)
	}

	// 2. POST /api/v1/system/update/check
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/system/update/check", strings.NewReader(`{}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/system/update/check status=%d body=%s", rec.Code, rec.Body.String())
	}
	var st1 SystemUpdateStatusView
	_ = json.Unmarshal(rec.Body.Bytes(), &st1)
	if !st1.UpdateAvailable || st1.LatestVersion != "0.5.0" || len(st1.Hops) != 2 {
		t.Fatalf("expected 2-hop update to 0.5.0, got %+v", st1)
	}

	// 3. Immediate second POST /check hits 429 cooldown.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/system/update/check", strings.NewReader(`{}`)))
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on immediate re-check, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. GET /api/v1/system/update/plan?target=0.5.0 returns multi-hop + backup_readiness
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/system/update/plan?target=0.5.0", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /plan status=%d body=%s", rec.Code, rec.Body.String())
	}
	var plan SystemUpdatePlanView
	if err := json.Unmarshal(rec.Body.Bytes(), &plan); err != nil {
		t.Fatal(err)
	}
	if plan.TargetVersion != "0.5.0" || len(plan.Hops) != 2 || plan.Hops[0].To != "0.4.2" || plan.BackupReadiness.Ready {
		t.Fatalf("unexpected plan/backup_readiness: %+v", plan)
	}

	// 5. PUT /api/v1/system/update/channel switches to beta
	req := httptest.NewRequest(http.MethodPut, "/api/v1/system/update/channel", strings.NewReader(`{"channel":"beta"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /channel status=%d body=%s", rec.Code, rec.Body.String())
	}
	var stBeta SystemUpdateStatusView
	_ = json.Unmarshal(rec.Body.Bytes(), &stBeta)
	if stBeta.Channel != "beta" || stBeta.LatestVersion != "0.6.0-rc.1" {
		t.Fatalf("expected beta channel 0.6.0-rc.1, got %+v", stBeta)
	}

	// 6. POST /api/v1/system/update/snooze & /dismiss
	req = httptest.NewRequest(http.MethodPost, "/api/v1/system/update/snooze", strings.NewReader(`{"version":"0.6.0-rc.1","days":7}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /snooze status=%d body=%s", rec.Code, rec.Body.String())
	}
	var stSnoozed SystemUpdateStatusView
	_ = json.Unmarshal(rec.Body.Bytes(), &stSnoozed)
	if stSnoozed.SnoozedUntil == nil || stSnoozed.BannerVisible {
		t.Fatalf("expected snoozed banner hidden, got %+v", stSnoozed)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/system/update/dismiss", strings.NewReader(`{"version":"0.6.0-rc.1"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /dismiss status=%d body=%s", rec.Code, rec.Body.String())
	}
	var stDismissed SystemUpdateStatusView
	_ = json.Unmarshal(rec.Body.Bytes(), &stDismissed)
	if !stDismissed.Dismissed {
		t.Fatalf("expected dismissed=true, got %+v", stDismissed)
	}

	// 7. POST /api/v1/system/update/import (multipart .fdbpkg) + tampered bundle rejection (400) + raw body import
	var bundleBuf bytes.Buffer
	if err := updater.CreateOfflineBundle(&bundleBuf, mBytes, sigBytes, map[string][]byte{
		"fdbase_0.5.0_linux_amd64.tar.gz": tarPayload,
	}); err != nil {
		t.Fatal(err)
	}
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	part, err := mw.CreateFormFile("bundle", "fdbase_0.5.0.fdbpkg")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = part.Write(bundleBuf.Bytes())
	_ = mw.Close()

	importReq := httptest.NewRequest(http.MethodPost, "/api/v1/system/update/import", &mpBuf)
	importReq.Header.Set("Content-Type", mw.FormDataContentType())
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, importReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /import status=%d body=%s", rec.Code, rec.Body.String())
	}
	var impResp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &impResp); err != nil {
		t.Fatal(err)
	}
	if impResp["ok"] != true || impResp["manifest_seq"] != float64(10) {
		t.Fatalf("unexpected import response: %+v", impResp)
	}

	// Raw body import works too.
	rawImpReq := httptest.NewRequest(http.MethodPost, "/api/v1/system/update/import?filename=raw.fdbpkg", bytes.NewReader(bundleBuf.Bytes()))
	rawImpReq.Header.Set("Content-Type", "application/octet-stream")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, rawImpReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /import (raw body) status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Tampered bundle is rejected fail-closed with HTTP 400.
	badReq := httptest.NewRequest(http.MethodPost, "/api/v1/system/update/import", strings.NewReader("not-a-valid-tar"))
	badReq.Header.Set("Content-Type", "application/octet-stream")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, badReq)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid bundle, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 8. POST /api/v1/system/update/apply & /rollback delegate to Unix socket
	applyReq := httptest.NewRequest(http.MethodPost, "/api/v1/system/update/apply", strings.NewReader(`{"target_version":"0.5.0","skip_backup":false}`))
	applyReq.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, applyReq)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("POST /apply status=%d body=%s", rec.Code, rec.Body.String())
	}
	var jobResp coreops.UpdaterJobResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &jobResp)
	if !jobResp.Accepted || jobResp.JobID != "job-upg-001" {
		t.Fatalf("unexpected apply response: %+v", jobResp)
	}

	rbReq := httptest.NewRequest(http.MethodPost, "/api/v1/system/update/rollback", strings.NewReader(`{"reason":"smoke test"}`))
	rbReq.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, rbReq)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("POST /rollback status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 9. GET /api/v1/system/update/events supports Last-Event-ID resume over upgrade-events.jsonl
	ev1, _ := json.Marshal(coreops.UpgradeEvent{ID: "1", JobID: "job-upg-001", Phase: "preflight", Status: "ok", Message: "ok", ProgressPct: 10, Timestamp: now})
	ev2, _ := json.Marshal(coreops.UpgradeEvent{ID: "2", JobID: "job-upg-001", Phase: "migrate", Status: "ok", Message: "migrated", ProgressPct: 70, Timestamp: now})
	ev3, _ := json.Marshal(coreops.UpgradeEvent{ID: "3", JobID: "job-upg-001", Phase: "completed", Status: "completed", Message: "done", ProgressPct: 100, Timestamp: now})
	if err := os.WriteFile(updateSvc.EventsFilePath(), []byte(string(ev1)+"\n"+string(ev2)+"\n"+string(ev3)+"\n"), 0o640); err != nil {
		t.Fatal(err)
	}

	sseReq := httptest.NewRequest(http.MethodGet, "/api/v1/system/update/events?job_id=job-upg-001&follow=false", nil)
	sseReq.Header.Set("Last-Event-ID", "1")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, sseReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "text/event-stream") {
		t.Fatalf("GET /events status=%d ct=%q body=%s", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
	sseBody := rec.Body.String()
	if strings.Contains(sseBody, `"id":"1"`) || !strings.Contains(sseBody, `"id":"2"`) || !strings.Contains(sseBody, `"id":"3"`) {
		t.Fatalf("expected SSE resume to skip id=1 and include id=2,3, got:\n%s", sseBody)
	}

	// 10. POST /api/v1/ops/backups with require_full_dump=true returns HTTP 422 when pg_dump unavailable!
	bkpReq := httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups", strings.NewReader(`{"label":"pre-upgrade","require_full_dump":true}`))
	bkpReq.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, bkpReq)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for require_full_dump without pg_dump, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestOpsUpdateRoutes_OfflineAndUpdaterUnavailableStatusCodes(t *testing.T) {
	dataDir := t.TempDir()
	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		DataDir:            dataDir,
		CurrentVersion:     "0.3.0",
		DeployMode:         "docker",
		OfflineMode:        true,
		UpdateCheckEnabled: true,
		UpdaterSocketPath:  filepath.Join(dataDir, "missing.sock"),
	})
	if err != nil {
		t.Fatal(err)
	}
	router := mountOpsTestRouter(&Handler{
		DataDir: dataDir,
		Updates: updateSvc,
	})

	// CheckNow in OfflineMode returns 409 Conflict.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/system/update/check", strings.NewReader(`{}`)))
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 in offline mode, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Plan without loaded manifest returns 404 Not Found.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/system/update/plan", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when manifest not loaded, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Apply & Rollback without privileged socket return 503 Service Unavailable.
	applyReq := httptest.NewRequest(http.MethodPost, "/api/v1/system/update/apply", strings.NewReader(`{"target_version":"0.5.0"}`))
	applyReq.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, applyReq)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when updater socket unavailable, got %d body=%s", rec.Code, rec.Body.String())
	}

	rbReq := httptest.NewRequest(http.MethodPost, "/api/v1/system/update/rollback", strings.NewReader(`{"reason":"test"}`))
	rbReq.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, rbReq)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for rollback when updater socket unavailable, got %d body=%s", rec.Code, rec.Body.String())
	}
}

type sseFlushRecorder struct {
	mu      sync.Mutex
	header  http.Header
	code    int
	buf     bytes.Buffer
	flushed chan string
}

func newSSEFlushRecorder() *sseFlushRecorder {
	return &sseFlushRecorder{
		header:  make(http.Header),
		flushed: make(chan string, 32),
	}
}

func (r *sseFlushRecorder) Header() http.Header { return r.header }

func (r *sseFlushRecorder) WriteHeader(statusCode int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.code == 0 {
		r.code = statusCode
	}
}

func (r *sseFlushRecorder) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.code == 0 {
		r.code = http.StatusOK
	}
	return r.buf.Write(p)
}

func (r *sseFlushRecorder) Flush() {
	r.mu.Lock()
	snap := r.buf.String()
	r.mu.Unlock()
	select {
	case r.flushed <- snap:
	default:
	}
}

func (r *sseFlushRecorder) Snapshot() (int, http.Header, string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.code, r.header.Clone(), r.buf.String()
}

func TestOpsUpdateEventsSSE_ImmediateConnectedAndKeepalive(t *testing.T) {
	dataDir := t.TempDir()
	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		DataDir:            dataDir,
		CurrentVersion:     "0.3.0",
		DeployMode:         "docker",
		OfflineMode:        true,
		UpdateCheckEnabled: true,
	})
	if err != nil {
		t.Fatalf("NewUpdateService: %v", err)
	}
	router := mountOpsTestRouter(&Handler{
		DataDir:             dataDir,
		Updates:             updateSvc,
		UpgradeSSEHeartbeat: 25 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/system/update/events", nil).WithContext(ctx)
	rec := newSSEFlushRecorder()

	done := make(chan struct{})
	go func() {
		defer close(done)
		router.ServeHTTP(rec, req)
	}()

	// 1. Immediate `: connected\n\n` frame must arrive right away even when no upgrade file exists.
	deadline := time.After(2 * time.Second)
	var sawConnected, sawKeepalive bool
	for !(sawConnected && sawKeepalive) {
		select {
		case snap := <-rec.flushed:
			if strings.Contains(snap, ": connected\n\n") {
				sawConnected = true
			}
			if strings.Contains(snap, ": keepalive\n\n") {
				sawKeepalive = true
			}
		case <-deadline:
			_, _, body := rec.Snapshot()
			t.Fatalf("timed out waiting for SSE frames (connected=%v keepalive=%v), body=%q", sawConnected, sawKeepalive, body)
		}
	}

	// 2. Cancel request context and confirm handler exits cleanly with required SSE headers.
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("SSE handler did not exit promptly after context cancellation")
	}

	code, hdr, _ := rec.Snapshot()
	if code != http.StatusOK {
		t.Fatalf("SSE status = %d, want 200", code)
	}
	if hdr.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("X-Accel-Buffering = %q, want no", hdr.Get("X-Accel-Buffering"))
	}
	if hdr.Get("Cache-Control") != "no-cache" {
		t.Fatalf("Cache-Control = %q, want no-cache", hdr.Get("Cache-Control"))
	}
	if !strings.Contains(hdr.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", hdr.Get("Content-Type"))
	}
}
