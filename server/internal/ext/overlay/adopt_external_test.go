package overlay_test

import (
	"context"
	"errors"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestAdoptExternal_WhitelistAndProtectedCoreGuards(t *testing.T) {
	plugins := overlay.ListAdoptableExternalPlugins()
	if len(plugins) != 4 {
		t.Fatalf("expected 4 allowlisted workspace plugins, got %d", len(plugins))
	}

	// Verify exact ADR-0006 §4.2 table mappings.
	expectedCounts := map[string]int{
		"workspace-calendar": 5,
		"workspace-meetings": 3,
		"workspace-projects": 4,
		"workspace-hub-chat": 6,
	}
	for slug, wantCount := range expectedCounts {
		spec, err := overlay.LookupExternalPluginTables(slug)
		if err != nil {
			t.Fatalf("LookupExternalPluginTables(%q): %v", slug, err)
		}
		if len(spec.Tables) != wantCount {
			t.Fatalf("plugin %q: expected %d tables, got %d (%v)", slug, wantCount, len(spec.Tables), spec.Tables)
		}
		for _, tbl := range spec.Tables {
			if overlay.IsProtectedCoreTable(tbl) {
				t.Fatalf("allowlisted table %q for plugin %q must NOT overlap protected core tables", tbl, slug)
			}
		}
	}

	// Protected core & host-retained tables must be strictly blocked.
	for _, protected := range []string{
		"users",
		"spaces",
		"organizations",
		"agent_runs",
		"im_channels",
		"kb_connector_bindings",
		"kb_connector_documents",
		"kb_connector_sync_runs",
		"kb_connector_future_table",
		"audit_logs",
		"schema_migrations",
		"module_schema_migrations",
	} {
		if !overlay.IsProtectedCoreTable(protected) {
			t.Fatalf("expected %q to be protected core/retained table", protected)
		}
	}

	// Unknown / arbitrary slugs must fail closed.
	for _, badSlug := range []string{"", "users", "workspace-unknown", "core-auth", "agent_runs", "kbconnectors"} {
		if _, err := overlay.LookupExternalPluginTables(badSlug); !errors.Is(err, overlay.ErrUnknownExternalPlugin) {
			t.Fatalf("LookupExternalPluginTables(%q): want ErrUnknownExternalPlugin, got %v", badSlug, err)
		}
	}

	// Nil pool must fail closed.
	if _, err := overlay.AdoptExternalPluginTables(context.Background(), nil, overlay.AdoptExternalOptions{PluginSlug: "workspace-calendar"}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("AdoptExternalPluginTables(nil): want ErrInvalidInput, got %v", err)
	}
	if _, err := overlay.RollbackExternalPluginTables(context.Background(), nil, overlay.AdoptExternalOptions{PluginSlug: "workspace-calendar"}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("RollbackExternalPluginTables(nil): want ErrInvalidInput, got %v", err)
	}

	// Static safety invariant: adopt_external.go MUST NEVER contain DROP TABLE.
	srcBytes, err := os.ReadFile("adopt_external.go")
	if err != nil {
		t.Fatalf("read adopt_external.go: %v", err)
	}
	reDropTable := regexp.MustCompile(`(?i)\bDROP\s+TABLE\b`)
	for i, line := range strings.Split(string(srcBytes), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") {
			continue
		}
		if reDropTable.MatchString(trimmed) {
			t.Fatalf("SECURITY/DATA-SAFETY VIOLATION: adopt_external.go:%d contains DROP TABLE: %s", i+1, trimmed)
		}
	}
}

func TestAdoptExternalPluginTables_PG17_DryRunAdoptRoleIsolationAndRollback(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	orgID := tk.Org.ID
	userID := tk.Owner.User.ID
	var spaceID string
	if err := tk.Pool.QueryRow(ctx, `SELECT id::text FROM public.spaces LIMIT 1`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup seeded space: %v", err)
	}

	// 1. Create realistic legacy workspace-calendar tables in `public` with:
	//    - cross-schema FKs to public.{organizations,spaces,users}
	//    - intra-plugin FKs (calendar_events -> calendars, event_occurrences -> calendar_events)
	//    - an existing index on org_id AND an unindexed FK column (owner_id) to prove covering index creation!
	//    - a BIGSERIAL sequence column on calendar_reminder_dispatches to prove sequence grant works.
	seedDDL := `
		CREATE TABLE public.calendars (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			owner_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
			name TEXT NOT NULL
		);
		CREATE INDEX idx_calendars_org_space ON public.calendars (org_id, space_id);

		CREATE TABLE public.calendar_events (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			calendar_id UUID NOT NULL REFERENCES public.calendars(id) ON DELETE CASCADE,
			created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
			title TEXT NOT NULL
		);
		CREATE INDEX idx_calendar_events_cal ON public.calendar_events (calendar_id);

		CREATE TABLE public.event_occurrences (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			calendar_id UUID NOT NULL REFERENCES public.calendars(id) ON DELETE CASCADE,
			event_id UUID NOT NULL REFERENCES public.calendar_events(id) ON DELETE CASCADE,
			starts_at TIMESTAMPTZ NOT NULL DEFAULT now()
		);

		CREATE TABLE public.calendar_sync_outbox (
			id BIGSERIAL PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			calendar_id UUID NOT NULL REFERENCES public.calendars(id) ON DELETE CASCADE,
			payload TEXT NOT NULL
		);

		CREATE TABLE public.calendar_reminder_dispatches (
			id BIGSERIAL PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			event_id UUID NOT NULL REFERENCES public.calendar_events(id) ON DELETE CASCADE,
			status TEXT NOT NULL DEFAULT 'pending'
		);

		CREATE TABLE IF NOT EXISTS public.module_schema_migrations (
			module_slug TEXT NOT NULL,
			version TEXT NOT NULL,
			applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			risk TEXT NOT NULL DEFAULT 'safe',
			min_server_version TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (module_slug, version)
		);
		INSERT INTO public.module_schema_migrations (module_slug, version, risk, min_server_version)
		VALUES ('calendar', '0001_mod_calendar.sql', 'breaking', '9.9.9')
		ON CONFLICT (module_slug, version) DO NOTHING;
	`
	if _, err := tk.Pool.Exec(ctx, seedDDL); err != nil {
		t.Fatalf("seed legacy calendar tables: %v", err)
	}

	const (
		calID   = "11111111-1111-4111-8111-111111111111"
		eventID = "22222222-2222-4222-8222-222222222222"
		occID1  = "33333333-3333-4333-8333-333333333331"
		occID2  = "33333333-3333-4333-8333-333333333332"
	)
	for _, st := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO public.calendars (id, org_id, space_id, owner_id, name) VALUES ($1, $2, $3, $4, 'Team Calendar')`, []any{calID, orgID, spaceID, userID}},
		{`INSERT INTO public.calendar_events (id, org_id, space_id, calendar_id, created_by, title) VALUES ($1, $2, $3, $4, $5, 'Q4 Architecture Review')`, []any{eventID, orgID, spaceID, calID, userID}},
		{`INSERT INTO public.event_occurrences (id, org_id, space_id, calendar_id, event_id) VALUES ($1, $2, $3, $4, $5), ($6, $2, $3, $4, $5)`, []any{occID1, orgID, spaceID, calID, eventID, occID2}},
		{`INSERT INTO public.calendar_sync_outbox (org_id, calendar_id, payload) VALUES ($1, $2, '{"op":"upsert"}')`, []any{orgID, calID}},
		{`INSERT INTO public.calendar_reminder_dispatches (org_id, event_id, status) VALUES ($1, $2, 'sent'), ($1, $2, 'pending')`, []any{orgID, eventID}},
	} {
		if _, err := tk.Pool.Exec(ctx, st.sql, st.args...); err != nil {
			t.Fatalf("insert real business row (%s): %v", st.sql, err)
		}
	}

	// 2. DryRun MUST report exact row counts & cross-schema FKs without modifying PostgreSQL!
	dryPlan, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-calendar",
		DryRun:     true,
	})
	if err != nil {
		t.Fatalf("DryRun AdoptExternalPluginTables: %v", err)
	}
	if !dryPlan.DryRun || dryPlan.Applied || dryPlan.TargetSchema != "app_workspace_calendar" || dryPlan.RoleName != "role_app_workspace_calendar" {
		t.Fatalf("unexpected dry-run header: %+v", dryPlan)
	}
	if len(dryPlan.Tables) != 5 || len(dryPlan.PlannedActions) == 0 {
		t.Fatalf("expected 5 tables and non-empty planned actions, got tables=%d actions=%d", len(dryPlan.Tables), len(dryPlan.PlannedActions))
	}
	dryByName := map[string]overlay.AdoptTableReport{}
	for _, tr := range dryPlan.Tables {
		dryByName[tr.TableName] = tr
	}
	if dryByName["calendars"].RowCount != 1 || dryByName["event_occurrences"].RowCount != 2 || dryByName["calendar_reminder_dispatches"].RowCount != 2 {
		t.Fatalf("unexpected dry-run row counts: %+v", dryByName)
	}
	if len(dryByName["calendars"].CrossSchemaFKs) != 3 {
		t.Fatalf("expected 3 cross-schema FKs on calendars (org_id, space_id, owner_id), got %+v", dryByName["calendars"].CrossSchemaFKs)
	}
	// Verify DryRun wrote NOTHING: app_workspace_calendar schema must not exist yet and calendars remains in public.
	var schemaExistsAfterDryRun bool
	if err := tk.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'app_workspace_calendar')`).Scan(&schemaExistsAfterDryRun); err != nil {
		t.Fatalf("check schema after dry-run: %v", err)
	}
	if schemaExistsAfterDryRun {
		t.Fatalf("DryRun must NOT create target schema app_workspace_calendar")
	}

	// 3. Real Adopt execution!
	adoptRes, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-calendar",
		DryRun:     false,
	})
	if err != nil {
		t.Fatalf("AdoptExternalPluginTables live: %v", err)
	}
	if adoptRes.DryRun || !adoptRes.Applied || !adoptRes.ExternalOwnedMarked {
		t.Fatalf("unexpected live adopt result: %+v", adoptRes)
	}

	// Assert ALL 5 tables moved to app_workspace_calendar, zero remain in public, and row counts are 100% intact!
	wantRows := map[string]int64{
		"calendars":                    1,
		"calendar_events":              1,
		"event_occurrences":            2,
		"calendar_sync_outbox":         1,
		"calendar_reminder_dispatches": 2,
	}
	for tbl, want := range wantRows {
		var pubExists, appExists bool
		_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.' || $1) IS NOT NULL`, tbl).Scan(&pubExists)
		_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('app_workspace_calendar.' || $1) IS NOT NULL`, tbl).Scan(&appExists)
		if pubExists || !appExists {
			t.Fatalf("table %s expected in app_workspace_calendar only: pubExists=%v appExists=%v", tbl, pubExists, appExists)
		}
		var got int64
		if err := tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM app_workspace_calendar.`+tbl).Scan(&got); err != nil {
			t.Fatalf("count rows in app_workspace_calendar.%s: %v", tbl, err)
		}
		if got != want {
			t.Fatalf("table %s row count mismatch after adopt: got %d, want %d", tbl, got, want)
		}
	}

	// Assert cross-schema FKs to public.{organizations,spaces,users} are gone, while intra-plugin FK (calendar_events -> calendars) remains!
	var crossFKCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class cl ON cl.oid = c.conrelid
		JOIN pg_namespace n ON n.oid = cl.relnamespace
		JOIN pg_class rc ON rc.oid = c.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE c.contype = 'f'
		  AND n.nspname = 'app_workspace_calendar'
		  AND rn.nspname = 'public'
	`).Scan(&crossFKCount); err != nil {
		t.Fatalf("check remaining cross-schema FKs: %v", err)
	}
	if crossFKCount != 0 {
		t.Fatalf("expected 0 remaining cross-schema FKs to public, got %d", crossFKCount)
	}

	var intraFKCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class cl ON cl.oid = c.conrelid
		JOIN pg_namespace n ON n.oid = cl.relnamespace
		JOIN pg_class rc ON rc.oid = c.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE c.contype = 'f'
		  AND n.nspname = 'app_workspace_calendar'
		  AND rn.nspname = 'app_workspace_calendar'
	`).Scan(&intraFKCount); err != nil {
		t.Fatalf("check intra-plugin FKs: %v", err)
	}
	if intraFKCount < 5 {
		t.Fatalf("expected intra-plugin FKs preserved inside app_workspace_calendar, got %d", intraFKCount)
	}

	// Assert covering indexes exist on calendars (both pre-existing idx_calendars_org_space and newly created indexes for space_id & owner_id).
	var calIdxCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM pg_indexes
		WHERE schemaname = 'app_workspace_calendar' AND tablename = 'calendars'
	`).Scan(&calIdxCount); err != nil {
		t.Fatalf("count calendars indexes: %v", err)
	}
	if calIdxCount < 4 { // PK + idx_calendars_org_space + space_id + owner_id
		t.Fatalf("expected covering indexes preserved/created on app_workspace_calendar.calendars, got %d", calIdxCount)
	}

	// Assert schema_guard external_owned marker was recorded and allows core startup without built-in calendar!
	owned, ownerSchema, err := storage.IsModuleExternalOwned(ctx, tk.Pool, "calendar")
	if err != nil || !owned || ownerSchema != "app_workspace_calendar" {
		t.Fatalf("IsModuleExternalOwned(calendar) = (%v, %q, %v)", owned, ownerSchema, err)
	}
	if _, err := storage.CheckSchemaCompatibility(ctx, tk.Pool, "0.6.0", storage.CheckSchemaCompatibilityOptions{
		KnownCoreMigrations:   storage.EmbeddedCoreMigrations(),
		KnownModuleMigrations: map[string][]string{}, // calendar removed from core binary
	}); err != nil {
		t.Fatalf("CheckSchemaCompatibility should pass after calendar marked external_owned, got %v", err)
	}

	// 4. Idempotent second Adopt run must succeed cleanly without losing rows.
	adoptRes2, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-calendar",
		DryRun:     false,
	})
	if err != nil {
		t.Fatalf("idempotent second AdoptExternalPluginTables: %v", err)
	}
	for _, tr := range adoptRes2.Tables {
		if tr.Action != "already_in_target" {
			t.Fatalf("expected already_in_target on second adopt for %s, got %q", tr.TableName, tr.Action)
		}
	}

	// 5. Real PG kernel isolation check: login as role_app_workspace_calendar via ProvisionAppSchemaCredentials!
	creds, err := overlay.ProvisionAppSchemaCredentials(ctx, tk.Pool, tk.DSN, "workspace-calendar")
	if err != nil {
		t.Fatalf("ProvisionAppSchemaCredentials(workspace-calendar): %v", err)
	}
	scopedPool, err := pgxpool.New(ctx, creds.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("connect as role_app_workspace_calendar: %v", err)
	}
	defer scopedPool.Close()

	// Role MUST read existing rows and write new rows (including BIGSERIAL sequence insert!).
	var title string
	if err := scopedPool.QueryRow(ctx, `SELECT title FROM calendar_events WHERE id = $1`, eventID).Scan(&title); err != nil || title != "Q4 Architecture Review" {
		t.Fatalf("role_app_workspace_calendar SELECT failed: title=%q err=%v", title, err)
	}
	if _, err := scopedPool.Exec(ctx, `
		INSERT INTO calendar_reminder_dispatches (org_id, event_id, status)
		VALUES ($1, $2, 'queued_by_plugin')
	`, orgID, eventID); err != nil {
		t.Fatalf("role_app_workspace_calendar INSERT (with sequence) failed: %v", err)
	}

	// Role MUST BE DENIED access to public.users, public.spaces, public.organizations, public.audit_logs!
	for _, forbiddenSQL := range []string{
		`SELECT count(*) FROM public.users`,
		`SELECT count(*) FROM public.spaces`,
		`SELECT count(*) FROM public.organizations`,
		`SELECT count(*) FROM public.audit_logs`,
	} {
		if _, err := scopedPool.Exec(ctx, forbiddenSQL); err == nil {
			t.Fatalf("SECURITY VIOLATION: role_app_workspace_calendar was allowed to execute %q", forbiddenSQL)
		}
	}
	scopedPool.Close()

	// 6. Rollback DryRun first, then real Rollback back to `public`!
	rbPlan, err := overlay.RollbackExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-calendar",
		DryRun:     true,
	})
	if err != nil {
		t.Fatalf("DryRun RollbackExternalPluginTables: %v", err)
	}
	if !rbPlan.DryRun || rbPlan.Applied || rbPlan.Mode != "rollback" {
		t.Fatalf("unexpected rollback dry-run: %+v", rbPlan)
	}

	rbRes, err := overlay.RollbackExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-calendar",
		DryRun:     false,
	})
	if err != nil {
		t.Fatalf("RollbackExternalPluginTables live: %v", err)
	}
	if !rbRes.Applied || rbRes.ExternalOwnedMarked || rbRes.Mode != "rollback" {
		t.Fatalf("unexpected rollback result: %+v", rbRes)
	}

	// Assert ALL 5 tables returned to `public` with 100% row integrity (including the plugin-inserted row!).
	wantRows["calendar_reminder_dispatches"] = 3
	for tbl, want := range wantRows {
		var pubExists, appExists bool
		_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.' || $1) IS NOT NULL`, tbl).Scan(&pubExists)
		_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('app_workspace_calendar.' || $1) IS NOT NULL`, tbl).Scan(&appExists)
		if !pubExists || appExists {
			t.Fatalf("table %s expected back in public only after rollback: pubExists=%v appExists=%v", tbl, pubExists, appExists)
		}
		var got int64
		if err := tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM public.`+tbl).Scan(&got); err != nil {
			t.Fatalf("count rows in public.%s after rollback: %v", tbl, err)
		}
		if got != want {
			t.Fatalf("table %s row count mismatch after rollback: got %d, want %d", tbl, got, want)
		}
	}

	// Assert external_owned marker is cleared after rollback!
	ownedAfterRB, _, err := storage.IsModuleExternalOwned(ctx, tk.Pool, "calendar")
	if err != nil || ownedAfterRB {
		t.Fatalf("expected calendar external_owned cleared after rollback, got owned=%v err=%v", ownedAfterRB, err)
	}

	// Idempotent second Rollback must succeed cleanly.
	rbRes2, err := overlay.RollbackExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-calendar",
		DryRun:     false,
	})
	if err != nil {
		t.Fatalf("idempotent second rollback: %v", err)
	}
	for _, tr := range rbRes2.Tables {
		if tr.Action != "already_in_public" {
			t.Fatalf("expected already_in_public on second rollback for %s, got %q", tr.TableName, tr.Action)
		}
	}
}

func TestAdoptExternal_HubChatPreservesRetainedAgentRunsPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Create conversations (adopted) AND agent_runs (retained core table with FK to conversations)
	// plus conversation_messages (adopted with FK to agent_runs).
	ddl := `
		CREATE TABLE public.conversations (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			title TEXT NOT NULL
		);
		CREATE TABLE public.agent_runs (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
			status TEXT NOT NULL
		);
		CREATE TABLE public.conversation_messages (
			id BIGSERIAL PRIMARY KEY,
			conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
			run_id UUID REFERENCES public.agent_runs(id) ON DELETE SET NULL,
			body TEXT NOT NULL
		);
		CREATE TABLE public.agent_profiles (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			slug TEXT NOT NULL
		);
	`
	if _, err := tk.Pool.Exec(ctx, ddl); err != nil {
		t.Fatalf("seed hub-chat + agent_runs tables: %v", err)
	}
	const (
		convID = "44444444-4444-4444-8444-444444444444"
		runID  = "55555555-5555-4555-8555-555555555555"
		profID = "66666666-6666-4666-8666-666666666666"
	)
	var spaceID string
	if err := tk.Pool.QueryRow(ctx, `SELECT id::text FROM public.spaces LIMIT 1`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup seeded space: %v", err)
	}
	for _, st := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO public.conversations (id, org_id, space_id, title) VALUES ($1, $2, $3, 'General')`, []any{convID, tk.Org.ID, spaceID}},
		{`INSERT INTO public.agent_runs (id, org_id, conversation_id, status) VALUES ($1, $2, $3, 'completed')`, []any{runID, tk.Org.ID, convID}},
		{`INSERT INTO public.conversation_messages (conversation_id, run_id, body) VALUES ($1, $2, 'hello')`, []any{convID, runID}},
		{`INSERT INTO public.agent_profiles (id, org_id, slug) VALUES ($1, $2, 'researcher')`, []any{profID, tk.Org.ID}},
	} {
		if _, err := tk.Pool.Exec(ctx, st.sql, st.args...); err != nil {
			t.Fatalf("insert hub-chat row (%s): %v", st.sql, err)
		}
	}

	res, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-hub-chat",
		DryRun:     false,
	})
	if err != nil {
		t.Fatalf("AdoptExternalPluginTables(workspace-hub-chat): %v", err)
	}
	if !res.Applied || res.TargetSchema != "app_workspace_hub_chat" {
		t.Fatalf("unexpected hub-chat adopt result: %+v", res)
	}

	// Retained core table `agent_runs` MUST stay untouched in `public` with its row intact!
	var agentRunsInPublic bool
	var agentRunsCount int64
	_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.agent_runs') IS NOT NULL`).Scan(&agentRunsInPublic)
	_ = tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM public.agent_runs`).Scan(&agentRunsCount)
	if !agentRunsInPublic || agentRunsCount != 1 {
		t.Fatalf("protected table public.agent_runs must remain untouched: exists=%v count=%d", agentRunsInPublic, agentRunsCount)
	}

	// Both conversations AND agentrooms module slugs must be marked external_owned.
	for _, modSlug := range []string{"conversations", "agentrooms"} {
		owned, sch, err := storage.IsModuleExternalOwned(ctx, tk.Pool, modSlug)
		if err != nil || !owned || sch != "app_workspace_hub_chat" {
			t.Fatalf("expected module %q external_owned in app_workspace_hub_chat, got (%v, %q, %v)", modSlug, owned, sch, err)
		}
	}

	// Conflict guard test: if a duplicate table is created in `public`, rollback MUST refuse without dropping anything!
	if _, err := tk.Pool.Exec(ctx, `CREATE TABLE public.conversations (id UUID PRIMARY KEY)`); err != nil {
		t.Fatalf("create conflicting public.conversations: %v", err)
	}
	if _, err := overlay.RollbackExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-hub-chat",
		DryRun:     false,
	}); !errors.Is(err, overlay.ErrAdoptConflict) {
		t.Fatalf("expected ErrAdoptConflict when table exists in both schemas, got %v", err)
	}
}
