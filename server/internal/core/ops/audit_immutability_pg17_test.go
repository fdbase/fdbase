package ops

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/storage"
)

func openTempAuditPG(t *testing.T) (*pgxpool.Pool, string) {
	t.Helper()
	return openTempAuditPGTB(t)
}

func openTempAuditPGTB(t testing.TB) (*pgxpool.Pool, string) {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{
			"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable",
			"postgres://fdbox:fdbox_change_me@127.0.0.1:5435/fdbox?sslmode=disable",
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var adminPool *pgxpool.Pool
	var baseDSN string
	var lastErr error
	for _, cand := range candidates {
		p, err := pgxpool.New(ctx, cand)
		if err != nil {
			lastErr = err
			continue
		}
		if err := p.Ping(ctx); err != nil {
			lastErr = err
			p.Close()
			continue
		}
		adminPool = p
		baseDSN = cand
		break
	}
	if adminPool == nil {
		t.Skipf("PG17 unreachable: %v", lastErr)
	}

	var rnd [6]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		adminPool.Close()
		t.Fatalf("rand: %v", err)
	}
	dbName := "fdbase_audit18_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminPool.Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse dsn: %v", err)
	}
	u.Path = "/" + dbName

	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp db: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate failed: %v", err)
	}
	// Verify idempotency on second run.
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("second storage.Migrate failed: %v", err)
	}

	var orgID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, 'Audit Test Org', 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, "audit-org-"+hex.EncodeToString(rnd[:4])).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	return pool, orgID
}

func TestAuditLogs_PG17_ImmutableTriggerRejectsUpdateAndDelete(t *testing.T) {
	pool, orgID := openTempAuditPG(t)
	ctx := context.Background()

	if err := RecordAudit(ctx, pool, AuditWriteInput{
		OrgID:      orgID,
		ActorType:  "user",
		ActorID:    uuid.NewString(),
		Action:     "security.immutable_check",
		TargetType: "org",
		TargetID:   orgID,
		Detail:     map[string]any{"note": "initial"},
		IPAddr:     "198.51.100.7",
	}); err != nil {
		t.Fatalf("RecordAudit failed: %v", err)
	}

	var rowID int64
	var partName string
	if err := pool.QueryRow(ctx, `
		SELECT id, tableoid::regclass::text
		FROM audit_logs
		WHERE org_id = $1::uuid AND action = 'security.immutable_check'
		LIMIT 1
	`, orgID).Scan(&rowID, &partName); err != nil {
		t.Fatalf("lookup inserted audit row: %v", err)
	}

	assertInsufficientPrivilege := func(op string, err error) {
		t.Helper()
		if err == nil {
			t.Fatalf("SECURITY VIOLATION: %s on audit_logs succeeded; must be blocked by DB trigger", op)
		}
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) {
			t.Fatalf("%s expected *pgconn.PgError, got %T: %v", op, err, err)
		}
		if pgErr.Code != "42501" {
			t.Fatalf("%s expected SQLSTATE 42501 (insufficient_privilege), got %s (%s)", op, pgErr.Code, pgErr.Message)
		}
	}

	// Direct UPDATE on parent partitioned table must fail with insufficient_privilege.
	_, err := pool.Exec(ctx, `UPDATE audit_logs SET action = 'tampered' WHERE id = $1`, rowID)
	assertInsufficientPrivilege("UPDATE audit_logs", err)

	// Direct DELETE on parent partitioned table must fail with insufficient_privilege.
	_, err = pool.Exec(ctx, `DELETE FROM audit_logs WHERE id = $1`, rowID)
	assertInsufficientPrivilege("DELETE audit_logs", err)

	// Direct UPDATE/DELETE targeting the physical partition directly must also fail!
	_, err = pool.Exec(ctx, fmt.Sprintf(`UPDATE %s SET action = 'tampered' WHERE id = $1`, partName), rowID)
	assertInsufficientPrivilege("UPDATE partition "+partName, err)

	_, err = pool.Exec(ctx, fmt.Sprintf(`DELETE FROM %s WHERE id = $1`, partName), rowID)
	assertInsufficientPrivilege("DELETE partition "+partName, err)

	// TRUNCATE on audit_logs must also fail with insufficient_privilege.
	_, err = pool.Exec(ctx, `TRUNCATE TABLE audit_logs`)
	assertInsufficientPrivilege("TRUNCATE audit_logs", err)
}

func TestAuditLogs_PG17_HashChainAndTamperDetection(t *testing.T) {
	pool, orgID := openTempAuditPG(t)
	ctx := context.Background()

	// Write sequential entries and verify chain integrity.
	for i := 0; i < 5; i++ {
		if err := RecordAudit(ctx, pool, AuditWriteInput{
			OrgID:      orgID,
			ActorType:  "user",
			ActorID:    fmt.Sprintf("user-%d", i),
			Action:     fmt.Sprintf("security.seq_%d", i),
			TargetType: "resource",
			TargetID:   fmt.Sprintf("res-%d", i),
			Detail:     map[string]any{"step": i, "secret": "should_be_redacted"},
			IPAddr:     fmt.Sprintf("203.0.113.%d:4500%d", i+1, i),
		}); err != nil {
			t.Fatalf("RecordAudit %d failed: %v", i, err)
		}
	}

	// Concurrent writes must serialize cleanly with zero broken links.
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			errs <- RecordAudit(ctx, pool, AuditWriteInput{
				OrgID:     orgID,
				ActorType: "system",
				ActorID:   "concurrent-worker",
				Action:    fmt.Sprintf("security.concurrent_%d", idx),
				Detail:    map[string]any{"worker": idx},
			})
		}(i)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatalf("concurrent RecordAudit failed: %v", e)
		}
	}

	ver, err := VerifyAuditChain(ctx, pool, orgID)
	if err != nil {
		t.Fatalf("VerifyAuditChain error: %v", err)
	}
	if !ver.Valid {
		t.Fatalf("expected valid audit hash chain, got %+v", ver)
	}
	if ver.CheckedEntries != 13 {
		t.Fatalf("CheckedEntries = %d, want 13", ver.CheckedEntries)
	}
	if ver.LastChainSeq != 13 || ver.LastEntryHash == "" {
		t.Fatalf("unexpected chain head: %+v", ver)
	}

	// Simulate superuser tampering (disable trigger temporarily in isolated test DB) -> VerifyAuditChain MUST catch it.
	var victimID int64
	if err := pool.QueryRow(ctx, `SELECT id FROM audit_logs WHERE org_id = $1::uuid AND chain_seq > 0 ORDER BY id ASC OFFSET 2 LIMIT 1`, orgID).Scan(&victimID); err != nil {
		t.Fatalf("lookup victim row: %v", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs DISABLE TRIGGER trg_audit_logs_immutable`); err != nil {
		t.Fatalf("disable trigger for tamper test: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE audit_logs SET action = 'forged.action' WHERE id = $1`, victimID); err != nil {
		t.Fatalf("tamper update: %v", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs ENABLE TRIGGER trg_audit_logs_immutable`); err != nil {
		t.Fatalf("re-enable trigger: %v", err)
	}

	tampered, err := VerifyAuditChain(ctx, pool, orgID)
	if err != nil {
		t.Fatalf("VerifyAuditChain after tamper returned unexpected error: %v", err)
	}
	if tampered.Valid {
		t.Fatalf("SECURITY VIOLATION: VerifyAuditChain failed to detect tampered row %d: %+v", victimID, tampered)
	}
	if tampered.BrokenEntryID != victimID {
		t.Fatalf("BrokenEntryID = %d, want %d (%+v)", tampered.BrokenEntryID, victimID, tampered)
	}
}

func TestRecordAudit_PG17_NormalizesHostPortIPAndErrors(t *testing.T) {
	pool, orgID := openTempAuditPG(t)
	ctx := context.Background()

	cases := []struct {
		name   string
		rawIP  string
		wantIP string
	}{
		{"ipv4_with_port", "203.0.113.10:54321", "203.0.113.10"},
		{"ipv6_with_port", "[2001:db8::1]:443", "2001:db8::1"},
		{"ipv4_mapped_ipv6", "::ffff:192.0.2.5", "192.0.2.5"},
		{"plain_ipv4", "198.51.100.42", "198.51.100.42"},
		{"xff_list_with_port", "203.0.113.99:8080, 10.0.0.1", "203.0.113.99"},
		{"malformed_ip_does_not_drop", "not-a-valid-ip:xyz", ""},
	}

	for _, tc := range cases {
		action := "ip.test." + tc.name
		if err := RecordAudit(ctx, pool, AuditWriteInput{
			OrgID:     orgID,
			ActorType: "user",
			ActorID:   "tester",
			Action:    action,
			IPAddr:    tc.rawIP,
		}); err != nil {
			t.Fatalf("RecordAudit(%s, ip=%q) failed: %v", tc.name, tc.rawIP, err)
		}
		var storedIP string
		if err := pool.QueryRow(ctx, `
			SELECT COALESCE(host(ip_addr), '')
			FROM audit_logs
			WHERE org_id = $1::uuid AND action = $2
		`, orgID, action).Scan(&storedIP); err != nil {
			t.Fatalf("query stored audit row for %s failed (row was dropped!): %v", tc.name, err)
		}
		if storedIP != tc.wantIP {
			t.Fatalf("%s: stored ip_addr = %q, want %q", tc.name, storedIP, tc.wantIP)
		}
	}

	// Error paths must return error and increment failure counter.
	beforeFail := AuditWriteFailureCount()
	if err := RecordAudit(ctx, pool, AuditWriteInput{OrgID: "not-a-uuid", Action: "x"}); err == nil {
		t.Fatal("expected error for invalid org_id")
	}
	if AuditWriteFailureCount() <= beforeFail {
		t.Fatalf("expected AuditWriteFailureCount to increment on error, before=%d after=%d", beforeFail, AuditWriteFailureCount())
	}
}
