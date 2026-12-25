package ops

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

type errWriter struct {
	failAfter int
	written   int
	err       error
}

func (w *errWriter) Write(p []byte) (int, error) {
	if w.written >= w.failAfter {
		return 0, w.err
	}
	w.written += len(p)
	return len(p), nil
}

func TestAuditService_NilAndNoPoolBehavior(t *testing.T) {
	ctx := context.Background()
	var nilSvc *AuditService

	// Nil receiver must never panic.
	nilSvc.Record(ctx, AuditWriteInput{OrgID: uuid.NewString(), Action: "test.noop"})
	if err := nilSvc.RecordStrict(ctx, AuditWriteInput{OrgID: uuid.NewString(), Action: "test.noop"}); err != nil {
		t.Fatalf("nilSvc.RecordStrict: expected nil, got %v", err)
	}
	if ver, err := nilSvc.VerifyChain(ctx, "org-1"); !errors.Is(err, ErrDatabaseRequired) || ver.Valid || ver.OrgID != "org-1" {
		t.Fatalf("nilSvc.VerifyChain: got ver=%+v err=%v", ver, err)
	}
	if res, err := nilSvc.List(ctx, AuditListFilter{OrgID: uuid.NewString()}); err != nil || res.Items == nil || res.ActionFacets == nil || len(res.Items) != 0 {
		t.Fatalf("nilSvc.List: got res=%+v err=%v", res, err)
	}

	// Non-nil service with nil pool.
	svc := NewAuditService(nil)
	svc.Record(ctx, AuditWriteInput{OrgID: uuid.NewString(), Action: "test.noop"})
	if err := svc.RecordStrict(ctx, AuditWriteInput{OrgID: uuid.NewString(), Action: "test.noop"}); err != nil {
		t.Fatalf("svc(nil).RecordStrict: expected nil, got %v", err)
	}
	if ver, err := svc.VerifyChain(ctx, "org-2"); !errors.Is(err, ErrDatabaseRequired) || ver.Valid {
		t.Fatalf("svc(nil).VerifyChain: got ver=%+v err=%v", ver, err)
	}
	if res, err := svc.List(ctx, AuditListFilter{OrgID: uuid.NewString()}); err != nil || len(res.Items) != 0 || res.Items == nil {
		t.Fatalf("svc(nil).List: got res=%+v err=%v", res, err)
	}

	health := svc.BuildHealthOverview(ctx, HealthOverviewInput{
		DataDir:     t.TempDir(),
		Version:     "0.9.0-test",
		AuthEnabled: true,
	})
	expectedOverall := "healthy"
	if health.Storage.Status == "warning" {
		expectedOverall = "degraded"
	} else if health.Storage.Status == "critical" {
		expectedOverall = "critical"
	}
	if health.OverallStatus != expectedOverall || health.Database.Configured || health.Runtime.Version != "0.9.0-test" || !health.Security.AuthEnabled {
		t.Fatalf("unexpected BuildHealthOverview without pool (expected overall=%s): %+v", expectedOverall, health)
	}
}

func TestSanitizeAuditMapAndNestedValues(t *testing.T) {
	if got := SanitizeAuditMap(nil); got != nil {
		t.Fatalf("expected nil for empty map, got %#v", got)
	}
	if got := SanitizeAuditMap(map[string]any{}); got != nil {
		t.Fatalf("expected nil for empty map, got %#v", got)
	}

	in := map[string]any{
		"API_KEY":       "sk-1234567890abcdef",
		"  password  ":  "hunter2",
		"safe_note":     "connecting to postgres://admin:secretpass@db.local:5432/app",
		"count":         42,
		"enabled":       true,
		"nested_object": map[string]any{"webhook_secret": "whsec_999", "label": "Bearer my-super-secret-token-12345"},
		"items": []any{
			"plain-text",
			"sk-proj-abc1234567890secret",
			map[string]any{"master_key": "deadbeef", "ok": 1},
			[]any{"fdb_live_9876543210abcdef", 99},
		},
	}

	out := SanitizeAuditMap(in)
	if out["API_KEY"] != "[REDACTED]" {
		t.Fatalf("expected API_KEY redacted, got %v", out["API_KEY"])
	}
	if out["  password  "] != "[REDACTED]" {
		t.Fatalf("expected password redacted, got %v", out["  password  "])
	}
	if strings.Contains(out["safe_note"].(string), "secretpass") {
		t.Fatalf("expected DSN password redacted in safe_note, got %q", out["safe_note"])
	}
	if out["count"] != 42 || out["enabled"] != true {
		t.Fatalf("primitive values altered: %#v", out)
	}
	nested := out["nested_object"].(map[string]any)
	if nested["webhook_secret"] != "[REDACTED]" {
		t.Fatalf("expected nested webhook_secret redacted, got %v", nested["webhook_secret"])
	}
	if strings.Contains(nested["label"].(string), "my-super-secret-token") {
		t.Fatalf("expected Bearer token redacted in nested label, got %q", nested["label"])
	}
	items := out["items"].([]any)
	if items[0] != "plain-text" {
		t.Fatalf("expected plain-text preserved, got %v", items[0])
	}
	if strings.Contains(items[1].(string), "sk-proj-") {
		t.Fatalf("expected sk- key redacted in slice, got %q", items[1])
	}
	if items[2].(map[string]any)["master_key"] != "[REDACTED]" {
		t.Fatalf("expected nested map in slice redacted, got %#v", items[2])
	}
	innerSlice := items[3].([]any)
	if strings.Contains(innerSlice[0].(string), "fdb_live_") || innerSlice[1] != 99 {
		t.Fatalf("expected nested slice redacted and int preserved, got %#v", innerSlice)
	}
}

func TestNormalizeAuditIP_EdgeCases(t *testing.T) {
	if got := NormalizeAuditIP(""); got != nil {
		t.Fatalf("expected nil for empty IP, got %q", *got)
	}
	if got := NormalizeAuditIP("   "); got != nil {
		t.Fatalf("expected nil for whitespace IP, got %q", *got)
	}
	// Trigger net.SplitHostPort fallback where netip.ParseAddrPort fails because port is non-numeric.
	got := NormalizeAuditIP("198.51.100.77:http")
	if got == nil || *got != "198.51.100.77" {
		t.Fatalf("expected SplitHostPort fallback to extract 198.51.100.77, got %v", got)
	}
	gotV6 := NormalizeAuditIP("[2001:db8::9]:https")
	if gotV6 == nil || *gotV6 != "2001:db8::9" {
		t.Fatalf("expected SplitHostPort fallback to extract 2001:db8::9, got %v", gotV6)
	}
	if bad := NormalizeAuditIP("not-a-host:http"); bad != nil {
		t.Fatalf("expected nil for invalid host with service port, got %q", *bad)
	}
}

func TestAuditCursorParseAndFormat(t *testing.T) {
	ts := time.Date(2026, 6, 15, 12, 34, 56, 789012345, time.UTC)
	cursor := formatAuditCursor(ts, 42)
	gotTS, gotID, ok := parseAuditCursor(cursor)
	if !ok {
		t.Fatalf("expected valid cursor %q to parse", cursor)
	}
	if !gotTS.Equal(ts) || gotID != 42 {
		t.Fatalf("cursor roundtrip mismatch: got ts=%v id=%d, want ts=%v id=42", gotTS, gotID, ts)
	}

	// Whitespace around valid cursor is trimmed.
	if _, id, ok := parseAuditCursor("  " + cursor + "\n"); !ok || id != 42 {
		t.Fatalf("expected trimmed cursor to parse, ok=%v id=%d", ok, id)
	}

	invalid := []string{
		"",
		"   ",
		"123456789",
		"abc_12",
		"12345_abc",
		"0_10",
		"-5_10",
		"12345_0",
		"12345_-1",
		"12345_1_extra",
	}
	for _, raw := range invalid {
		if _, _, ok := parseAuditCursor(raw); ok {
			t.Errorf("expected parseAuditCursor(%q) to fail", raw)
		}
	}
}

func TestSanitizeCSVCellAndWriteAuditLogsCSV(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"normal.action", "normal.action"},
		{"=CMD|' /C calc'!A0", "'=CMD|' /C calc'!A0"},
		{"+1+1", "'+1+1"},
		{"-2+3", "'-2+3"},
		{"@SUM(1+1)", "'@SUM(1+1)"},
		{"\tpayload", "'\tpayload"},
		{"\rpayload", "'\rpayload"},
		{"   =1+1", "'   =1+1"},
		{"\n  +evil", "'\n  +evil"},
	}
	for _, tc := range cases {
		if got := SanitizeCSVCell(tc.in); got != tc.want {
			t.Errorf("SanitizeCSVCell(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	ts := time.Date(2026, 7, 1, 8, 30, 0, 0, time.UTC)
	items := []AuditLogEntry{
		{
			ID:            101,
			CreatedAt:     ts,
			ActorType:     "user",
			ActorID:       "=user1",
			ActorUsername: "+alice",
			ActorName:     "@Alice",
			Action:        "security.export",
			TargetType:    "-file",
			TargetID:      "\tfile-9",
			SpaceID:       "space-1",
			IPAddr:        "203.0.113.5",
			Detail:        map[string]any{"note": "ok", "count": 2},
		},
		{
			ID:        102,
			CreatedAt: ts.Add(time.Second),
			ActorType: "system",
			ActorID:   "cron",
			Action:    "backup.created",
		},
	}

	var buf bytes.Buffer
	if err := WriteAuditLogsCSV(&buf, items); err != nil {
		t.Fatalf("WriteAuditLogsCSV failed: %v", err)
	}
	raw := buf.Bytes()
	if len(raw) < 3 || raw[0] != 0xEF || raw[1] != 0xBB || raw[2] != 0xBF {
		t.Fatalf("expected UTF-8 BOM prefix, got %x", raw[:min(3, len(raw))])
	}

	records, err := csv.NewReader(bytes.NewReader(raw[3:])).ReadAll()
	if err != nil {
		t.Fatalf("parse CSV: %v", err)
	}
	if len(records) != 3 {
		t.Fatalf("expected 3 CSV rows (header + 2 items), got %d", len(records))
	}
	if records[0][0] != "id" || records[0][11] != "detail" {
		t.Fatalf("unexpected header: %+v", records[0])
	}
	row1 := records[1]
	if row1[0] != "101" || row1[1] != "2026-07-01T08:30:00Z" ||
		row1[3] != "'=user1" || row1[4] != "'+alice" || row1[5] != "'@Alice" ||
		row1[7] != "'-file" || row1[8] != "'\tfile-9" || !strings.Contains(row1[11], `"note":"ok"`) {
		t.Fatalf("unexpected sanitized row1: %+v", row1)
	}
	if records[2][11] != "" {
		t.Fatalf("expected empty detail column for row2, got %q", records[2][11])
	}

	// Writer errors must propagate cleanly (BOM failure and row/flush failure).
	boom := errors.New("disk full")
	if err := WriteAuditLogsCSV(&errWriter{failAfter: 0, err: boom}, items); !errors.Is(err, boom) {
		t.Fatalf("expected BOM write error, got %v", err)
	}
	if err := WriteAuditLogsCSV(&errWriter{failAfter: 3, err: boom}, items); !errors.Is(err, boom) {
		t.Fatalf("expected CSV flush write error, got %v", err)
	}
}

func TestBuildHealthOverview_MasterKeyBackupsAndMemory(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()

	// Secure 0600 master key + BackupManager + MemoryAdmission.
	keyPath := filepath.Join(dataDir, ".master.key")
	if err := os.WriteFile(keyPath, []byte("0123456789abcdef0123456789abcdef"), 0o600); err != nil {
		t.Fatal(err)
	}
	bm, err := NewBackupManager(BackupConfig{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	rec, err := bm.CreateBackup(ctx, BackupOptions{Label: "health-check"})
	if err != nil {
		t.Fatal(err)
	}
	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096, TotalBudgetMB: 1024})
	lease, ok, err := adm.TryAcquire(memory.KindDuckDB, 128)
	if err != nil || !ok {
		t.Fatalf("acquire lease: ok=%v err=%v", ok, err)
	}
	defer lease.Release()

	ov := BuildHealthOverview(ctx, HealthOverviewInput{
		DataDir:         dataDir,
		Version:         "1.2.3",
		AuthEnabled:     true,
		MemoryAdmission: adm,
		Backups:         bm,
	})
	if !ov.Security.MasterKeyPresent || !ov.Security.MasterKeySecure || ov.Security.MasterKeyMode != "0600" {
		t.Fatalf("expected secure 0600 master key telemetry, got %+v", ov.Security)
	}
	if ov.Storage.BackupsCount != 1 || ov.Storage.BackupsBytes != rec.SizeBytes {
		t.Fatalf("expected 1 backup (%d bytes), got count=%d bytes=%d", rec.SizeBytes, ov.Storage.BackupsCount, ov.Storage.BackupsBytes)
	}
	if ov.Storage.TotalBytes == 0 || ov.Storage.Status == "unknown" {
		t.Fatalf("expected real disk watermark telemetry, got %+v", ov.Storage)
	}
	if ov.Runtime.MemoryBudgetMB != 1024 || ov.Runtime.MemoryUsedMB != 128 {
		t.Fatalf("expected memory admission 128/1024, got %+v", ov.Runtime)
	}

	// Loose permissions (0644) on .master.key must mark MasterKeySecure=false and degrade overall status.
	if err := os.Chmod(keyPath, 0o644); err != nil {
		t.Fatal(err)
	}
	degraded := BuildHealthOverview(ctx, HealthOverviewInput{DataDir: dataDir, Version: "1.2.3"})
	if degraded.Security.MasterKeySecure || degraded.Security.MasterKeyMode != "0644" {
		t.Fatalf("expected insecure 0644 master key detection, got %+v", degraded.Security)
	}
	if degraded.OverallStatus == "healthy" {
		t.Fatalf("expected non-healthy overall status for insecure master key, got %q", degraded.OverallStatus)
	}

	// Empty dataDir leaves storage status "unknown" without failing.
	noDir := BuildHealthOverview(ctx, HealthOverviewInput{DataDir: ""})
	if noDir.Storage.Status != "unknown" || noDir.Security.MasterKeyPresent {
		t.Fatalf("expected unknown storage status for empty data dir, got %+v", noDir.Storage)
	}
}

func TestControlPlane_PG17_AuditServiceListFiltersPaginationAndHealth(t *testing.T) {
	pool, orgID := openTempAuditPG(t)
	ctx := context.Background()
	svc := NewAuditService(pool)

	// Nil pool guards on low-level helpers.
	beforeFail := AuditWriteFailureCount()
	if err := RecordAudit(ctx, nil, AuditWriteInput{OrgID: orgID, Action: "x"}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("RecordAudit(nil): expected ErrDatabaseRequired, got %v", err)
	}
	if err := RecordAudit(ctx, pool, AuditWriteInput{OrgID: orgID, Action: "   "}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RecordAudit(empty action): expected ErrInvalidInput, got %v", err)
	}
	if AuditWriteFailureCount() < beforeFail+2 {
		t.Fatalf("expected AuditWriteFailureCount to increment on validation failures")
	}
	if _, err := VerifyAuditChain(ctx, nil, orgID); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("VerifyAuditChain(nil): expected ErrDatabaseRequired, got %v", err)
	}
	if _, err := VerifyAuditChain(ctx, pool, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("VerifyAuditChain(bad-uuid): expected ErrInvalidInput, got %v", err)
	}
	if _, err := ListAuditLogs(ctx, nil, AuditListFilter{OrgID: orgID}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ListAuditLogs(nil): expected ErrDatabaseRequired, got %v", err)
	}
	if _, err := ListAuditLogs(ctx, pool, AuditListFilter{OrgID: "not-a-uuid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListAuditLogs(bad-uuid): expected ErrInvalidInput, got %v", err)
	}

	// Empty org chain verification succeeds cleanly with CheckedEntries=0.
	emptyVer, err := svc.VerifyChain(ctx, orgID)
	if err != nil || !emptyVer.Valid || emptyVer.CheckedEntries != 0 {
		t.Fatalf("expected empty valid chain, got ver=%+v err=%v", emptyVer, err)
	}

	// Seed a user and space so JOINs populate actor_name, actor_username, and space_id.
	userID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, org_id, username, display_name, role, status)
		VALUES ($1::uuid, $2::uuid, 'auditor_alice', 'Alice Auditor', 'admin', 'active')
	`, userID, orgID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	spaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'enterprise', 'audit-space', 'Audit Space', 'audit-space')
	`, spaceID, orgID); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	// Record 5 audit entries via AuditService (mix of defaults, user actor, space, sensitive detail/impact).
	svc.Record(ctx, AuditWriteInput{
		OrgID:         orgID,
		SpaceID:       spaceID,
		ActorType:     "user",
		ActorID:       userID,
		Action:        "security.login",
		TargetType:    "session",
		TargetID:      "sess-1",
		ImpactMetrics: map[string]any{"hours_saved": 1.5, "api_key": "sk-secret-impact-12345"},
		Detail:        map[string]any{"note": "welcome_alice", "password": "plain-password"},
		IPAddr:        "203.0.113.10:8443",
	})
	entries := []AuditWriteInput{
		{
			OrgID:      orgID,
			SpaceID:    "not-a-uuid-ignored",
			ActorType:  "", // defaults to "user"
			ActorID:    "", // defaults to "system"
			Action:     "security.policy.update",
			TargetType: "policy",
			TargetID:   "pol-1",
			Detail:     map[string]any{"rule": "strict"},
		},
		{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "agent",
			ActorID:    "agent-bot",
			Action:     "gateway.route",
			TargetType: "model",
			TargetID:   "gpt-4.1",
			Detail:     map[string]any{"provider": "openai"},
		},
		{
			OrgID:      orgID,
			ActorType:  "system",
			ActorID:    "scheduler",
			Action:     "gateway",
			TargetType: "model",
			TargetID:   "local-llama",
			Detail:     map[string]any{"note": "exact-match-action"},
		},
		{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "user",
			ActorID:    userID,
			Action:     "backup.created",
			TargetType: "backup",
			TargetID:   "bkp-1",
			Detail:     map[string]any{"keyword_needle": "emerald-fox"},
		},
	}
	for i, in := range entries {
		if err := svc.RecordStrict(ctx, in); err != nil {
			t.Fatalf("RecordStrict[%d] failed: %v", i, err)
		}
	}

	// Verify hash chain through AuditService.
	ver, err := svc.VerifyChain(ctx, orgID)
	if err != nil || !ver.Valid || ver.CheckedEntries != 5 || ver.LastChainSeq != 5 {
		t.Fatalf("VerifyChain expected 5 valid entries, got ver=%+v err=%v", ver, err)
	}

	// Keyset pagination across all 5 entries with Limit=2 (3 pages: 2 + 2 + 1).
	var collected []AuditLogEntry
	cursor := ""
	pages := 0
	for {
		pages++
		page, err := svc.List(ctx, AuditListFilter{
			OrgID:  orgID,
			Limit:  2,
			Cursor: cursor,
		})
		if err != nil {
			t.Fatalf("List page %d failed: %v", pages, err)
		}
		if pages == 1 {
			if page.TotalEstimate != 5 {
				t.Fatalf("TotalEstimate = %d, want 5", page.TotalEstimate)
			}
			if len(page.ActionFacets) != 5 {
				t.Fatalf("expected 5 distinct action facets, got %+v", page.ActionFacets)
			}
		}
		collected = append(collected, page.Items...)
		if !page.HasMore {
			if page.NextCursor != "" {
				t.Fatalf("expected empty NextCursor when HasMore=false, got %q", page.NextCursor)
			}
			break
		}
		if page.NextCursor == "" {
			t.Fatalf("expected non-empty NextCursor when HasMore=true")
		}
		cursor = page.NextCursor
		if pages > 5 {
			t.Fatalf("pagination loop did not terminate")
		}
	}
	if len(collected) != 5 || pages != 3 {
		t.Fatalf("expected 5 items across 3 pages, got %d items in %d pages", len(collected), pages)
	}

	// Confirm user join + redaction on the security.login row.
	var loginRow *AuditLogEntry
	for i := range collected {
		if collected[i].Action == "security.login" {
			loginRow = &collected[i]
			break
		}
	}
	if loginRow == nil {
		t.Fatal("security.login row not found")
	}
	if loginRow.ActorName != "Alice Auditor" || loginRow.ActorUsername != "auditor_alice" {
		t.Fatalf("expected joined user fields, got name=%q username=%q", loginRow.ActorName, loginRow.ActorUsername)
	}
	if loginRow.Detail["password"] != "[REDACTED]" || loginRow.ImpactMetrics["api_key"] != "[REDACTED]" {
		t.Fatalf("expected sensitive fields redacted on read, got detail=%#v impact=%#v", loginRow.Detail, loginRow.ImpactMetrics)
	}

	// Test every filter branch: From, To, ActorID, ActorType, Action (prefix dot, wildcard, exact), TargetType, Query, Limit clamping.
	from := time.Now().UTC().Add(-time.Hour)
	to := time.Now().UTC().Add(time.Hour)

	resPrefixDot, err := svc.List(ctx, AuditListFilter{OrgID: orgID, Action: "security.", From: &from, To: &to, Limit: 999})
	if err != nil || len(resPrefixDot.Items) != 2 {
		t.Fatalf("Action='security.' expected 2 rows, got %d err=%v", len(resPrefixDot.Items), err)
	}

	resWildcard, err := svc.List(ctx, AuditListFilter{OrgID: orgID, Action: "gateway.*", Limit: -1})
	if err != nil || len(resWildcard.Items) != 1 || resWildcard.Items[0].Action != "gateway.route" {
		t.Fatalf("Action='gateway.*' expected 1 row (gateway.route), got %+v err=%v", resWildcard.Items, err)
	}

	resExactOrPrefix, err := svc.List(ctx, AuditListFilter{OrgID: orgID, Action: "gateway"})
	if err != nil || len(resExactOrPrefix.Items) != 2 {
		t.Fatalf("Action='gateway' expected 2 rows (gateway + gateway.route), got %d err=%v", len(resExactOrPrefix.Items), err)
	}

	resActorTarget, err := svc.List(ctx, AuditListFilter{
		OrgID:      orgID,
		ActorID:    "agent-bot",
		ActorType:  "agent",
		TargetType: "model",
		Cursor:     "invalid-cursor-ignored",
	})
	if err != nil || len(resActorTarget.Items) != 1 || resActorTarget.Items[0].TargetID != "gpt-4.1" {
		t.Fatalf("ActorID+ActorType+TargetType filter unexpected: %+v err=%v", resActorTarget.Items, err)
	}

	resQueryDetail, err := svc.List(ctx, AuditListFilter{OrgID: orgID, Query: "emerald-fox"})
	if err != nil || len(resQueryDetail.Items) != 1 || resQueryDetail.Items[0].Action != "backup.created" {
		t.Fatalf("Query detail match unexpected: %+v err=%v", resQueryDetail.Items, err)
	}

	resQueryUser, err := svc.List(ctx, AuditListFilter{OrgID: orgID, Query: "Alice Auditor"})
	if err != nil || len(resQueryUser.Items) != 2 {
		t.Fatalf("Query display_name match expected 2 rows, got %d err=%v", len(resQueryUser.Items), err)
	}

	// BuildHealthOverview via AuditService with live PG17 pool (healthy) and cancelled ctx (critical).
	liveHealth := svc.BuildHealthOverview(ctx, HealthOverviewInput{DataDir: t.TempDir(), Version: "0.5.0"})
	if !liveHealth.Database.Configured || !liveHealth.Database.Connected || liveHealth.Database.PGVersion == "" {
		t.Fatalf("expected connected PG17 health, got %+v", liveHealth.Database)
	}
	cancelledCtx, cancel := context.WithCancel(ctx)
	cancel()
	downHealth := svc.BuildHealthOverview(cancelledCtx, HealthOverviewInput{DataDir: t.TempDir()})
	if downHealth.Database.Connected || downHealth.OverallStatus != "critical" || downHealth.Database.Error == "" {
		t.Fatalf("expected critical health on cancelled DB probe, got %+v", downHealth)
	}

	// RecordAudit with cancelled context fails and increments AuditWriteFailureCount.
	beforeDBFail := AuditWriteFailureCount()
	if err := RecordAudit(cancelledCtx, pool, AuditWriteInput{OrgID: orgID, Action: "fail.ctx"}); err == nil {
		t.Fatal("expected error when inserting audit row with cancelled context")
	}
	if AuditWriteFailureCount() <= beforeDBFail {
		t.Fatalf("expected AuditWriteFailureCount increment on DB insert failure")
	}
}

func TestVerifyAuditChain_PG17_AllTamperAndTruncationModes(t *testing.T) {
	ctx := context.Background()

	newSeededOrg := func(t *testing.T, n int) (*AuditService, string, func(sql string, args ...any)) {
		t.Helper()
		pool, orgID := openTempAuditPG(t)
		svc := NewAuditService(pool)
		for i := 0; i < n; i++ {
			if err := svc.RecordStrict(ctx, AuditWriteInput{
				OrgID:     orgID,
				ActorType: "system",
				ActorID:   "tester",
				Action:    fmt.Sprintf("chain.step_%d", i+1),
			}); err != nil {
				t.Fatalf("seed audit %d: %v", i, err)
			}
		}
		execTamper := func(sql string, args ...any) {
			t.Helper()
			if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs DISABLE TRIGGER trg_audit_logs_immutable`); err != nil {
				t.Fatalf("disable trigger: %v", err)
			}
			if _, err := pool.Exec(ctx, sql, args...); err != nil {
				t.Fatalf("tamper SQL failed (%s): %v", sql, err)
			}
			if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs ENABLE TRIGGER trg_audit_logs_immutable`); err != nil {
				t.Fatalf("enable trigger: %v", err)
			}
		}
		return svc, orgID, execTamper
	}

	t.Run("sequence_gap", func(t *testing.T) {
		svc, orgID, tamper := newSeededOrg(t, 24)
		tamper(`
			UPDATE audit_logs SET chain_seq = 999
			WHERE id = (
				SELECT id FROM audit_logs WHERE org_id = $1::uuid AND chain_seq > 0 ORDER BY chain_shard ASC, chain_seq ASC LIMIT 1
			)
		`, orgID)
		ver, err := svc.VerifyChain(ctx, orgID)
		if err != nil || ver.Valid || !strings.Contains(ver.BrokenReason, "sequence gap") {
			t.Fatalf("expected sequence gap detection, got ver=%+v err=%v", ver, err)
		}
	})

	t.Run("prev_hash_mismatch", func(t *testing.T) {
		svc, orgID, tamper := newSeededOrg(t, 24)
		tamper(`
			UPDATE audit_logs SET prev_hash = 'deadbeef'
			WHERE id = (
				SELECT id FROM audit_logs WHERE org_id = $1::uuid AND chain_seq > 0 ORDER BY chain_shard ASC, chain_seq ASC LIMIT 1
			)
		`, orgID)
		ver, err := svc.VerifyChain(ctx, orgID)
		if err != nil || ver.Valid || !strings.Contains(ver.BrokenReason, "prev_hash mismatch") {
			t.Fatalf("expected prev_hash mismatch detection, got ver=%+v err=%v", ver, err)
		}
	})

	t.Run("tail_truncation", func(t *testing.T) {
		svc, orgID, tamper := newSeededOrg(t, 24)
		tamper(`
			DELETE FROM audit_logs
			WHERE id = (
				SELECT id FROM audit_logs
				WHERE org_id = $1::uuid AND chain_seq > 0
				ORDER BY chain_shard ASC, chain_seq DESC
				LIMIT 1
			)
		`, orgID)
		ver, err := svc.VerifyChain(ctx, orgID)
		if err != nil || ver.Valid || !strings.Contains(ver.BrokenReason, "tail truncated") {
			t.Fatalf("expected tail truncation detection, got ver=%+v err=%v", ver, err)
		}
	})

	t.Run("missing_chain_head_record", func(t *testing.T) {
		pool, orgID := openTempAuditPG(t)
		svc := NewAuditService(pool)
		if err := svc.RecordStrict(ctx, AuditWriteInput{OrgID: orgID, ActorType: "system", ActorID: "t", Action: "a.1"}); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM audit_log_chain_heads WHERE org_id = $1::uuid`, orgID); err != nil {
			t.Fatalf("delete chain head: %v", err)
		}
		ver, err := svc.VerifyChain(ctx, orgID)
		if err != nil || ver.Valid || !strings.Contains(ver.BrokenReason, "missing audit_log_chain_heads") {
			t.Fatalf("expected missing chain head detection, got ver=%+v err=%v", ver, err)
		}
	})

	t.Run("legacy_unchained_counted", func(t *testing.T) {
		pool, orgID := openTempAuditPG(t)
		svc := NewAuditService(pool)
		if err := svc.RecordStrict(ctx, AuditWriteInput{OrgID: orgID, ActorType: "system", ActorID: "t", Action: "a.1"}); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs DISABLE TRIGGER ALL`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO audit_logs (created_at, org_id, actor_type, actor_id, action, chain_seq, prev_hash, entry_hash)
			VALUES (now() - interval '1 hour', $1::uuid, 'system', 'legacy', 'legacy.event', 0, '', '')
		`, orgID); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs ENABLE TRIGGER ALL`); err != nil {
			t.Fatal(err)
		}
		ver, err := svc.VerifyChain(ctx, orgID)
		if err != nil || !ver.Valid || ver.LegacyUnchained != 1 || ver.CheckedEntries != 1 {
			t.Fatalf("expected valid chain with LegacyUnchained=1, got ver=%+v err=%v", ver, err)
		}
	})
}
