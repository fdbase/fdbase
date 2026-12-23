package ops

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func mountOpsWithPrincipal(h *Handler, principal *auth.Principal) chi.Router {
	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, ""))
	if principal != nil {
		p := *principal
		r.Use(func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				next.ServeHTTP(w, req.WithContext(auth.WithPrincipal(req.Context(), p)))
			})
		})
	}
	api := humachi.New(r, huma.DefaultConfig("Ops Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, func(method, pattern string, fn http.HandlerFunc) {
		r.MethodFunc(method, pattern, fn)
	})
	return r
}

type fakeDashboardProvider struct {
	err error
}

func (f *fakeDashboardProvider) GetOverview(context.Context, string, int, string) (coreops.DashboardOverview, error) {
	if f.err != nil {
		return coreops.DashboardOverview{}, f.err
	}
	return coreops.DashboardOverview{
		GovernanceHealth: coreops.GovernanceHealthSummary{Status: "healthy"},
	}, nil
}
func (f *fakeDashboardProvider) GetGovernanceHealth(context.Context, string, int, string) (coreops.GovernanceHealthSummary, error) {
	if f.err != nil {
		return coreops.GovernanceHealthSummary{}, f.err
	}
	return coreops.GovernanceHealthSummary{Status: "attention"}, nil
}
func (f *fakeDashboardProvider) GetBrief(context.Context, string, int, string) (coreops.ExecutiveBrief, error) {
	if f.err != nil {
		return coreops.ExecutiveBrief{}, f.err
	}
	return coreops.ExecutiveBrief{HeadlineEN: "All systems green"}, nil
}
func (f *fakeDashboardProvider) ListAuditEvents(context.Context, string, string, string, int, int, int) ([]coreops.AuditEventRecord, int64, error) {
	if f.err != nil {
		return nil, 0, f.err
	}
	return []coreops.AuditEventRecord{{ID: 1, Action: "space.created"}}, 1, nil
}

func TestOpsHandler_NilDegradedAndHelpers(t *testing.T) {
	// parseOptionalRFC3339 edge cases
	if parseOptionalRFC3339("") != nil || parseOptionalRFC3339("not-a-date") != nil {
		t.Fatal("invalid/empty dates should return nil")
	}
	if ts := parseOptionalRFC3339("2026-01-15T10:20:30Z"); ts == nil || ts.Year() != 2026 {
		t.Fatalf("RFC3339 parse failed: %v", ts)
	}
	if ts := parseOptionalRFC3339("2026-01-15"); ts == nil || ts.Day() != 15 {
		t.Fatalf("YYYY-MM-DD parse failed: %v", ts)
	}

	// toBackupDryRunView nil slices normalization + PG version formatting
	view := toBackupDryRunView(coreops.BackupDryRunReport{
		ID:            "bkp-1",
		Compatible:    true,
		BackupPGMajor: 17,
		TargetPGMajor: 17,
		Mode:          "logical",
	})
	if !view.Valid || view.PGVersion != "PostgreSQL 17" || view.Tables == nil || view.ExistingTables == nil || view.MissingInTarget == nil || view.Warnings == nil {
		t.Fatalf("unexpected dry-run view: %+v", view)
	}

	// Nil services handler
	h := &Handler{DataDir: t.TempDir()}
	router := mountOpsWithPrincipal(h, nil)

	// Support bundle nil -> 503
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/support-bundle", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("support-bundle nil expected 503, got %d", rec.Code)
	}

	// Dual ledger nil -> 200 defaults
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/dashboard/dual-ledger?days=0", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"days":7`) {
		t.Fatalf("dual-ledger nil: %d %s", rec.Code, rec.Body.String())
	}

	// Fallback dashboard endpoints with nil DualLedger -> 200
	for _, p := range []string{
		"/api/v1/dashboard/overview?days=0",
		"/api/v1/dashboard/governance-health",
		"/api/v1/dashboard/brief",
		"/api/v1/dashboard/audit-events",
	} {
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s nil fallback expected 200, got %d body=%s", p, rec.Code, rec.Body.String())
		}
	}

	// Custom DashboardProvider success & error mapping
	custRouter := mountOpsWithPrincipal(&Handler{Dashboard: &fakeDashboardProvider{}}, nil)
	rec = httptest.NewRecorder()
	custRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/dashboard/brief", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "All systems green") {
		t.Fatalf("custom dashboard brief: %d %s", rec.Code, rec.Body.String())
	}
	errRouter := mountOpsWithPrincipal(&Handler{Dashboard: &fakeDashboardProvider{err: errors.New("dash failed")}}, nil)
	for _, p := range []string{"/api/v1/dashboard/overview", "/api/v1/dashboard/governance-health", "/api/v1/dashboard/brief", "/api/v1/dashboard/audit-events"} {
		rec = httptest.NewRecorder()
		errRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("custom dashboard error %s expected 500, got %d", p, rec.Code)
		}
	}

	// Nil GDPR / Jobs / Backups -> 503 (list backups -> 200 empty)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/backups", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
		t.Fatalf("list backups nil expected 200 empty, got %d %s", rec.Code, rec.Body.String())
	}

	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/gdpr/dsar/export", `{}`},
		{http.MethodPost, "/api/v1/gdpr/dsar/erase", `{}`},
		{http.MethodGet, "/api/v1/ops/jobs", ""},
		{http.MethodPost, "/api/v1/ops/jobs/j1/retry", ""},
		{http.MethodPost, "/api/v1/ops/backups", `{}`},
		{http.MethodDelete, "/api/v1/ops/backups/b1", ""},
		{http.MethodPost, "/api/v1/ops/backups/b1/verify", ""},
		{http.MethodPost, "/api/v1/ops/backups/b1/dry-run-restore", ""},
	} {
		var req *http.Request
		if tc.body != "" {
			req = httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
		} else {
			req = httptest.NewRequest(tc.method, tc.path, nil)
		}
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil svc expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func openIsolatedOpsPG(t *testing.T) *db.Manager {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var adminMgr *db.Manager
	var baseDSN string
	for _, cand := range candidates {
		m, err := db.NewManager(ctx, db.Config{PooledURL: cand, MinMaxConns: 4})
		if err != nil {
			continue
		}
		if err := m.Ping(ctx); err != nil {
			m.Close()
			continue
		}
		adminMgr = m
		baseDSN = cand
		break
	}
	if adminMgr == nil {
		t.Skip("PG17 unreachable; skipping PG-backed ops API test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_ops_" + hex.EncodeToString(rnd[:])
	if _, err := adminMgr.Pooled().Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminMgr.Close()
		t.Fatalf("create db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminMgr.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminMgr.Pooled().Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	u.Path = "/" + dbName
	testMgr, err := db.NewManager(ctx, db.Config{PooledURL: u.String(), MinMaxConns: 8})
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	t.Cleanup(testMgr.Close)
	if err := storage.Migrate(ctx, testMgr.Pooled()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return testMgr
}

func TestOpsHandler_PG17_FullEndpointsRBACAndLifecycle(t *testing.T) {
	mgr := openIsolatedOpsPG(t)
	ctx := context.Background()
	dataDir := t.TempDir()

	authSvc := auth.NewService(mgr.Pooled(), nil)
	auditSvc := coreops.NewAuditService(mgr.Pooled())
	dualLedger := coreops.NewDualLedgerService(mgr.Pooled())
	gdprSvc := coreops.NewGDPRService(mgr.Pooled(), nil)
	backupMgr, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir:          dataDir,
		Pool:             mgr.Pooled(),
		PgDumpBin:        "nonexistent-pg-dump",
		ExternalDBBackup: true,
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}
	sbSvc := coreops.NewSupportBundleService(coreops.SupportBundleConfig{
		Pool:    mgr.Pooled(),
		DataDir: dataDir,
		Version: "0.3.0-test",
	})
	workerPool, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool:       mgr.Pooled(),
		DirectPool: mgr.Direct(),
		Channel:    "fdbase_ops_jobs_test",
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}
	bus, err := ha.NewControlBus(ha.BusConfig{
		DirectPool:    mgr.Direct(),
		NodeID:        "ops-node-1",
		Channel:       "fdbase_ops_ha_test",
		ClusterSecret: "ops-secret-key",
	})
	if err != nil {
		t.Fatalf("NewControlBus: %v", err)
	}

	var keyBytes [32]byte
	_, _ = rand.Read(keyBytes[:])
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey:  hex.EncodeToString(keyBytes[:]),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	gwStore, err := gateway.NewStore(mgr.Pooled(), vault)
	if err != nil {
		t.Fatalf("gateway.NewStore: %v", err)
	}
	runTokens, err := gateway.NewRunTokenManager(vault, 5*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}

	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "Ops Org",
		Username:    "owner1",
		DisplayName: "Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	member, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username:    "member1",
		DisplayName: "Member",
		Password:    "StrongPass!1234",
		Role:        auth.RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	// Create a gateway provider so health-overview & diagnostics-snapshot exercise provider loops
	_, err = gwStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID:    boot.Org.ID,
		Slug:     "openai-main",
		Name:     "OpenAI Main",
		Protocol: gateway.ProtocolOpenAI,
		AuthMode: gateway.AuthModeAPIKey,
		BaseURL:  "https://api.openai.com/v1",
		APIKey:   "sk-test-secret-1234567890",
	})
	if err != nil {
		t.Fatalf("CreateProvider: %v", err)
	}

	var revokedUsers []string
	h := &Handler{
		DataDir:       dataDir,
		Auth:          authSvc,
		Audit:         auditSvc,
		DualLedger:    dualLedger,
		GDPR:          gdprSvc,
		Backups:       backupMgr,
		SupportBundle: sbSvc,
		Jobs:          workerPool,
		HA:            bus,
		Gateway:       gwStore,
		RunTokens:     runTokens,
		OnAuthRevoked: func(uid string) { revokedUsers = append(revokedUsers, uid) },
		ProbeChannels: func(context.Context, string) ([]ChannelDiagSummary, error) {
			return []ChannelDiagSummary{
				{Slug: "channel-feishu", Driver: "feishu", Transport: "reverse_ws", Enabled: true, HasCredentials: true, Connected: true},
				{Slug: "channel-webhook", Driver: "webhook", Transport: "webhook", Enabled: true, HasCredentials: false, Connected: false},
			}, nil
		},
		ProbeASR: func(context.Context, string) (bool, string, string) {
			return true, "gateway", "whisper-1"
		},
	}

	ownerCookieP := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodCookie}
	ownerBearerP := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodBearer}
	memberCookieP := auth.Principal{Org: boot.Org, User: member, AuthMethod: auth.AuthMethodCookie}

	ownerRouter := mountOpsWithPrincipal(h, &ownerCookieP)
	ownerBearerRouter := mountOpsWithPrincipal(h, &ownerBearerP)
	memberRouter := mountOpsWithPrincipal(h, &memberCookieP)

	// 1. Dashboard endpoints with real PG17 DualLedger + fallback governance health (no backups -> attention)
	for _, p := range []string{
		"/api/v1/dashboard/dual-ledger?days=7",
		"/api/v1/dashboard/overview?days=7",
		"/api/v1/dashboard/governance-health?days=7",
		"/api/v1/dashboard/brief?days=7",
		"/api/v1/dashboard/audit-events?days=7&category=all",
	} {
		rec := httptest.NewRecorder()
		ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s expected 200, got %d body=%s", p, rec.Code, rec.Body.String())
		}
	}

	// 2. Backups lifecycle: member 403, bearer create/delete 403, owner create -> list -> verify -> dry-run -> delete
	rec := httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/backups", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member list backups expected 403, got %d", rec.Code)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups", strings.NewReader(`{"label":"test-bkp","external_db_backup":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerBearerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bearer create backup expected 403, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups", strings.NewReader(`{"label":"test-bkp","external_db_backup":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("owner create backup expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	var createdBkp coreops.BackupRecord
	_ = json.Unmarshal(rec.Body.Bytes(), &createdBkp)
	if createdBkp.ID == "" {
		t.Fatalf("missing backup ID: %s", rec.Body.String())
	}

	// Governance health now sees fresh backup!
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/dashboard/governance-health", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"backup_status":"fresh"`) {
		t.Fatalf("expected fresh backup_status: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/backups", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), createdBkp.ID) {
		t.Fatalf("list backups did not include created backup: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups/"+createdBkp.ID+"/verify", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("verify backup expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups/"+createdBkp.ID+"/dry-run-restore", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("dry-run restore expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Member verify / dry-run / delete -> 403; bearer delete -> 403
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups/"+createdBkp.ID+"/verify", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member verify expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups/"+createdBkp.ID+"/dry-run-restore", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member dry-run expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerBearerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/ops/backups/"+createdBkp.ID, nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bearer delete backup expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/ops/backups/"+createdBkp.ID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("owner delete backup expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Ops jobs: enqueue a job, mark it discarded, inspect & retry via API
	job, err := platformjobs.Enqueue(ctx, mgr.Pooled(), platformjobs.JobInput{
		Queue:   "refinery",
		Kind:    "test_job",
		Payload: json.RawMessage(`{"k":"v"}`),
	})
	if err != nil {
		t.Fatalf("jobs.Enqueue: %v", err)
	}
	// Retry non-discarded job -> 409 Conflict
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/jobs/"+job.ID+"/retry", nil))
	if rec.Code != http.StatusConflict {
		t.Fatalf("retry pending job expected 409, got %d body=%s", rec.Code, rec.Body.String())
	}
	// Transition to discarded directly via DB manager pool (no pgx import)
	if _, err := mgr.Pooled().Exec(ctx, `UPDATE fdbase_jobs SET state = 'discarded', last_error = 'boom sk-secret1234567890' WHERE id = $1::uuid`, job.ID); err != nil {
		t.Fatalf("mark job discarded: %v", err)
	}

	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/jobs", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member list jobs expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/jobs?queue=refinery&state=discarded&limit=10", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), job.ID) {
		t.Fatalf("owner list jobs: %d %s", rec.Code, rec.Body.String())
	}

	// Diagnostics snapshot & Health overview (captures discarded job, provider, channels, ASR, HA)
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/health-overview", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member health-overview expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/health-overview", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"asr_configured":true`) {
		t.Fatalf("owner health-overview: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerBearerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/diagnostics-snapshot", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bearer diagnostics-snapshot expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/diagnostics-snapshot", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "fdbase-diagnostics/v1") || !strings.Contains(rec.Body.String(), "openai-main") {
		t.Fatalf("owner diagnostics-snapshot: %d %s", rec.Code, rec.Body.String())
	}

	// Retry discarded job -> 200
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/jobs/"+job.ID+"/retry", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member retry job expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/jobs/"+job.ID+"/retry", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), job.ID) {
		t.Fatalf("owner retry job expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Support bundle ZIP download (member 403, owner 200 ZIP)
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/support-bundle", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member support-bundle expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/support-bundle", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/zip" || !strings.HasPrefix(rec.Body.String(), "PK") {
		t.Fatalf("owner support-bundle expected 200 zip, got code=%d ct=%q len=%d", rec.Code, rec.Header().Get("Content-Type"), rec.Body.Len())
	}

	// 5. Audit logs list + export (CSV & JSON)
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/audit-logs", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member audit-logs expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/audit-logs?from=2020-01-01&limit=20", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "ops.backup_created") {
		t.Fatalf("owner audit-logs: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerBearerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/audit-logs/export?format=csv", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bearer audit export expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/audit-logs/export?format=csv", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "text/csv") {
		t.Fatalf("owner audit export CSV: %d ct=%q", rec.Code, rec.Header().Get("Content-Type"))
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/audit-logs/export?format=json", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "application/json") || !strings.Contains(rec.Body.String(), `"exported_at"`) {
		t.Fatalf("owner audit export JSON: %d ct=%q body=%s", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}

	// 6. GDPR DSAR Export & Erase (member self export ok, other user 403; bearer erase 403; owner erases member -> 200 + callback)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gdpr/dsar/export", strings.NewReader(fmt.Sprintf(`{"user_id":%q}`, boot.User.ID)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member exporting owner expected 403, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/gdpr/dsar/export", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("member self export expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/gdpr/dsar/erase", strings.NewReader(fmt.Sprintf(`{"user_id":%q}`, member.ID)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerBearerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bearer erase expected 403, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/gdpr/dsar/erase", strings.NewReader(fmt.Sprintf(`{"user_id":%q}`, boot.User.ID)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member erasing owner expected 403, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/gdpr/dsar/erase", strings.NewReader(fmt.Sprintf(`{"user_id":%q}`, member.ID)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("owner erasing member expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	if len(revokedUsers) != 1 || revokedUsers[0] != member.ID {
		t.Fatalf("expected OnAuthRevoked callback for erased member, got %v", revokedUsers)
	}
}
