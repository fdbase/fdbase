package ops

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

type covDSARHook struct {
	exportErr error
	eraseErr  error
	exported  bool
	erased    bool
}

func (h *covDSARHook) ExportSubject(_ context.Context, _, _ string, dst *DSARExport) error {
	h.exported = true
	if h.exportErr != nil {
		return h.exportErr
	}
	dst.Conversations = append(dst.Conversations, DSARConversation{ID: "conv-1", Title: "Hook Conv"})
	return nil
}

func (h *covDSARHook) EraseSubjectTx(_ context.Context, _ pgx.Tx, _, _ string, _ time.Time, counts *DSAREraseCounts) error {
	h.erased = true
	if h.eraseErr != nil {
		return h.eraseErr
	}
	counts.MessagesRedacted += 3
	return nil
}

type hijackableResponseWriter struct {
	httptest.ResponseRecorder
	hijacked bool
}

func (h *hijackableResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h.hijacked = true
	return nil, nil, nil
}

func TestGDPRService_PG17_EdgeCasesAndHookErrors(t *testing.T) {
	pool, orgID := openTempAuditPG(t)
	ctx := context.Background()

	// Nil service & nil pool guards.
	var nilSvc *GDPRService
	if _, err := nilSvc.ExportSubject(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("nil ExportSubject: expected ErrDatabaseRequired, got %v", err)
	}
	if _, err := nilSvc.EraseSubject(ctx, orgID, "admin", uuid.NewString()); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("nil EraseSubject: expected ErrDatabaseRequired, got %v", err)
	}
	nilSvc.RegisterDSARHook("ignored", &covDSARHook{})()

	bus := drivers.NewMemoryEventBus()
	defer bus.Close()
	var revokedEvents []drivers.Event
	_, _ = bus.Subscribe(auth.EventTypeAuthRevoked, func(_ context.Context, ev drivers.Event) {
		revokedEvents = append(revokedEvents, ev)
	})

	svc := NewGDPRService(pool, bus)
	svc.RegisterDSARHook("nil-hook", nil)()

	// Invalid UUID inputs & ErrNotFound.
	if _, err := svc.ExportSubject(ctx, "bad", uuid.NewString()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ExportSubject bad org: %v", err)
	}
	if _, err := svc.ExportSubject(ctx, orgID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ExportSubject bad user: %v", err)
	}
	if _, err := svc.ExportSubject(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ExportSubject missing user: expected ErrNotFound, got %v", err)
	}
	if _, err := svc.EraseSubject(ctx, "bad", "actor", uuid.NewString()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("EraseSubject bad org: %v", err)
	}
	if _, err := svc.EraseSubject(ctx, orgID, "actor", "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("EraseSubject bad user: %v", err)
	}
	if _, err := svc.EraseSubject(ctx, orgID, "actor", uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("EraseSubject missing user: expected ErrNotFound, got %v", err)
	}

	// Seed a user with identity, api_token (NULL scopes), space_grant, approval_request, auth_session, and audit_log.
	userID := uuid.NewString()
	spaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, org_id, username, email, display_name, role, status, preferences)
		VALUES ($1::uuid, $2::uuid, 'dsar_user', 'dsar@example.com', 'DSAR Subject', 'member', 'active', '{"theme":"dark"}')
	`, userID, orgID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'enterprise', 'dsar-space', 'DSAR Space', 'dsar-space')
	`, spaceID, orgID); err != nil {
		t.Fatalf("seed space: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO user_identities (user_id, provider, tenant_key, external_uid)
		VALUES ($1::uuid, 'feishu', 't1', 'ext-uid-1')
	`, userID); err != nil {
		t.Fatalf("seed user_identities: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO api_tokens (org_id, user_id, name, token_prefix, token_hash, scopes)
		VALUES ($1::uuid, $2::uuid, 'ci-key', 'fdb_ci_', 'hash_never_exported', '{}'::text[])
	`, orgID, userID); err != nil {
		t.Fatalf("seed api_tokens: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission)
		VALUES ($1::uuid, 'user', $2::uuid, 'write')
	`, spaceID, userID); err != nil {
		t.Fatalf("seed space_grants: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO approval_requests (org_id, space_id, kind, status, requested_by)
		VALUES ($1::uuid, $2::uuid, 'tool_l3', 'pending', $3::uuid)
	`, orgID, spaceID, userID); err != nil {
		t.Fatalf("seed approval_requests: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO auth_sessions (user_id, token_hash, user_agent, expires_at)
		VALUES ($1::uuid, '\xdeadbeef'::bytea, 'test-ua', now() + interval '1 day')
	`, userID); err != nil {
		t.Fatalf("seed auth_sessions: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO audit_logs (created_at, org_id, actor_type, actor_id, action, detail)
		VALUES (now(), $1::uuid, 'user', $2, 'user.profile.update', '{"password_hash":"must_strip","field":"bio"}'::jsonb)
	`, orgID, userID); err != nil {
		t.Fatalf("seed audit_logs: %v", err)
	}

	// Hook error during ExportSubject (named and unnamed) aborts export cleanly.
	failNamedUnreg := svc.RegisterDSARHook("mod-conv", &covDSARHook{exportErr: errors.New("conv down")})
	if _, err := svc.ExportSubject(ctx, orgID, userID); err == nil || !strings.Contains(err.Error(), `hook "mod-conv"`) {
		t.Fatalf("expected named hook export error, got %v", err)
	}
	failNamedUnreg()

	failUnnamedUnreg := svc.RegisterDSARHook("", &covDSARHook{exportErr: errors.New("anon down")})
	if _, err := svc.ExportSubject(ctx, orgID, userID); err == nil || !strings.Contains(err.Error(), "export dsar hook: anon down") {
		t.Fatalf("expected unnamed hook export error, got %v", err)
	}
	failUnnamedUnreg()

	// Successful export with hook returns all sections and strips password_hash from audit detail.
	goodHook := &covDSARHook{}
	unregGood := svc.RegisterDSARHook("mod-conv", goodHook)
	exp, err := svc.ExportSubject(ctx, orgID, userID)
	if err != nil {
		t.Fatalf("ExportSubject failed: %v", err)
	}
	if !goodHook.exported || len(exp.Identities) != 1 || len(exp.APITokens) != 1 || exp.APITokens[0].Scopes == nil ||
		len(exp.SpaceGrants) != 1 || len(exp.Approvals) != 1 || len(exp.Conversations) != 1 || len(exp.AuditLogs) != 1 {
		t.Fatalf("unexpected DSARExport counts: %+v", exp)
	}
	if _, leaked := exp.AuditLogs[0].Detail["password_hash"]; leaked {
		t.Fatalf("password_hash leaked in DSAR audit export: %#v", exp.AuditLogs[0].Detail)
	}
	unregGood()

	// Hook error during EraseSubject rolls back the ENTIRE transaction (user stays active!).
	unregFailErase := svc.RegisterDSARHook("mod-fail", &covDSARHook{eraseErr: errors.New("tx abort")})
	if _, err := svc.EraseSubject(ctx, orgID, "", userID); err == nil || !strings.Contains(err.Error(), `erase dsar hook "mod-fail"`) {
		t.Fatalf("expected named hook erase error, got %v", err)
	}
	unregFailErase()

	var statusAfterRollback string
	if err := pool.QueryRow(ctx, `SELECT status FROM users WHERE id = $1::uuid`, userID).Scan(&statusAfterRollback); err != nil {
		t.Fatal(err)
	}
	if statusAfterRollback != "active" {
		t.Fatalf("expected tx rollback to preserve active user status, got %q", statusAfterRollback)
	}

	// Unnamed erase hook error also works.
	unregFailEraseAnon := svc.RegisterDSARHook("", &covDSARHook{eraseErr: errors.New("anon abort")})
	if _, err := svc.EraseSubject(ctx, orgID, "", userID); err == nil || !strings.Contains(err.Error(), "erase dsar hook: anon abort") {
		t.Fatalf("expected unnamed hook erase error, got %v", err)
	}
	unregFailEraseAnon()

	// Successful EraseSubject with empty actorID (defaults to "system") + hook + EventBus broadcast.
	eraseHook := &covDSARHook{}
	unregErase := svc.RegisterDSARHook("mod-conv", eraseHook)
	defer unregErase()

	cert, err := svc.EraseSubject(ctx, orgID, "  ", userID)
	if err != nil {
		t.Fatalf("EraseSubject failed: %v", err)
	}
	if cert.ActorID != "system" || !eraseHook.erased ||
		cert.Counts.SessionsRevoked != 1 || cert.Counts.APITokensRevoked != 1 ||
		cert.Counts.IdentitiesDeleted != 1 || cert.Counts.MessagesRedacted != 3 || cert.Counts.UsersAnonymized != 1 {
		t.Fatalf("unexpected DSAREraseCertificate: %+v", cert)
	}
	if len(revokedEvents) != 1 || revokedEvents[0].Type != auth.EventTypeAuthRevoked {
		t.Fatalf("expected auth.revoked event published, got %+v", revokedEvents)
	}
}

func TestMetricsCollector_EdgeCasesStatusRecorderAndNormalization(t *testing.T) {
	// Nil receiver guards.
	var nilMC *MetricsCollector
	if nilMC.UptimeSeconds() != 0 {
		t.Fatal("nil UptimeSeconds expected 0")
	}
	nilMC.RecordHTTPRequest("GET", "/a", 200, time.Second)
	nilMC.RecordGatewayUsage(1, 2, 3, 4)
	nilMC.SetApprovalsPending(5)
	if h := nilMC.MiddlewareWithPattern(nil)(http.NotFoundHandler()); h == nil {
		t.Fatal("nil collector MiddlewareWithPattern should return next handler")
	}

	// Custom unsorted buckets get sorted; future StartedAt clamps UptimeSeconds to 0; negative approvals clamp to 0.
	mc := NewMetricsCollector(MetricsConfig{
		StartedAt: time.Now().UTC().Add(time.Hour),
		Buckets:   []float64{1.0, 0.1, 0.5},
	})
	if mc.UptimeSeconds() != 0 {
		t.Fatalf("future StartedAt should clamp UptimeSeconds to 0, got %v", mc.UptimeSeconds())
	}
	if mc.buckets[0] != 0.1 || mc.buckets[1] != 0.5 || mc.buckets[2] != 1.0 {
		t.Fatalf("expected sorted custom buckets, got %v", mc.buckets)
	}
	mc.SetApprovalsPending(-10)
	if mc.approvalsPending.Load() != 0 {
		t.Fatalf("expected negative pending approvals clamped to 0, got %d", mc.approvalsPending.Load())
	}
	// Empty method defaults to GET, status <= 0 defaults to 200, negative duration clamps to 0.
	mc.RecordHTTPRequest("", "/api/v1/items/12345/sub/"+uuid.NewString()+"?q=1", 0, -5*time.Second)
	mc.RecordHTTPRequest("POST", "/api/v1/items/12345/sub/"+uuid.NewString(), 201, 50*time.Millisecond)
	mc.RecordHTTPRequest("GET", "", 200, 10*time.Millisecond)
	mc.RecordHTTPRequest("GET", "/api/v1/items/12345/sub/"+uuid.NewString(), 404, 10*time.Millisecond)
	rendered := mc.Render(context.Background())
	if !strings.Contains(rendered, `fdbase_http_requests_total{method="GET",path="/api/v1/items/{num}/sub/{id}",status="200"} 1`) {
		t.Fatalf("expected normalized metric path with default GET/200:\n%s", rendered)
	}
	if !strings.Contains(rendered, `fdbase_http_requests_total{method="GET",path="/",status="200"} 1`) {
		t.Fatalf("expected empty path normalized to '/':\n%s", rendered)
	}

	// statusRecorder: Write without WriteHeader, Flush without WriteHeader, Unwrap, Hijack (unsupported & supported).
	baseRec := httptest.NewRecorder()
	sr := &statusRecorder{ResponseWriter: baseRec}
	if sr.Unwrap() != baseRec {
		t.Fatal("statusRecorder.Unwrap() did not return underlying writer")
	}
	if _, _, err := sr.Hijack(); err == nil {
		t.Fatal("expected Hijack error when underlying writer does not implement http.Hijacker")
	}
	sr.Flush()
	if sr.status != http.StatusOK || !sr.wroteHeader {
		t.Fatalf("Flush without WriteHeader should mark 200 OK, got status=%d wrote=%v", sr.status, sr.wroteHeader)
	}

	baseRec2 := httptest.NewRecorder()
	sr2 := &statusRecorder{ResponseWriter: baseRec2}
	if n, err := sr2.Write([]byte("hi")); err != nil || n != 2 || sr2.status != http.StatusOK {
		t.Fatalf("Write without WriteHeader unexpected: n=%d err=%v status=%d", n, err, sr2.status)
	}

	hw := &hijackableResponseWriter{}
	srHijack := &statusRecorder{ResponseWriter: hw}
	if _, _, err := srHijack.Hijack(); err != nil || !hw.hijacked {
		t.Fatalf("expected Hijack delegation to succeed, err=%v hijacked=%v", err, hw.hijacked)
	}

	// normalizeMetricPath, isAllDigits, formatPromFloat edge cases.
	if normalizeMetricPath("") != "/" {
		t.Fatal("empty path should normalize to /")
	}
	if normalizeMetricPath("/a/{slug}/b?x=1") != "/a/{slug}/b" {
		t.Fatalf("template path should be preserved without query")
	}
	if isAllDigits("") || isAllDigits("12a3") || !isAllDigits("908172") {
		t.Fatal("isAllDigits mismatch")
	}
	if formatPromFloat(math.NaN()) != "0" || formatPromFloat(math.Inf(1)) != "0" || formatPromFloat(math.Inf(-1)) != "0" {
		t.Fatal("formatPromFloat should clamp NaN/Inf to '0'")
	}
}

func TestSupportBundle_EdgeCasesProvidersAndErrors(t *testing.T) {
	ctx := context.Background()

	// Nil service & input validation errors.
	var nilSvc *SupportBundleService
	if err := nilSvc.Generate(ctx, &bytes.Buffer{}, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nilSvc.Generate: expected ErrInvalidInput, got %v", err)
	}
	nilSvc.RegisterSectionProvider("x", func(context.Context, string) (any, error) { return nil, nil })()

	if err := GenerateSupportBundle(ctx, nil, SupportBundleConfig{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil writer: expected ErrInvalidInput, got %v", err)
	}
	if err := GenerateSupportBundle(ctx, &bytes.Buffer{}, SupportBundleConfig{OrgID: "not-a-uuid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid org_id: expected ErrInvalidInput, got %v", err)
	}

	t.Setenv("FDBASE_PORT", "8080")
	svc := NewSupportBundleService(SupportBundleConfig{
		DataDir:    "",
		StartedAt:  time.Now().UTC().Add(time.Hour), // future -> uptime clamped to 0
		AuditLimit: 9999,                            // clamped to maxSupportBundleAuditLimit
		SectionProviders: map[string]SupportBundleSectionProvider{
			"provider_err.json": func(context.Context, string) (any, error) {
				return nil, errors.New("boom postgres://admin:supersecret@db:5432/app")
			},
		},
	})
	svc.RegisterSectionProvider("", nil)()
	unreg := svc.RegisterSectionProvider("custom_ok.json", func(context.Context, string) (any, error) {
		return map[string]any{"status": "ok", "api_key": "sk-proj-secret123456789"}, nil
	})

	var zipBuf bytes.Buffer
	if err := svc.Generate(ctx, &zipBuf, ""); err != nil {
		t.Fatalf("SupportBundleService.Generate failed: %v", err)
	}
	unreg()

	zr, err := zip.NewReader(bytes.NewReader(zipBuf.Bytes()), int64(zipBuf.Len()))
	if err != nil {
		t.Fatalf("open support bundle zip: %v", err)
	}
	files := make(map[string]string, len(zr.File))
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		_ = rc.Close()
		files[f.Name] = string(b)
	}
	if !strings.Contains(files["system.json"], `"version": "0.2.0-dev"`) || !strings.Contains(files["system.json"], `"FDBASE_PORT": "8080"`) {
		t.Fatalf("unexpected system.json: %s", files["system.json"])
	}
	if !strings.Contains(files["db_health.json"], "database pool not configured") {
		t.Fatalf("unexpected db_health.json: %s", files["db_health.json"])
	}
	if !strings.Contains(files["disk.json"], `"data_dir not configured"`) {
		t.Fatalf("expected disk not-configured message for empty dir, got %s", files["disk.json"])
	}
	if strings.Contains(files["provider_err.json"], "supersecret") || !strings.Contains(files["provider_err.json"], `"error"`) {
		t.Fatalf("provider_err.json must contain redacted error: %s", files["provider_err.json"])
	}
	if strings.Contains(files["custom_ok.json"], "sk-proj-") || !strings.Contains(files["custom_ok.json"], "[REDACTED]") {
		t.Fatalf("custom_ok.json must redact api_key: %s", files["custom_ok.json"])
	}

	// buildDiskSnapshot empty dataDir & sanitizeJSONValue unmarshalable value & isSensitiveJSONKey edges.
	if ds := buildDiskSnapshot("   "); ds.Error != "data_dir not configured" {
		t.Fatalf("expected data_dir not configured, got %+v", ds)
	}
	ch := make(chan int)
	if got := sanitizeJSONValue(ch, RedactSensitiveText); got != ch {
		t.Fatal("expected unmarshalable value returned as-is")
	}
	if isSensitiveJSONKey("") || isSensitiveJSONKey("prompt_tokens") || !isSensitiveJSONKey("secret_enc") || !isSensitiveJSONKey("token") {
		t.Fatal("isSensitiveJSONKey edge cases failed")
	}

	// PG17: buildRecentAudit global (orgID == "") vs scoped + buildDBHealthSnapshot ping failure on cancelled ctx.
	pool, orgID := openTempAuditPG(t)
	if err := RecordAudit(ctx, pool, AuditWriteInput{
		OrgID:         orgID,
		ActorType:     "system",
		ActorID:       "bundle-test",
		Action:        "bundle.audit",
		ImpactMetrics: map[string]any{"docs": 1},
		Detail:        map[string]any{"note": "hello"},
	}); err != nil {
		t.Fatal(err)
	}
	globalAudit := buildRecentAudit(ctx, pool, "", 10)
	if len(globalAudit) != 1 || globalAudit[0].ImpactMetrics["docs"] == nil || globalAudit[0].Detail["note"] != "hello" {
		t.Fatalf("unexpected global buildRecentAudit: %+v", globalAudit)
	}
	cCtx, cancel := context.WithCancel(ctx)
	cancel()
	if snap := buildDBHealthSnapshot(cCtx, pool); snap.Connected || snap.Error == "" {
		t.Fatalf("expected cancelled ping error in buildDBHealthSnapshot, got %+v", snap)
	}
	if got := buildRecentAudit(cCtx, pool, orgID, 5); len(got) != 0 {
		t.Fatalf("expected empty slice on cancelled buildRecentAudit, got %+v", got)
	}
	// Verify JSON round-trip of sanitizedAuditEntry slice works cleanly.
	if _, err := json.Marshal(globalAudit); err != nil {
		t.Fatal(err)
	}
}
