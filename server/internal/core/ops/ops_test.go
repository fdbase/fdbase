package ops

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func openTestPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect pg17: %v", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		t.Fatalf("ping pg17: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		pool.Close()
		t.Fatalf("migrate pg17: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func seedTestOrg(t *testing.T, pool *pgxpool.Pool, baseCurrency string) string {
	t.Helper()
	ctx := context.Background()
	orgID := uuid.NewString()
	slug := "ops-test-" + orgID[:8]
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1::uuid, $2, 'Ops Test Org', 'enterprise', $3, 'zh-CN', 'Asia/Shanghai')
	`, orgID, slug, baseCurrency); err != nil {
		t.Fatalf("insert test org: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM llm_usage_logs WHERE org_id = $1::uuid`, orgID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM audit_logs WHERE org_id = $1::uuid`, orgID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})
	return orgID
}

func TestMetricsCollectorFormatAndMiddleware(t *testing.T) {
	adm := memory.NewAdmission(memory.Config{
		HostMemoryMB:  4096,
		TotalBudgetMB: 1024,
	})
	lease, ok, err := adm.TryAcquire(memory.KindDuckDB, 256)
	if err != nil || !ok {
		t.Fatalf("acquire memory lease: ok=%v err=%v", ok, err)
	}
	defer lease.Release()

	dataDir := t.TempDir()
	mc := NewMetricsCollector(MetricsConfig{
		Admission: adm,
		DataDir:   dataDir,
		StartedAt: time.Now().UTC().Add(-42 * time.Second),
		RoutePattern: func(r *http.Request) string {
			if rc := chi.RouteContext(r.Context()); rc != nil {
				return rc.RoutePattern()
			}
			return ""
		},
	})
	mc.RecordGatewayUsage(1200, 450, 300, 18)
	mc.SetApprovalsPending(3)

	r := chi.NewRouter()
	r.Use(mc.Middleware)
	r.Get("/api/v1/spaces/{slug}/files", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte("ok"))
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
	})
	r.Get("/metrics", func(w http.ResponseWriter, r *http.Request) {
		mc.Handler().ServeHTTP(w, r)
	})

	// Concurrent HTTP load to exercise thread safety under -race.
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "/api/v1/spaces/finance/files", nil)
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)
			if rec.Code != http.StatusCreated {
				t.Errorf("expected 201, got %d", rec.Code)
			}
		}()
	}
	wg.Wait()

	req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected /metrics 200, got %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != prometheusContentType {
		t.Fatalf("unexpected Content-Type: %q", ct)
	}

	body := rec.Body.String()
	requiredTokens := []string{
		`# TYPE fdbase_http_requests_total counter`,
		`fdbase_http_requests_total{method="GET",path="/api/v1/spaces/{slug}/files",status="201"} 16`,
		`# TYPE fdbase_http_request_duration_seconds histogram`,
		`fdbase_http_request_duration_seconds_bucket{le="+Inf"} 16`,
		`fdbase_http_request_duration_seconds_count 16`,
		`# TYPE fdbase_gateway_tokens_total counter`,
		`fdbase_gateway_tokens_total{kind="prompt"} 1200`,
		`fdbase_gateway_tokens_total{kind="completion"} 450`,
		`fdbase_gateway_tokens_total{kind="cached"} 300`,
		`fdbase_gateway_cost_cents_total 18`,
		`fdbase_memory_admission_used_mb 256`,
		`fdbase_memory_admission_budget_mb 1024`,
		`fdbase_approvals_pending 3`,
		`# TYPE fdbase_disk_used_ratio gauge`,
		`fdbase_disk_used_ratio `,
		`# TYPE fdbase_uptime_seconds gauge`,
		`fdbase_uptime_seconds `,
	}
	for _, want := range requiredTokens {
		if !strings.Contains(body, want) {
			t.Errorf("expected /metrics output to contain %q\n--- body ---\n%s", want, body)
		}
	}
}

func TestMetricsCollectorLivePG17(t *testing.T) {
	pool := openTestPool(t)
	ctx := context.Background()
	orgID := seedTestOrg(t, pool, "USD")

	spaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'enterprise', 'metrics-space', 'Metrics Space', 'metrics-space')
	`, spaceID, orgID); err != nil {
		t.Fatalf("seed space: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO approval_requests (org_id, space_id, kind, status)
		VALUES ($1::uuid, $2::uuid, 'tool_l3', 'pending')
	`, orgID, spaceID); err != nil {
		t.Fatalf("seed approval: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO llm_usage_logs (
			created_at, org_id, space_id, model, prompt_tokens, completion_tokens, cached_tokens, estimated_cost_cents
		) VALUES ($1, $2::uuid, $3::uuid, 'gpt-4.1', 500, 200, 100, 12)
	`, time.Now().UTC(), orgID, spaceID); err != nil {
		t.Fatalf("seed llm_usage_logs: %v", err)
	}

	mc := NewMetricsCollector(MetricsConfig{
		Pool:    pool,
		DataDir: t.TempDir(),
	})
	body := mc.Render(ctx)
	if !strings.Contains(body, "fdbase_approvals_pending ") || strings.Contains(body, "fdbase_approvals_pending 0\n") {
		t.Errorf("expected non-zero fdbase_approvals_pending from live PG:\n%s", body)
	}
	if !strings.Contains(body, `fdbase_gateway_tokens_total{kind="prompt"} `) || strings.Contains(body, `fdbase_gateway_tokens_total{kind="prompt"} 0`+"\n") {
		t.Errorf("expected non-zero prompt tokens from live PG:\n%s", body)
	}
	if !strings.Contains(body, "fdbase_gateway_cost_cents_total ") || strings.Contains(body, "fdbase_gateway_cost_cents_total 0\n") {
		t.Errorf("expected non-zero cost cents from live PG:\n%s", body)
	}
}

func TestRedactSensitiveText(t *testing.T) {
	secrets := []string{
		"super_secret_pg_pass_999",
		"sk-proj-abc1234567890XYZsecret",
		"fdb_live_9876543210abcdef",
		"enc:v1:k1:QWxhZGRpbjpvcGVuIHNlc2FtZQ==",
		"my-bearer-jwt-or-secret-token-xyz",
		"deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567",
		"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC",
		"hunter2_json_password",
		"top_secret_webhook_val",
		"my_secret_api_key_val",
		"raw_cred_payload_123",
		"argon2id_salt_and_hash_value",
	}

	input := strings.Join([]string{
		`DATABASE_URL=postgres://fdbase:super_secret_pg_pass_999@127.0.0.1:5435/fdbase?sslmode=disable`,
		`fallback dsn: postgresql://admin:super_secret_pg_pass_999@db.internal:5432/prod`,
		`openai key sk-proj-abc1234567890XYZsecret and fdbase token fdb_live_9876543210abcdef`,
		`cipher: enc:v1:k1:QWxhZGRpbjpvcGVuIHNlc2FtZQ==`,
		`Authorization: Bearer my-bearer-jwt-or-secret-token-xyz`,
		`FDBASE_MASTER_KEY=deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567`,
		"-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END RSA PRIVATE KEY-----",
		`{"password":"hunter2_json_password","secret":"top_secret_webhook_val","api_key":"my_secret_api_key_val","credentials":"raw_cred_payload_123","token":"tok_xyz_999","prompt_tokens":1200,"total_tokens":1500}`,
		`hash=$argon2id$v=19$m=32768,t=3,p=2$argon2id_salt_and_hash_value`,
	}, "\n")

	redacted := RedactSensitiveText(input)
	for _, sec := range secrets {
		if strings.Contains(redacted, sec) {
			t.Errorf("secret %q leaked in redacted output:\n%s", sec, redacted)
		}
	}
	if strings.Contains(redacted, "tok_xyz_999") {
		t.Errorf("JSON token value leaked in redacted output:\n%s", redacted)
	}
	// Non-secret token counts must remain intact.
	if !strings.Contains(redacted, `"prompt_tokens":1200`) || !strings.Contains(redacted, `"total_tokens":1500`) {
		t.Errorf("benign token counters were unexpectedly altered:\n%s", redacted)
	}
}

func TestDualLedgerPG17(t *testing.T) {
	pool := openTestPool(t)
	ctx := context.Background()

	orgID := seedTestOrg(t, pool, "CNY")
	svc := NewDualLedgerService(pool)

	// Empty org must return non-nil slices and base currency CNY.
	emptyReport, err := svc.GetDualLedger(ctx, orgID, 7)
	if err != nil {
		t.Fatalf("GetDualLedger empty org: %v", err)
	}
	if emptyReport.BaseCurrency != "CNY" {
		t.Fatalf("expected base_currency CNY, got %q", emptyReport.BaseCurrency)
	}
	if emptyReport.CostLedger.BySpace == nil || emptyReport.CostLedger.ByModel == nil {
		t.Fatalf("expected non-nil slices on empty report")
	}

	// Seed spaces (one cloud-allowed, one local_only).
	cloudSpaceID := uuid.NewString()
	localSpaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy)
		VALUES
			($1::uuid, $3::uuid, 'enterprise', 'sales-ops', 'Sales Ops', 'sales-ops', 'any'),
			($2::uuid, $3::uuid, 'department', 'finance-local', 'Finance Local', 'finance-local', 'local_only')
	`, cloudSpaceID, localSpaceID, orgID); err != nil {
		t.Fatalf("seed spaces: %v", err)
	}

	// Seed cloud & local providers + alias pricing.
	cloudProvID := uuid.NewString()
	localProvID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO model_providers (id, org_id, slug, name, protocol, pricing_currency, base_url, is_local)
		VALUES
			($1::uuid, $3::uuid, 'openai-cloud', 'OpenAI', 'openai', 'USD', 'https://api.openai.com/v1', false),
			($2::uuid, $3::uuid, 'ollama-local', 'Ollama', 'openai', 'CNY', 'http://127.0.0.1:11434/v1', true)
	`, cloudProvID, localProvID, orgID); err != nil {
		t.Fatalf("seed providers: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO model_aliases (org_id, alias, provider_id, upstream_model, input_price_per_1m_cents, output_price_per_1m_cents, cached_input_price_per_1m_cents)
		VALUES ($1::uuid, 'default', $2::uuid, 'gpt-4.1', 200, 800, 50)
	`, orgID, cloudProvID); err != nil {
		t.Fatalf("seed alias: %v", err)
	}

	// Seed 2 llm_usage_logs rows: 1 cloud (USD -> CNY fx 7.2, 500k cached tokens), 1 local (0 cost).
	// Cache savings on cloud row: 500_000 * (200 - 50) / 1_000_000 * 7.2 = 75 * 7.2 = 540 cents.
	now := time.Now().UTC()
	if _, err := pool.Exec(ctx, `
		INSERT INTO llm_usage_logs (
			created_at, org_id, space_id, provider_id, model, source,
			prompt_tokens, completion_tokens, cached_tokens,
			original_currency, fx_rate_snapshot, estimated_cost_cents, latency_ms
		) VALUES
			($1, $2::uuid, $3::uuid, $5::uuid, 'gpt-4.1', 'gateway', 1000000, 100000, 500000, 'USD', 7.2, 1476, 420),
			($1, $2::uuid, $4::uuid, $6::uuid, 'qwen2.5:14b', 'gateway', 50000, 10000, 0, 'CNY', 1.0, 0, 180)
	`, now, orgID, cloudSpaceID, localSpaceID, cloudProvID, localProvID); err != nil {
		t.Fatalf("seed llm_usage_logs: %v", err)
	}

	// Seed approval_requests (2 pending, 1 approved) and audit_logs (Impact + security events).
	if _, err := pool.Exec(ctx, `
		INSERT INTO approval_requests (org_id, space_id, kind, status, decided_at)
		VALUES
			($1::uuid, $2::uuid, 'tool_l3', 'pending', NULL),
			($1::uuid, $2::uuid, 'extract_import', 'pending', NULL),
			($1::uuid, $2::uuid, 'tool_l3', 'approved', $3)
	`, orgID, cloudSpaceID, now); err != nil {
		t.Fatalf("seed approvals: %v", err)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO audit_logs (created_at, org_id, space_id, actor_type, actor_id, action, impact_metrics, detail)
		VALUES
			($1, $2::uuid, $3::uuid, 'agent', 'agent-1', 'table.extract.commit',
			 '{"documents_processed":10,"risks_blocked":2,"approvals_decided":1,"ai_drafts_accepted":4}'::jsonb,
			 '{"note":"ok"}'::jsonb),
			($1, $2::uuid, $4::uuid, 'system', 'gateway', 'gateway.local_only.blocked',
			 NULL,
			 '{"severity":"high","reason":"cloud blocked in local_only space"}'::jsonb),
			($1, $2::uuid, $3::uuid, 'user', 'u-1', 'auth.revoked',
			 NULL,
			 '{"severity":"security"}'::jsonb)
	`, now, orgID, cloudSpaceID, localSpaceID); err != nil {
		t.Fatalf("seed audit_logs: %v", err)
	}

	// Register a VFS metric collector (simulating core/kb DI wiring in production).
	svc.RegisterMetricCollector(DashboardMetricCollectorFunc{
		Name: "vfs",
		Fn: func(ctx context.Context, scope MetricScope) (ModuleMetricSnapshot, error) {
			var cnt int64
			err := pool.QueryRow(ctx, `
				SELECT COUNT(*)::bigint
				FROM space_files sf
				JOIN spaces sp ON sp.id = sf.space_id
				WHERE sp.org_id = $1::uuid AND sf.deleted_at IS NULL AND sf.updated_at >= $2
				  AND sf.rel_path NOT LIKE '.meetings/%'
			`, scope.OrgID, scope.Since).Scan(&cnt)
			return ModuleMetricSnapshot{DocumentsProcessed: cnt}, err
		},
	})

	report, err := svc.GetDualLedger(ctx, orgID, 7)
	if err != nil {
		t.Fatalf("GetDualLedger: %v", err)
	}

	// Verify CostLedger
	if report.CostLedger.TotalCostCents != 1476 {
		t.Errorf("expected total_cost_cents 1476, got %d", report.CostLedger.TotalCostCents)
	}
	if report.CostLedger.TotalTokens != 1160000 {
		t.Errorf("expected total_tokens 1160000, got %d", report.CostLedger.TotalTokens)
	}
	if report.CostLedger.CacheSavedCents != 540 {
		t.Errorf("expected cache_saved_cents 540, got %d", report.CostLedger.CacheSavedCents)
	}
	if report.CostLedger.LocalRequests != 1 || report.CostLedger.LocalRatio != 0.5 {
		t.Errorf("expected local_requests=1 local_ratio=0.5, got %d / %v", report.CostLedger.LocalRequests, report.CostLedger.LocalRatio)
	}
	if report.CostLedger.SecurityEvents != 2 {
		t.Errorf("expected security_events 2, got %d", report.CostLedger.SecurityEvents)
	}
	if len(report.CostLedger.BySpace) != 2 {
		t.Fatalf("expected 2 spaces in by_space, got %d", len(report.CostLedger.BySpace))
	}
	if report.CostLedger.BySpace[0].SpaceSlug != "sales-ops" || report.CostLedger.BySpace[0].CostCents != 1476 {
		t.Errorf("unexpected top space: %+v", report.CostLedger.BySpace[0])
	}
	if len(report.CostLedger.ByModel) != 2 {
		t.Fatalf("expected 2 models in by_model, got %d", len(report.CostLedger.ByModel))
	}
	if report.CostLedger.ByModel[0].Model != "gpt-4.1" {
		t.Errorf("unexpected top model: %+v", report.CostLedger.ByModel[0])
	}

	// Verify ImpactLedger
	if report.ImpactLedger.DocumentsProcessed != 10 {
		t.Errorf("expected documents_processed 10, got %d", report.ImpactLedger.DocumentsProcessed)
	}
	if report.ImpactLedger.RisksBlocked != 2 {
		t.Errorf("expected risks_blocked 2, got %d", report.ImpactLedger.RisksBlocked)
	}
	if report.ImpactLedger.ApprovalsDecided != 1 {
		t.Errorf("expected approvals_decided 1, got %d", report.ImpactLedger.ApprovalsDecided)
	}
	if report.ImpactLedger.PendingApprovals != 2 {
		t.Errorf("expected pending_approvals 2, got %d", report.ImpactLedger.PendingApprovals)
	}
	if report.ImpactLedger.EstimatedHoursSaved <= 0 {
		t.Errorf("expected positive estimated_hours_saved, got %v", report.ImpactLedger.EstimatedHoursSaved)
	}
}

func TestDualLedgerImpactRealReconciliationAndRejectedSecurityEventsPG17(t *testing.T) {
	pool := openTestPool(t)
	ctx := context.Background()

	orgID := seedTestOrg(t, pool, "USD")
	svc := NewDualLedgerService(pool)

	spaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'enterprise', 'impact-reconcile', 'Impact Reconcile', 'impact-reconcile')
	`, spaceID, orgID); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	now := time.Now().UTC()
	// Seed 3 real documents in space_files (+ 1 internal .meetings mirror that should not be double-counted).
	if _, err := pool.Exec(ctx, `
		INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, updated_at)
		VALUES
			($1::uuid, 'docs/spec.md', 120, 'text/markdown', $2),
			($1::uuid, 'docs/quote.pdf', 4096, 'application/pdf', $2),
			($1::uuid, 'docs/contract.md', 800, 'text/markdown', $2),
			($1::uuid, '.meetings/m1/notes.md', 100, 'text/markdown', $2)
	`, spaceID, now); err != nil {
		t.Fatalf("seed space_files: %v", err)
	}

	// Seed approval_requests (1 pending, 1 approved, 1 rejected) WITHOUT impact_metrics in audit_logs.
	if _, err := pool.Exec(ctx, `
		INSERT INTO approval_requests (org_id, space_id, kind, status, decided_at, created_at, updated_at)
		VALUES
			($1::uuid, $2::uuid, 'workflow_gate', 'pending', NULL, $3, $3),
			($1::uuid, $2::uuid, 'tool_l3', 'approved', $3, $3, $3),
			($1::uuid, $2::uuid, 'tool_l3', 'rejected', $3, $3, $3)
	`, orgID, spaceID, now); err != nil {
		t.Fatalf("seed approval_requests: %v", err)
	}

	// Seed audit_logs with actual approvals.Service convention: action='approval.decided' + detail.decision='rejected'.
	if _, err := pool.Exec(ctx, `
		INSERT INTO audit_logs (created_at, org_id, space_id, actor_type, actor_id, action, detail)
		VALUES
			($1, $2::uuid, $3::uuid, 'user', 'boss-1', 'approval.decided', '{"decision":"rejected","kind":"tool_l3"}'::jsonb)
	`, now, orgID, spaceID); err != nil {
		t.Fatalf("seed rejected audit_log: %v", err)
	}

	// Register a VFS metric collector (simulating core/kb DI wiring in production).
	svc.RegisterMetricCollector(DashboardMetricCollectorFunc{
		Name: "vfs",
		Fn: func(ctx context.Context, scope MetricScope) (ModuleMetricSnapshot, error) {
			var cnt int64
			err := pool.QueryRow(ctx, `
				SELECT COUNT(*)::bigint
				FROM space_files sf
				JOIN spaces sp ON sp.id = sf.space_id
				WHERE sp.org_id = $1::uuid AND sf.deleted_at IS NULL AND sf.updated_at >= $2
				  AND sf.rel_path NOT LIKE '.meetings/%'
			`, scope.OrgID, scope.Since).Scan(&cnt)
			return ModuleMetricSnapshot{DocumentsProcessed: cnt}, err
		},
	})

	report, err := svc.GetDualLedger(ctx, orgID, 7)
	if err != nil {
		t.Fatalf("GetDualLedger: %v", err)
	}

	if report.CostLedger.SecurityEvents != 1 {
		t.Errorf("expected security_events=1 counting approval.decided(rejected), got %d", report.CostLedger.SecurityEvents)
	}
	if report.ImpactLedger.DocumentsProcessed != 3 {
		t.Errorf("expected documents_processed=3 reconciled from space_files, got %d", report.ImpactLedger.DocumentsProcessed)
	}
	if report.ImpactLedger.ApprovalsCreated != 3 {
		t.Errorf("expected approvals_created=3, got %d", report.ImpactLedger.ApprovalsCreated)
	}
	if report.ImpactLedger.ApprovalsDecided != 2 {
		t.Errorf("expected approvals_decided=2, got %d", report.ImpactLedger.ApprovalsDecided)
	}
	if report.ImpactLedger.ApprovalsApproved != 1 || report.ImpactLedger.ApprovalsRejected != 1 {
		t.Errorf("expected approved=1 rejected=1, got %d/%d", report.ImpactLedger.ApprovalsApproved, report.ImpactLedger.ApprovalsRejected)
	}
	if report.ImpactLedger.PendingApprovals != 1 {
		t.Errorf("expected pending_approvals=1, got %d", report.ImpactLedger.PendingApprovals)
	}
	if report.ImpactLedger.RisksBlocked != 1 {
		t.Errorf("expected risks_blocked=1 from rejected approval, got %d", report.ImpactLedger.RisksBlocked)
	}
	if report.ImpactLedger.EstimatedHoursSaved <= 0 {
		t.Errorf("expected positive estimated_hours_saved, got %v", report.ImpactLedger.EstimatedHoursSaved)
	}
}

func TestGenerateSupportBundleZeroSecretLeakPG17(t *testing.T) {
	pool := openTestPool(t)
	ctx := context.Background()
	orgID := seedTestOrg(t, pool, "USD")

	dataDir := t.TempDir()
	rawMasterKey := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	if err := os.WriteFile(filepath.Join(dataDir, ".master.key"), []byte(rawMasterKey), 0o600); err != nil {
		t.Fatalf("write .master.key: %v", err)
	}

	// Canary secrets planted across DB tables and runtime config.
	canaryDSN := "postgres://fdbase:canary_db_pass_777@10.0.0.8:5432/fdbase_prod?sslmode=require"
	canarySK := "sk-live-CANARY9876543210secret"
	canaryFDB := "fdb_canary_token_abcdef123456"
	canaryEnc := "enc:v1:key2026:Q0FOQVJZX0NJUEhFUg=="
	canaryBearer := "canary-bearer-secret-998877"
	canaryPrivKeyBody := "CANARYPRIVATEKEYDATA0123456789ABCDEF"
	canaryJSONPass := "canary_json_password_value"
	canaryWebhookSec := "canary_webhook_secret_xyz"

	auditDetail, _ := json.Marshal(map[string]any{
		"dsn":         canaryDSN,
		"api_key":     canarySK,
		"token":       canaryFDB,
		"password":    canaryJSONPass,
		"secret":      canaryWebhookSec,
		"credentials": map[string]string{"app_secret": "nested_canary_app_secret"},
		"raw_log": strings.Join([]string{
			"failed connecting to " + canaryDSN,
			"Authorization: Bearer " + canaryBearer,
			"FDBASE_MASTER_KEY=" + rawMasterKey,
			"raw master key leak: " + rawMasterKey,
			"cipher=" + canaryEnc,
			"-----BEGIN PRIVATE KEY-----\n" + canaryPrivKeyBody + "\n-----END PRIVATE KEY-----",
		}, " | "),
	})

	if _, err := pool.Exec(ctx, `
		INSERT INTO audit_logs (created_at, org_id, actor_type, actor_id, action, detail)
		VALUES ($1, $2::uuid, 'system', 'diag', 'ops.canary.event', $3::jsonb)
	`, time.Now().UTC(), orgID, auditDetail); err != nil {
		t.Fatalf("seed canary audit_logs: %v", err)
	}

	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 8192, TotalBudgetMB: 2048})
	svc := NewSupportBundleService(SupportBundleConfig{
		Pool:      pool,
		Admission: adm,
		DataDir:   dataDir,
		Version:   "0.2.0-test",
		StartedAt: time.Now().UTC().Add(-2 * time.Minute),
		OrgID:     orgID,
	})
	// Register an optional Layer 3 section provider (simulating mod-channels) with canary secrets
	// to verify plugin-contributed diagnostic sections also pass through secret scrubbing.
	unsub := svc.RegisterSectionProvider("channels_sanitized.json", func(_ context.Context, _ string) (any, error) {
		return []map[string]any{
			{
				"slug":                "canary-slack",
				"plugin_endpoint_url": "https://bot:canary_url_pass@hooks.example.com/events",
				"has_credentials":     true,
				"has_webhook_secret":  true,
				"credentials_enc":     canaryEnc,
			},
		}, nil
	})
	defer unsub()

	var buf bytes.Buffer
	err := svc.Generate(ctx, &buf, orgID)
	if err != nil {
		t.Fatalf("GenerateSupportBundle: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("open support bundle zip: %v", err)
	}

	expectedFiles := map[string]bool{
		"system.json":             false,
		"db_health.json":          false,
		"memory_admission.json":   false,
		"disk.json":               false,
		"channels_sanitized.json": false,
		"recent_audit.json":       false,
	}

	forbiddenCanaries := []string{
		rawMasterKey,
		"canary_db_pass_777",
		"canary_url_pass",
		canarySK,
		canaryFDB,
		canaryEnc,
		canaryBearer,
		canaryPrivKeyBody,
		canaryJSONPass,
		canaryWebhookSec,
		"nested_canary_app_secret",
	}

	// Also assert current DATABASE_URL password never leaks if present in env.
	for _, envKey := range []string{"FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if envDSN := strings.TrimSpace(os.Getenv(envKey)); envDSN != "" {
			forbiddenCanaries = append(forbiddenCanaries, envDSN)
		}
	}

	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open zip entry %s: %v", f.Name, err)
		}
		content, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read zip entry %s: %v", f.Name, err)
		}

		if _, ok := expectedFiles[f.Name]; ok {
			expectedFiles[f.Name] = true
		}

		// Every entry must be valid JSON.
		var parsed any
		if err := json.Unmarshal(content, &parsed); err != nil {
			t.Errorf("zip entry %s is not valid JSON: %v\n%s", f.Name, err, string(content))
		}

		// Zero plaintext secret bytes allowed anywhere in the ZIP!
		text := string(content)
		for _, secret := range forbiddenCanaries {
			if strings.Contains(text, secret) {
				t.Errorf("SECRET LEAK in %s: found %q", f.Name, secret)
			}
		}

		// Spot-check structured contents.
		if f.Name == "db_health.json" {
			var dbh dbHealthSnapshot
			if err := json.Unmarshal(content, &dbh); err != nil {
				t.Fatalf("decode db_health.json: %v", err)
			}
			if !dbh.Connected || dbh.TableCount == 0 || dbh.PartitionCount == 0 || len(dbh.Migrations) == 0 {
				t.Errorf("unexpected db_health.json: %+v", dbh)
			}
		}
		if f.Name == "channels_sanitized.json" {
			var chs []map[string]any
			if err := json.Unmarshal(content, &chs); err != nil {
				t.Fatalf("decode channels_sanitized.json: %v", err)
			}
			if len(chs) != 1 || chs[0]["has_credentials"] != true || chs[0]["has_webhook_secret"] != true {
				t.Errorf("unexpected channels_sanitized.json: %+v", chs)
			}
		}
	}

	for name, seen := range expectedFiles {
		if !seen {
			t.Errorf("missing expected zip entry %q", name)
		}
	}
}

type stubDSARHook struct {
	exported bool
	erased   bool
}

func (h *stubDSARHook) ExportSubject(_ context.Context, _, _ string, dst *DSARExport) error {
	h.exported = true
	dst.Conversations = append(dst.Conversations, DSARConversation{ID: "conv-stub", Title: "Stub Thread"})
	dst.Messages = append(dst.Messages, DSARMessage{ID: 1, ConversationID: "conv-stub", ContentMD: "hello"})
	return nil
}

func (h *stubDSARHook) EraseSubjectTx(_ context.Context, _ pgx.Tx, _, _ string, _ time.Time, counts *DSAREraseCounts) error {
	h.erased = true
	if counts != nil {
		counts.MessagesRedacted++
	}
	return nil
}

func TestSupportBundleGenerateNilPoolGuard(t *testing.T) {
	var buf bytes.Buffer
	svc := NewSupportBundleService(SupportBundleConfig{
		Pool:    nil,
		DataDir: t.TempDir(),
		Version: "0.4.0-test",
	})
	if err := svc.Generate(context.Background(), &buf, ""); err != nil {
		t.Fatalf("SupportBundleService.Generate with nil pool failed: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("open nil-pool support bundle zip: %v", err)
	}
	seen := make(map[string]bool)
	for _, f := range zr.File {
		seen[f.Name] = true
		if f.Name == "db_health.json" {
			rc, err := f.Open()
			if err != nil {
				t.Fatalf("open db_health.json: %v", err)
			}
			raw, _ := io.ReadAll(rc)
			_ = rc.Close()
			var dbh dbHealthSnapshot
			if err := json.Unmarshal(raw, &dbh); err != nil {
				t.Fatalf("decode db_health.json: %v", err)
			}
			if dbh.Connected || dbh.Error == "" {
				t.Fatalf("expected disconnected db_health snapshot for nil pool, got %+v", dbh)
			}
		}
	}
	for _, req := range []string{"system.json", "db_health.json", "memory_admission.json", "disk.json", "recent_audit.json"} {
		if !seen[req] {
			t.Errorf("missing core support bundle entry %q", req)
		}
	}
	if seen["channels_sanitized.json"] {
		t.Errorf("bare kernel support bundle without channels provider must not emit channels_sanitized.json")
	}
}

func TestGDPRDSARExportAndErasePG17(t *testing.T) {
	pool := openTestPool(t)
	ctx := context.Background()
	orgID := seedTestOrg(t, pool, "USD")

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	revokedCh := make(chan drivers.Event, 2)
	sub, err := bus.Subscribe(auth.EventTypeAuthRevoked, func(_ context.Context, ev drivers.Event) {
		revokedCh <- ev
	})
	if err != nil {
		t.Fatalf("subscribe auth.revoked: %v", err)
	}
	defer sub.Unsubscribe()

	// Seed admin actor + target subject user.
	actorID := uuid.NewString()
	targetID := uuid.NewString()
	targetUsername := "gdpr_user_" + targetID[:8]
	targetEmail := targetUsername + "@example.com"
	secretPasswordHash := "$argon2id$v=19$m=32768,t=3,p=2$c29tZXNhbHQ$c29tZWhhc2h2YWx1ZQ"

	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, org_id, username, email, display_name, role, password_hash, status, preferences)
		VALUES
			($1::uuid, $3::uuid, $4, $5, 'Admin Actor', 'owner', NULL, 'active', ''),
			($2::uuid, $3::uuid, $6, $7, 'Alice GDPR', 'member', $8, 'active', 'prefers-dark-mode')
	`, actorID, targetID, orgID, "actor_"+actorID[:8], "actor_"+actorID[:8]+"@example.com", targetUsername, targetEmail, secretPasswordHash); err != nil {
		t.Fatalf("seed users: %v", err)
	}

	// Seed active session & API token for target user.
	rawSessionToken := "session_raw_" + uuid.NewString()
	sessionHash := sha256.Sum256([]byte(rawSessionToken))
	if _, err := pool.Exec(ctx, `
		INSERT INTO auth_sessions (user_id, token_hash, user_agent, expires_at)
		VALUES ($1::uuid, $2, 'test-browser', $3)
	`, targetID, sessionHash[:], time.Now().UTC().Add(24*time.Hour)); err != nil {
		t.Fatalf("seed auth_sessions: %v", err)
	}

	rawAPIToken := auth.APITokenPrefix + "gdpr_test_" + uuid.NewString()
	apiHash := sha256.Sum256([]byte(rawAPIToken))
	if _, err := pool.Exec(ctx, `
		INSERT INTO api_tokens (org_id, user_id, name, token_prefix, token_hash, scopes)
		VALUES ($1::uuid, $2::uuid, 'CLI Token', 'fdb_gdpr', $3, ARRAY['read'])
	`, orgID, targetID, apiHash[:]); err != nil {
		t.Fatalf("seed api_tokens: %v", err)
	}

	// Seed user_identities, space + space_grants, conversation + participants + messages, approval, audit.
	if _, err := pool.Exec(ctx, `
		INSERT INTO user_identities (user_id, provider, tenant_key, external_uid)
		VALUES ($1::uuid, 'google', 'corp', $2)
	`, targetID, "ext-"+targetID[:8]); err != nil {
		t.Fatalf("seed user_identities: %v", err)
	}

	spaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, $3::uuid, 'personal', $4, 'Alice Personal', $4)
	`, spaceID, orgID, targetID, "personal-"+targetUsername); err != nil {
		t.Fatalf("seed space: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission)
		VALUES ($1::uuid, 'user', $2::uuid, 'admin')
	`, spaceID, targetID); err != nil {
		t.Fatalf("seed space_grants: %v", err)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO approval_requests (org_id, space_id, kind, status, requested_by)
		VALUES ($1::uuid, $2::uuid, 'tool_l3', 'pending', $3::uuid)
	`, orgID, spaceID, targetID); err != nil {
		t.Fatalf("seed approval: %v", err)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO audit_logs (created_at, org_id, space_id, actor_type, actor_id, action, detail)
		VALUES ($1, $2::uuid, $3::uuid, 'user', $4, 'space.file.upload', '{"file":"invoice.pdf"}'::jsonb)
	`, time.Now().UTC(), orgID, spaceID, targetID); err != nil {
		t.Fatalf("seed audit_log: %v", err)
	}

	gdprSvc := NewGDPRService(pool, bus)
	hook := &stubDSARHook{}
	unsubHook := gdprSvc.RegisterDSARHook("stub-conversations", hook)
	defer unsubHook()

	// 1. Verify ExportSubject returns portable JSON without password_hash.
	exp, err := gdprSvc.ExportSubject(ctx, orgID, targetID)
	if err != nil {
		t.Fatalf("ExportSubject: %v", err)
	}
	if exp.Profile.ID != targetID || exp.Profile.DisplayName != "Alice GDPR" {
		t.Errorf("unexpected exported profile: %+v", exp.Profile)
	}
	if len(exp.SpaceGrants) != 1 || len(exp.Conversations) != 1 || len(exp.Messages) != 1 || len(exp.Approvals) != 1 || len(exp.Identities) != 1 || len(exp.APITokens) != 1 || len(exp.AuditLogs) != 1 {
		t.Errorf("unexpected export counts: grants=%d convs=%d msgs=%d apvs=%d ids=%d toks=%d audits=%d",
			len(exp.SpaceGrants), len(exp.Conversations), len(exp.Messages), len(exp.Approvals), len(exp.Identities), len(exp.APITokens), len(exp.AuditLogs))
	}
	expJSON, err := json.Marshal(exp)
	if err != nil {
		t.Fatalf("marshal export: %v", err)
	}
	if strings.Contains(string(expJSON), secretPasswordHash) || strings.Contains(string(expJSON), "password_hash") {
		t.Fatalf("password_hash leaked in DSAR export JSON: %s", string(expJSON))
	}

	// 2. Verify EraseSubject executes atomic Right to Erasure and issues compliance certificate.
	cert, err := gdprSvc.EraseSubject(ctx, orgID, actorID, targetID)
	if err != nil {
		t.Fatalf("EraseSubject: %v", err)
	}
	if cert.CertificateID == "" || cert.AuditLogID <= 0 || cert.NewAuthVersion != 2 {
		t.Fatalf("unexpected erase certificate: %+v", cert)
	}
	if cert.Counts.SessionsRevoked != 1 || cert.Counts.APITokensRevoked != 1 || cert.Counts.MessagesRedacted != 1 || cert.Counts.IdentitiesDeleted != 1 || cert.Counts.UsersAnonymized != 1 {
		t.Fatalf("unexpected erase counts: %+v", cert.Counts)
	}

	// Verify users row PII anonymized.
	var (
		dbEmail       *string
		dbDisplayName string
		dbPrefs       string
		dbPassHash    *string
		dbStatus      string
		dbAuthVer     int
	)
	if err := pool.QueryRow(ctx, `
		SELECT email, display_name, preferences, password_hash, status, auth_version
		FROM users
		WHERE id = $1::uuid
	`, targetID).Scan(&dbEmail, &dbDisplayName, &dbPrefs, &dbPassHash, &dbStatus, &dbAuthVer); err != nil {
		t.Fatalf("query erased user: %v", err)
	}
	if dbEmail != nil || dbDisplayName != DSARErasedDisplayName || dbPrefs != "" || dbPassHash != nil || dbStatus != DSARErasedUserStatus || dbAuthVer != 2 {
		t.Errorf("user not properly anonymized: email=%v name=%q prefs=%q pass=%v status=%q auth_ver=%d",
			dbEmail, dbDisplayName, dbPrefs, dbPassHash, dbStatus, dbAuthVer)
	}

	// Verify registered DSAR hook ran atomically during export and erase.
	if !hook.exported || !hook.erased {
		t.Errorf("expected DSAR hook exported=%v erased=%v both true", hook.exported, hook.erased)
	}

	// Verify old session cookie & API token immediately fail authentication.
	authSvc := auth.NewService(pool, bus)
	if _, err := authSvc.AuthenticateSession(ctx, rawSessionToken); err == nil {
		t.Errorf("expected revoked session token to fail auth")
	}
	if _, err := authSvc.AuthenticateAPIToken(ctx, rawAPIToken); err == nil {
		t.Errorf("expected revoked api token to fail auth")
	}

	// Verify immutable compliance certificate persisted in partitioned audit_logs.
	var auditAction, auditTargetID string
	var auditDetailRaw []byte
	if err := pool.QueryRow(ctx, `
		SELECT action, target_id, detail
		FROM audit_logs
		WHERE id = $1 AND org_id = $2::uuid
	`, cert.AuditLogID, orgID).Scan(&auditAction, &auditTargetID, &auditDetailRaw); err != nil {
		t.Fatalf("query compliance audit log: %v", err)
	}
	if auditAction != "gdpr.dsar.erase" || auditTargetID != targetID || !strings.Contains(string(auditDetailRaw), cert.CertificateID) {
		t.Errorf("unexpected compliance audit log: action=%q target=%q detail=%s", auditAction, auditTargetID, string(auditDetailRaw))
	}

	// Verify auth.revoked CloudEvent broadcast.
	select {
	case ev := <-revokedCh:
		if ev.Type != auth.EventTypeAuthRevoked || !strings.Contains(string(ev.Data), targetID) {
			t.Errorf("unexpected auth.revoked event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Errorf("timed out waiting for auth.revoked CloudEvent after DSAR erase")
	}
}
