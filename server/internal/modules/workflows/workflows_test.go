package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type testPGFixture struct {
	pool      *pgxpool.Pool
	orgID     string
	otherOrg  string
	spaceID   string
	spaceSlug string
	userID    string
}

func openTestPG(t *testing.T) testPGFixture {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping failed: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("kernel storage.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("workflows.Migrate failed: %v", err)
	}

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	orgSlug := "wf-org-" + suffix
	otherOrgSlug := "wf-org-b-" + suffix
	spaceSlug := "wf-space-" + suffix
	username := "wf_user_" + suffix

	var orgID, otherOrgID, userID, spaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, orgSlug, "Workflows Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, otherOrgSlug, "Workflows Other Org "+suffix).Scan(&otherOrgID); err != nil {
		t.Fatalf("seed other org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Workflow Tester', 'owner', 'active')
		RETURNING id::text
	`, orgID, username, username+"@test.local").Scan(&userID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Workflows Test Space', $4)
		RETURNING id::text
	`, orgID, userID, spaceSlug, "/tmp/fdbase-test/"+spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id IN ($1::uuid, $2::uuid)`, orgID, otherOrgID)
	})

	return testPGFixture{
		pool:      pool,
		orgID:     orgID,
		otherOrg:  otherOrgID,
		spaceID:   spaceID,
		spaceSlug: spaceSlug,
		userID:    userID,
	}
}

func TestModuleManifestValidationAndRegistry(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(nil, nil, bus)
	manifest := mod.Manifest()
	if err := manifest.Validate(); err != nil {
		t.Fatalf("Manifest.Validate() failed: %v", err)
	}
	if manifest.SchemaVersion != extsdk.SchemaVersionV2 {
		t.Fatalf("expected schemaVersion %s, got %q", extsdk.SchemaVersionV2, manifest.SchemaVersion)
	}
	if manifest.ID != "fdbase.workflows" || manifest.Slug != "workflows" {
		t.Fatalf("unexpected id/slug: %s / %s", manifest.ID, manifest.Slug)
	}
	if manifest.Runtime.Tier != extsdk.TierInProcess {
		t.Fatalf("expected tier in_process, got %q", manifest.Runtime.Tier)
	}
	if manifest.Storage == nil || manifest.Storage.PGIsolation != extsdk.IsolationModuleNamespace {
		t.Fatalf("expected storage.pgIsolation module_namespace, got %+v", manifest.Storage)
	}

	reg := registry.New()
	if err := reg.Register(mod); err != nil {
		t.Fatalf("registry.Register(mod) failed: %v", err)
	}

	subs := reg.SubscribersForEvent(extsdk.EventApprovalDecided)
	if len(subs) != 1 || subs[0].Slug != "workflows" || subs[0].Handler == nil {
		t.Fatalf("expected workflows extension subscribed to approval.decided, got %+v", subs)
	}
	if len(reg.SubscribersForEvent(extsdk.EventVFSFileUpserted)) != 1 {
		t.Fatalf("expected subscription to vfs.file.upserted")
	}
	if len(reg.SubscribersForEvent(extsdk.EventBaseRecordUpserted)) != 1 {
		t.Fatalf("expected subscription to base.record.upserted")
	}

	ctx := context.Background()
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start failed: %v", err)
	}
	hs, err := reg.CheckHealth(ctx, "workflows")
	if err != nil || !hs.Healthy || hs.State != "ready" {
		t.Fatalf("expected healthy ready status, got %+v (err=%v)", hs, err)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("mod.Stop failed: %v", err)
	}
	hs2 := mod.Health(ctx)
	if hs2.State != "stopped" {
		t.Fatalf("expected stopped state after Stop, got %+v", hs2)
	}
}

func TestMigrateIdempotentAndFiveTables(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	// Run Migrate a second time to verify strict idempotency (including NULLS NOT DISTINCT seeds).
	if err := Migrate(ctx, fx.pool); err != nil {
		t.Fatalf("second workflows.Migrate call failed: %v", err)
	}

	var migCount int
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM module_schema_migrations WHERE module_slug = 'workflows'
	`).Scan(&migCount); err != nil {
		t.Fatalf("query module_schema_migrations: %v", err)
	}
	if migCount != len(EmbeddedMigrations()) {
		t.Fatalf("expected %d recorded migrations for module_slug=workflows, got %d", len(EmbeddedMigrations()), migCount)
	}

	expectedTables := []string{
		"workflows",
		"workflow_schedules",
		"workflow_runs",
		"workflow_node_runs",
		"calendar_holidays",
		"workflow_run_waits",
		"workflow_credentials",
		"workflow_plugin_kv",
	}
	for _, tbl := range expectedTables {
		var exists bool
		if err := fx.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM information_schema.tables
				WHERE table_schema = 'public' AND table_name = $1
			)
		`, tbl).Scan(&exists); err != nil {
			t.Fatalf("check table %s: %v", tbl, err)
		}
		if !exists {
			t.Fatalf("expected mod-workflows table %q to exist", tbl)
		}
	}

	// Verify all 7 built-in country calendars were seeded without duplicate NULL rows.
	var countryCount int
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(DISTINCT country_code) FROM calendar_holidays WHERE org_id IS NULL AND source = 'builtin'
	`).Scan(&countryCount); err != nil {
		t.Fatalf("count builtin countries: %v", err)
	}
	if countryCount < 7 {
		t.Fatalf("expected at least 7 built-in holiday countries (CN/US/GB/DE/JP/SG/HK), got %d", countryCount)
	}
}

func TestHolidaysCNMakeupWorkdaysUSParallelAndOrgOverride(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil, nil)

	mustDate := func(s string) time.Time {
		d, err := time.Parse("2006-01-02", s)
		if err != nil {
			t.Fatalf("parse date %s: %v", s, err)
		}
		return d
	}

	// 1. Parallel CN vs US evaluation on the same dates.
	// 2026-10-01 (Thursday): CN National Day (off) vs US normal workday (workday).
	cnOct1, err := svc.IsWorkday(ctx, fx.orgID, "CN", mustDate("2026-10-01"))
	if err != nil || cnOct1 {
		t.Fatalf("expected CN 2026-10-01 to be off-day (isWorkday=false), got %v (err=%v)", cnOct1, err)
	}
	usOct1, err := svc.IsWorkday(ctx, fx.orgID, "US", mustDate("2026-10-01"))
	if err != nil || !usOct1 {
		t.Fatalf("expected US 2026-10-01 to be workday (true), got %v (err=%v)", usOct1, err)
	}

	// 2026-10-10 (Saturday): CN statutory makeup workday (is_off_day=false -> workday=true!) vs US Saturday (off).
	cnOct10, err := svc.IsWorkday(ctx, fx.orgID, "CN", mustDate("2026-10-10"))
	if err != nil || !cnOct10 {
		t.Fatalf("expected CN 2026-10-10 makeup Saturday to be workday (true), got %v (err=%v)", cnOct10, err)
	}
	usOct10, err := svc.IsWorkday(ctx, fx.orgID, "US", mustDate("2026-10-10"))
	if err != nil || usOct10 {
		t.Fatalf("expected US 2026-10-10 Saturday to be off-day (false), got %v (err=%v)", usOct10, err)
	}

	// 2026-07-03 (Friday): US Independence Day Observed (off) vs CN normal Friday (workday).
	usJul3, err := svc.IsWorkday(ctx, fx.orgID, "US", mustDate("2026-07-03"))
	if err != nil || usJul3 {
		t.Fatalf("expected US 2026-07-03 to be off-day (false), got %v (err=%v)", usJul3, err)
	}
	cnJul3, err := svc.IsWorkday(ctx, fx.orgID, "CN", mustDate("2026-07-03"))
	if err != nil || !cnJul3 {
		t.Fatalf("expected CN 2026-07-03 to be workday (true), got %v (err=%v)", cnJul3, err)
	}

	// 2. Org-level override: orgA makes 2026-10-01 a duty workday and 2026-03-11 a company holiday;
	//    otherOrg must continue seeing global defaults!
	imported, err := svc.ImportHolidays(ctx, fx.orgID, "CN", []HolidayEntry{
		{Date: "2026-10-01", IsOffDay: false, Name: "国庆值班日", Source: "org_override"},
		{Date: "2026-03-11", IsOffDay: true, Name: "司庆休息日", Source: "org_override"},
	})
	if err != nil || imported != 2 {
		t.Fatalf("ImportHolidays org override failed: imported=%d err=%v", imported, err)
	}

	orgACheckOct1, err := svc.CheckHoliday(ctx, fx.orgID, "CN", mustDate("2026-10-01"))
	if err != nil || !orgACheckOct1.IsWorkday || !orgACheckOct1.OrgOverride {
		t.Fatalf("expected orgA 2026-10-01 override workday=true, got %+v (err=%v)", orgACheckOct1, err)
	}
	orgBCheckOct1, err := svc.CheckHoliday(ctx, fx.otherOrg, "CN", mustDate("2026-10-01"))
	if err != nil || orgBCheckOct1.IsWorkday || orgBCheckOct1.OrgOverride {
		t.Fatalf("expected otherOrg 2026-10-01 to remain global holiday, got %+v (err=%v)", orgBCheckOct1, err)
	}

	orgAMar11, err := svc.IsWorkday(ctx, fx.orgID, "CN", mustDate("2026-03-11"))
	if err != nil || orgAMar11 {
		t.Fatalf("expected orgA 2026-03-11 company holiday (false), got %v (err=%v)", orgAMar11, err)
	}
	orgBMar11, err := svc.IsWorkday(ctx, fx.otherOrg, "CN", mustDate("2026-03-11"))
	if err != nil || !orgBMar11 {
		t.Fatalf("expected otherOrg 2026-03-11 to remain normal Wednesday (true), got %v (err=%v)", orgBMar11, err)
	}

	// 3. ImportICS multi-day holiday + makeup workday override for orgA in country FR.
	icsDoc := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"BEGIN:VEVENT",
		"DTSTART;VALUE=DATE:20260714",
		"DTEND;VALUE=DATE:20260716",
		"SUMMARY:Bastille Break",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"DTSTART;VALUE=DATE:20260718",
		"SUMMARY:Summer Makeup Workday",
		"X-FDBASE-IS-OFF-DAY:FALSE",
		"END:VEVENT",
		"END:VCALENDAR",
	}, "\r\n")
	icsCount, err := svc.ImportICS(ctx, fx.orgID, "FR", icsDoc)
	if err != nil || icsCount != 3 {
		t.Fatalf("ImportICS failed: count=%d err=%v", icsCount, err)
	}
	if wd, err := svc.IsWorkday(ctx, fx.orgID, "FR", mustDate("2026-07-14")); err != nil || wd {
		t.Fatalf("expected FR 2026-07-14 off-day from ICS, got %v (err=%v)", wd, err)
	}
	if wd, err := svc.IsWorkday(ctx, fx.orgID, "FR", mustDate("2026-07-15")); err != nil || wd {
		t.Fatalf("expected FR 2026-07-15 off-day from multi-day ICS, got %v (err=%v)", wd, err)
	}
	if wd, err := svc.IsWorkday(ctx, fx.orgID, "FR", mustDate("2026-07-18")); err != nil || !wd {
		t.Fatalf("expected FR 2026-07-18 Saturday makeup workday from ICS, got %v (err=%v)", wd, err)
	}

	// 4. NextScheduledRun respecting timezone + workdays_only + CN National Day & makeup Saturday.
	shLoc, _ := time.LoadLocation("Asia/Shanghai")
	cnSched := WorkflowSchedule{
		CronExpr:       "0 9 * * *",
		Timezone:       "Asia/Shanghai",
		HolidayCountry: "CN",
		WorkdaysOnly:   true,
	}
	// From 2026-09-30 10:00 CST (for otherOrg without Oct 1 override), must skip Oct 1-7 and hit Oct 8 09:00 CST.
	fromSep30 := time.Date(2026, 9, 30, 10, 0, 0, 0, shLoc)
	nextAfterHoliday, err := svc.NextScheduledRun(ctx, fx.otherOrg, cnSched, fromSep30)
	if err != nil {
		t.Fatalf("NextScheduledRun CN holiday skip failed: %v", err)
	}
	wantOct8 := time.Date(2026, 10, 8, 9, 0, 0, 0, shLoc).UTC()
	if !nextAfterHoliday.Equal(wantOct8) {
		t.Fatalf("expected next CN workday run %s, got %s", wantOct8, nextAfterHoliday)
	}

	// From 2026-10-09 10:00 CST, next workday is Saturday 2026-10-10 09:00 CST (CN makeup workday!).
	fromOct9 := time.Date(2026, 10, 9, 10, 0, 0, 0, shLoc)
	nextMakeupSat, err := svc.NextScheduledRun(ctx, fx.otherOrg, cnSched, fromOct9)
	if err != nil {
		t.Fatalf("NextScheduledRun CN makeup Saturday failed: %v", err)
	}
	wantOct10 := time.Date(2026, 10, 10, 9, 0, 0, 0, shLoc).UTC()
	if !nextMakeupSat.Equal(wantOct10) {
		t.Fatalf("expected next CN run on makeup Saturday %s, got %s", wantOct10, nextMakeupSat)
	}

	// US Independence Day Observed (2026-07-03 Fri) + weekend -> skips to Monday 2026-07-06 09:00 America/New_York.
	nyLoc, _ := time.LoadLocation("America/New_York")
	usSched := WorkflowSchedule{
		CronExpr:       "0 9 * * *",
		Timezone:       "America/New_York",
		HolidayCountry: "US",
		WorkdaysOnly:   true,
	}
	fromJul2 := time.Date(2026, 7, 2, 10, 0, 0, 0, nyLoc)
	nextUS, err := svc.NextScheduledRun(ctx, fx.orgID, usSched, fromJul2)
	if err != nil {
		t.Fatalf("NextScheduledRun US failed: %v", err)
	}
	wantJul6 := time.Date(2026, 7, 6, 9, 0, 0, 0, nyLoc).UTC()
	if !nextUS.Equal(wantJul6) {
		t.Fatalf("expected next US workday run %s, got %s", wantJul6, nextUS)
	}
}

func TestWorkflowCRUDAndEmptySlices(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil, nil)

	// Empty list must return non-nil slice serializing to "[]".
	emptyList, err := svc.ListWorkflows(ctx, ListWorkflowsFilter{SpaceID: fx.spaceID})
	if err != nil {
		t.Fatalf("ListWorkflows empty failed: %v", err)
	}
	if emptyList == nil || len(emptyList) != 0 {
		t.Fatalf("expected non-nil empty []Workflow, got %#v", emptyList)
	}
	rawEmpty, _ := json.Marshal(emptyList)
	if string(rawEmpty) != "[]" {
		t.Fatalf("expected JSON [], got %s", string(rawEmpty))
	}

	// Create workflow with default run_as_service_principal=true.
	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		SpaceSlug:   fx.spaceSlug,
		Name:        "Morning Quote Briefing",
		Description: "Daily workday quote summary",
		TriggerType: TriggerSchedule,
		Steps: []WorkflowStep{
			{ID: "notify_1", Name: "Send Summary", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"hello"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow failed: %v", err)
	}
	if !wf.RunAsServicePrincipal || !wf.Enabled || wf.Version != 1 {
		t.Fatalf("unexpected defaults: sp=%v enabled=%v version=%d", wf.RunAsServicePrincipal, wf.Enabled, wf.Version)
	}

	// Upsert schedule and verify next_run_at populated.
	sched, err := svc.UpsertSchedule(ctx, UpsertScheduleInput{
		WorkflowID:     wf.ID,
		CronExpr:       "0 9 * * *",
		Timezone:       "Asia/Shanghai",
		HolidayCountry: "CN",
		WorkdaysOnly:   true,
	})
	if err != nil {
		t.Fatalf("UpsertSchedule failed: %v", err)
	}
	if sched.NextRunAt == nil || sched.NextRunAt.IsZero() {
		t.Fatalf("expected computed next_run_at, got %+v", sched)
	}

	// Empty runs list must return non-nil [].
	emptyRuns, err := svc.ListRuns(ctx, wf.ID, 20)
	if err != nil || emptyRuns == nil || len(emptyRuns) != 0 {
		t.Fatalf("expected empty non-nil runs slice, got %#v (err=%v)", emptyRuns, err)
	}

	// Toggle off -> TriggerRun must reject with ErrWorkflowDisabled.
	toggled, err := svc.ToggleWorkflow(ctx, wf.ID, false)
	if err != nil || toggled.Enabled || toggled.Version != 2 {
		t.Fatalf("ToggleWorkflow(false) unexpected result: %+v (err=%v)", toggled, err)
	}
	if _, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{}); !errors.Is(err, ErrWorkflowDisabled) {
		t.Fatalf("expected ErrWorkflowDisabled when disabled, got %v", err)
	}

	// Toggle back on & delete.
	if _, err := svc.ToggleWorkflow(ctx, wf.ID, true); err != nil {
		t.Fatalf("ToggleWorkflow(true) failed: %v", err)
	}
	if err := svc.DeleteWorkflow(ctx, wf.ID); err != nil {
		t.Fatalf("DeleteWorkflow failed: %v", err)
	}
	if _, err := svc.GetWorkflow(ctx, wf.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
}

func TestAntiStormGuardrails(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	var notifyCount atomic.Int32
	var flushedPayloads []map[string]any
	var mu sync.Mutex

	exec := ActionExecutorFuncs{
		NotifyFunc: func(_ context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
			notifyCount.Add(1)
			var m map[string]any
			_ = json.Unmarshal(config, &m)
			mu.Lock()
			flushedPayloads = append(flushedPayloads, m)
			mu.Unlock()
			return json.RawMessage(`{"delivered":true}`), nil
		},
	}

	svc := NewService(fx.pool, exec, nil)

	// Workflow configured with dedupe_window_seconds=300.
	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		SpaceID:       fx.spaceID,
		Name:          "Anti-Storm Guardrail Flow",
		TriggerType:   TriggerEvent,
		TriggerConfig: json.RawMessage(`{"dedupe_window_seconds":300}`),
		Steps: []WorkflowStep{
			{ID: "n1", Name: "Notify", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"alert"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow failed: %v", err)
	}

	// Guardrail #1: depth == 3 succeeds; depth == 4 is hard-blocked with ErrMaxDepthExceeded.
	runDepth3, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{Depth: 3, DedupeKey: "depth-ok"})
	if err != nil || runDepth3.Status != RunStatusSucceeded {
		t.Fatalf("expected depth=3 run to succeed, got status=%s err=%v", runDepth3.Status, err)
	}
	if _, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{Depth: 4, DedupeKey: "depth-too-deep"}); !errors.Is(err, ErrMaxDepthExceeded) {
		t.Fatalf("expected ErrMaxDepthExceeded for depth=4, got %v", err)
	}

	// Guardrail #2: dedupe_window suppresses duplicate (workflow_id, dedupe_key) within window.
	beforeCount := notifyCount.Load()
	runFirst, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{DedupeKey: "order-1001"})
	if err != nil || runFirst.Status != RunStatusSucceeded {
		t.Fatalf("expected first order-1001 run to succeed, got status=%s err=%v", runFirst.Status, err)
	}
	runDup, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{DedupeKey: "order-1001"})
	if err != nil {
		t.Fatalf("expected deduped run to return nil error, got %v", err)
	}
	if runDup.Status != RunStatusDeduped {
		t.Fatalf("expected status='deduped', got %q", runDup.Status)
	}
	if len(runDup.Nodes) != 0 {
		t.Fatalf("expected 0 executed nodes for deduped run, got %d", len(runDup.Nodes))
	}
	if got := notifyCount.Load() - beforeCount; got != 1 {
		t.Fatalf("expected executor.Notify called once despite duplicate trigger, got %d", got)
	}

	// Guardrail #3: digest_by_user coalesces multiple alerts per recipient into 1 summary card.
	wfDigest, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		SpaceID:     fx.spaceID,
		Name:        "Low Margin Alert",
		TriggerType: TriggerManual,
		Steps: []WorkflowStep{
			{
				ID:   "digest_notify",
				Name: "Digest Notify",
				Type: StepTypeNotify,
				Config: json.RawMessage(`{
					"digest_by_user": true,
					"digest_window_seconds": 60,
					"recipient": "user_boss",
					"title": "Low Margin Quote",
					"body": "Margin below 15% floor"
				}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow digest flow failed: %v", err)
	}

	preDigestCalls := notifyCount.Load()
	for i := 0; i < 3; i++ {
		r, err := svc.TriggerRun(ctx, wfDigest.ID, TriggerRunInput{})
		if err != nil || r.Status != RunStatusSucceeded {
			t.Fatalf("digest trigger %d failed: status=%s err=%v", i, r.Status, err)
		}
	}
	// Add 1 item for a different recipient to verify per-user grouping.
	svc.Digest().Add(DigestItem{
		WorkflowID: wfDigest.ID,
		Recipient:  "user_ops",
		Title:      "Ops Alert",
		Body:       "Single ops warning",
	}, time.Minute)

	// No immediate spam sent before flush.
	if notifyCount.Load() != preDigestCalls {
		t.Fatalf("expected 0 immediate Notify calls while buffering digest_by_user, got %d", notifyCount.Load()-preDigestCalls)
	}
	if svc.Digest().PendingCount("user_boss") != 3 {
		t.Fatalf("expected 3 buffered items for user_boss, got %d", svc.Digest().PendingCount("user_boss"))
	}

	cards, err := svc.FlushDigests(ctx, false)
	if err != nil {
		t.Fatalf("FlushDigests failed: %v", err)
	}
	if len(cards) != 2 {
		t.Fatalf("expected 2 merged digest cards (user_boss, user_ops), got %d", len(cards))
	}
	if cards[0].Recipient != "user_boss" || cards[0].Count != 3 || !strings.Contains(cards[0].Summary, "3. Low Margin Quote") {
		t.Fatalf("unexpected user_boss digest card: %+v", cards[0])
	}
	if cards[1].Recipient != "user_ops" || cards[1].Count != 1 {
		t.Fatalf("unexpected user_ops digest card: %+v", cards[1])
	}
	// Exactly 2 merged notifications dispatched (1 per recipient instead of 4!).
	if got := notifyCount.Load() - preDigestCalls; got != 2 {
		t.Fatalf("expected 2 coalesced Notify deliveries on flush, got %d", got)
	}
}

func TestApprovalGateZeroRAMSuspendAndResume(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	var upsertCalls atomic.Int32
	var lastUpsertPrevOutputs map[string]json.RawMessage
	var mu sync.Mutex

	makeExecutor := func() ActionExecutor {
		return ActionExecutorFuncs{
			NotifyFunc: func(_ context.Context, sc StepContext, _ json.RawMessage) (json.RawMessage, error) {
				if !sc.RunAsServicePrincipal {
					t.Errorf("expected RunAsServicePrincipal=true")
				}
				return json.RawMessage(`{"notified":true,"step":"pre_gate"}`), nil
			},
			CreateApprovalFunc: func(_ context.Context, _ StepContext, req ApprovalCreateRequest) (string, json.RawMessage, error) {
				apvID := uuid.NewString()
				out, _ := json.Marshal(map[string]any{
					"approval_id": apvID,
					"title":       req.Title,
				})
				return apvID, out, nil
			},
			TableUpsertFunc: func(_ context.Context, sc StepContext, _ json.RawMessage) (json.RawMessage, error) {
				upsertCalls.Add(1)
				mu.Lock()
				lastUpsertPrevOutputs = sc.PreviousOutputs
				mu.Unlock()
				return json.RawMessage(`{"upserted_rows":1}`), nil
			},
		}
	}

	// Instance #1 creates workflow and triggers run until it suspends at approval_gate.
	svc1 := NewService(fx.pool, makeExecutor(), nil)
	wf, err := svc1.CreateWorkflow(ctx, CreateWorkflowInput{
		SpaceID:     fx.spaceID,
		Name:        "Quote Margin Approval Flow",
		TriggerType: TriggerManual,
		Steps: []WorkflowStep{
			{ID: "pre_notify", Name: "Prepare Quote", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"preparing"}`)},
			{ID: "boss_gate", Name: "Boss Approval Gate", Type: StepTypeApprovalGate, Config: json.RawMessage(`{"title":"Approve Low Margin Quote","summary":"Margin 11.4% < 15%"}`)},
			{ID: "write_table", Name: "Commit Approved Quote", Type: StepTypeTableUpsert, Config: json.RawMessage(`{"table":"quotes"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow failed: %v", err)
	}

	suspended, err := svc1.TriggerRun(ctx, wf.ID, TriggerRunInput{
		TriggerEvent: json.RawMessage(`{"quote_no":"Q-2026-001"}`),
	})
	if err != nil {
		t.Fatalf("TriggerRun failed: %v", err)
	}
	if suspended.Status != RunStatusWaitingApproval {
		t.Fatalf("expected status=waiting_approval, got %q", suspended.Status)
	}
	if suspended.CurrentStepIndex != 1 {
		t.Fatalf("expected current_step_index=1, got %d", suspended.CurrentStepIndex)
	}
	if suspended.WaitingApprovalID == "" {
		t.Fatalf("expected non-empty waiting_approval_id")
	}
	if len(suspended.Nodes) != 2 || suspended.Nodes[0].Status != NodeStatusSucceeded || suspended.Nodes[1].Status != NodeStatusWaitingApproval {
		t.Fatalf("unexpected suspended node states: %+v", suspended.Nodes)
	}
	if upsertCalls.Load() != 0 {
		t.Fatalf("post-gate step must NOT execute before approval")
	}

	// Simulate full process restart (0-RAM guarantee): brand-new Module & EventBus with ZERO in-memory state!
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()
	mod2 := NewModule(fx.pool, makeExecutor(), bus)
	if err := mod2.Start(ctx); err != nil {
		t.Fatalf("mod2.Start failed: %v", err)
	}
	defer func() { _ = mod2.Stop(ctx) }()

	// Publish approval.decided (approved) CloudEvent onto EventBus -> must auto-wake and finish step 2.
	evtData, _ := json.Marshal(map[string]any{
		"approval_id": suspended.WaitingApprovalID,
		"status":      DecisionApproved,
		"org_id":      fx.orgID,
		"space_id":    fx.spaceID,
	})
	if err := bus.Publish(ctx, drivers.Event{
		Type:    extsdk.EventApprovalDecided,
		Source:  "fdbase/core/approvals",
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Data:    evtData,
	}); err != nil {
		t.Fatalf("bus.Publish approval.decided failed: %v", err)
	}

	var resumed WorkflowRunWithNodes
	deadline := time.Now().Add(3 * time.Second)
	for {
		resumed, err = mod2.Service().GetRunWithNodes(ctx, suspended.ID)
		if err != nil {
			t.Fatalf("GetRunWithNodes after approve failed: %v", err)
		}
		if resumed.Status == RunStatusSucceeded || resumed.Status == RunStatusFailed || time.Now().After(deadline) {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if resumed.Status != RunStatusSucceeded {
		t.Fatalf("expected resumed run status=succeeded, got %q (error=%q)", resumed.Status, resumed.Error)
	}
	if len(resumed.Nodes) != 3 {
		t.Fatalf("expected 3 node runs after resume, got %d", len(resumed.Nodes))
	}
	for idx, n := range resumed.Nodes {
		if n.Status != NodeStatusSucceeded {
			t.Fatalf("expected node[%d] succeeded, got %q", idx, n.Status)
		}
	}
	if upsertCalls.Load() != 1 {
		t.Fatalf("expected post-gate TableUpsert called once, got %d", upsertCalls.Load())
	}
	mu.Lock()
	_, hasPreOut := lastUpsertPrevOutputs["pre_notify"]
	_, hasGateOut := lastUpsertPrevOutputs["boss_gate"]
	mu.Unlock()
	if !hasPreOut || !hasGateOut {
		t.Fatalf("expected persisted pre-gate and gate outputs restored across 0-RAM resume, got keys=%v", lastUpsertPrevOutputs)
	}

	// Rejection path: trigger a second run, reject it -> must mark gate & run failed without executing step 2.
	suspended2, err := mod2.Service().TriggerRun(ctx, wf.ID, TriggerRunInput{})
	if err != nil || suspended2.Status != RunStatusWaitingApproval {
		t.Fatalf("second trigger did not suspend: status=%s err=%v", suspended2.Status, err)
	}
	rejected, err := mod2.Service().ResumeFromApproval(ctx, suspended2.WaitingApprovalID, DecisionRejected)
	if err != nil {
		t.Fatalf("ResumeFromApproval(rejected) failed: %v", err)
	}
	if rejected.Status != RunStatusFailed {
		t.Fatalf("expected rejected run status=failed, got %q", rejected.Status)
	}
	if len(rejected.Nodes) != 2 || rejected.Nodes[1].Status != NodeStatusFailed {
		t.Fatalf("expected gate node failed and step 2 skipped, got %+v", rejected.Nodes)
	}
	if upsertCalls.Load() != 1 {
		t.Fatalf("post-gate step must NOT execute on rejection, calls=%d", upsertCalls.Load())
	}
}

func TestPG17WorkflowAsyncResumeNonBlockingErrorRecoveryAndLatestRun(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	var slowStepExecuted atomic.Int32
	slowExec := ActionExecutorFuncs{
		CreateApprovalFunc: func(_ context.Context, _ StepContext, _ ApprovalCreateRequest) (string, json.RawMessage, error) {
			id := uuid.NewString()
			return id, json.RawMessage(`{"approval_id":"` + id + `"}`), nil
		},
		NotifyFunc: func(stepCtx context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
			select {
			case <-stepCtx.Done():
				return nil, stepCtx.Err()
			case <-time.After(220 * time.Millisecond):
				slowStepExecuted.Add(1)
				return json.RawMessage(`{"sent":true}`), nil
			}
		},
	}

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()
	mod := NewModule(fx.pool, slowExec, bus)
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start failed: %v", err)
	}
	defer func() { _ = mod.Stop(context.Background()) }()

	wf, err := mod.Service().CreateWorkflow(ctx, CreateWorkflowInput{
		SpaceID:     fx.spaceID,
		Name:        "Async Non-Blocking Approval Flow",
		TriggerType: TriggerManual,
		Steps: []WorkflowStep{
			{ID: "gate", Name: "Gate", Type: StepTypeApprovalGate, Config: json.RawMessage(`{"title":"Approve"}`)},
			{ID: "slow_notify", Name: "Slow Notify", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"done"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow failed: %v", err)
	}

	// Before any runs, ListWorkflows returns latest_run=nil.
	listBefore, err := mod.Service().ListWorkflows(ctx, ListWorkflowsFilter{SpaceID: fx.spaceID})
	if err != nil {
		t.Fatalf("ListWorkflows before run failed: %v", err)
	}
	var foundBefore *Workflow
	for i := range listBefore {
		if listBefore[i].ID == wf.ID {
			foundBefore = &listBefore[i]
			break
		}
	}
	if foundBefore == nil || foundBefore.LatestRun != nil {
		t.Fatalf("expected workflow with nil LatestRun before first trigger, got %+v", foundBefore)
	}

	// 1. Trigger -> waiting_approval, then publish approval.decided with an immediately-canceled caller context.
	suspended, err := mod.Service().TriggerRun(ctx, wf.ID, TriggerRunInput{})
	if err != nil || suspended.Status != RunStatusWaitingApproval {
		t.Fatalf("TriggerRun expected waiting_approval, got status=%s err=%v", suspended.Status, err)
	}

	callerCtx, cancelCaller := context.WithCancel(ctx)
	evtData, _ := json.Marshal(map[string]any{
		"approval_id": suspended.WaitingApprovalID,
		"status":      DecisionApproved,
		"org_id":      fx.orgID,
		"space_id":    fx.spaceID,
	})
	start := time.Now()
	if err := bus.Publish(callerCtx, drivers.Event{
		Type:    extsdk.EventApprovalDecided,
		Source:  "fdbase/core/approvals",
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Data:    evtData,
	}); err != nil {
		t.Fatalf("bus.Publish failed: %v", err)
	}
	cancelCaller() // Simulate HTTP client immediately disconnecting after receiving 200 OK.
	publishElapsed := time.Since(start)
	if publishElapsed > 150*time.Millisecond {
		t.Fatalf("expected async non-blocking Publish (<150ms), took %v", publishElapsed)
	}

	// Wait for background goroutine to finish slow step despite canceled caller context.
	deadline := time.Now().Add(3 * time.Second)
	var afterApprove WorkflowRunWithNodes
	for {
		afterApprove, err = mod.Service().GetRunWithNodes(ctx, suspended.ID)
		if err != nil {
			t.Fatalf("GetRunWithNodes: %v", err)
		}
		if afterApprove.Status == RunStatusSucceeded || afterApprove.Status == RunStatusFailed || time.Now().After(deadline) {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if afterApprove.Status != RunStatusSucceeded || slowStepExecuted.Load() != 1 {
		t.Fatalf("expected async resumed run to succeed despite canceled caller ctx, got status=%s err=%q calls=%d",
			afterApprove.Status, afterApprove.Error, slowStepExecuted.Load())
	}

	// 2. Verify ListWorkflows attaches latest_run summary in a single query.
	listAfter, err := mod.Service().ListWorkflows(ctx, ListWorkflowsFilter{SpaceID: fx.spaceID})
	if err != nil {
		t.Fatalf("ListWorkflows after run failed: %v", err)
	}
	var foundAfter *Workflow
	for i := range listAfter {
		if listAfter[i].ID == wf.ID {
			foundAfter = &listAfter[i]
			break
		}
	}
	if foundAfter == nil || foundAfter.LatestRun == nil {
		t.Fatalf("expected LatestRun populated on ListWorkflows, got %+v", foundAfter)
	}
	if foundAfter.LatestRun.ID != suspended.ID || foundAfter.LatestRun.Status != RunStatusSucceeded || foundAfter.LatestRun.FinishedAt == nil {
		t.Fatalf("unexpected LatestRun summary: %+v", foundAfter.LatestRun)
	}

	// 3. Verify ResumeFromApproval never leaves a run stuck in 'running' if GetWorkflow fails after atomic claim.
	suspendedErr, err := mod.Service().TriggerRun(ctx, wf.ID, TriggerRunInput{})
	if err != nil || suspendedErr.Status != RunStatusWaitingApproval {
		t.Fatalf("second trigger failed: status=%s err=%v", suspendedErr.Status, err)
	}
	mod.Service().getWorkflowHook = func(_ context.Context, _ string) (Workflow, error) {
		return Workflow{}, errors.New("simulated metadata outage")
	}
	_, resumeErr := mod.Service().ResumeFromApproval(ctx, suspendedErr.WaitingApprovalID, DecisionApproved)
	mod.Service().getWorkflowHook = nil
	if resumeErr == nil {
		t.Fatalf("expected ResumeFromApproval to return error when GetWorkflow fails")
	}
	failedRun, err := mod.Service().GetRunWithNodes(ctx, suspendedErr.ID)
	if err != nil {
		t.Fatalf("GetRunWithNodes after GetWorkflow failure: %v", err)
	}
	if failedRun.Status != RunStatusFailed {
		t.Fatalf("expected run marked failed (not stuck running), got status=%q", failedRun.Status)
	}
	if !strings.Contains(failedRun.Error, "simulated metadata outage") || failedRun.FinishedAt == nil {
		t.Fatalf("expected structured error and finished_at on failed run, got err=%q finished_at=%v", failedRun.Error, failedRun.FinishedAt)
	}
}
