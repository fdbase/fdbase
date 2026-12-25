package overlay_test

import (
	"context"
	"errors"
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	modcalendar "github.com/fdbase/fdbase/server/internal/modules/calendar"
	modconversations "github.com/fdbase/fdbase/server/internal/modules/conversations"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
	modprojects "github.com/fdbase/fdbase/server/internal/modules/projects"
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

func TestAdoptExternal_ModuleSlugsAndSpaceSlugParity(t *testing.T) {
	// Compile-time & unit parity guard: externalPluginTableWhitelist.ModuleSlugs MUST match
	// each built-in module's exported ModuleSlug constant 100% so drift can never recur.
	wantModuleSlugs := map[string][]string{
		"workspace-calendar": {modcalendar.ModuleSlug},
		"workspace-meetings": {modmeetings.ModuleSlug},
		"workspace-projects": {modprojects.ModuleSlug},
		"workspace-hub-chat": {modconversations.ModuleSlug, modagentrooms.ModuleSlug},
	}

	plugins := overlay.ListAdoptableExternalPlugins()
	if len(plugins) != len(wantModuleSlugs) {
		t.Fatalf("allowlisted plugin count mismatch: got %d, want %d (update parity guard when adding plugins)", len(plugins), len(wantModuleSlugs))
	}
	for _, spec := range plugins {
		want, ok := wantModuleSlugs[spec.PluginSlug]
		if !ok {
			t.Fatalf("unexpected allowlisted plugin %q missing from ModuleSlug parity map", spec.PluginSlug)
		}
		if !reflect.DeepEqual(spec.ModuleSlugs, want) {
			t.Fatalf("plugin %q ModuleSlugs drift detected: got %v, want %v", spec.PluginSlug, spec.ModuleSlugs, want)
		}
	}

	// Verify exact 8 legacy tables requiring space_slug addition & backfill.
	wantSpaceSlugTables := map[string]bool{
		"calendars":           true,
		"calendar_events":     true,
		"meetings":            true,
		"meeting_rules":       true,
		"projects":            true,
		"conversations":       true,
		"conversation_groups": true,
		"agent_profiles":      true,
	}
	var backfillCount int
	for _, spec := range plugins {
		for _, tbl := range spec.Tables {
			got := overlay.RequiresSpaceSlugBackfill(tbl)
			want := wantSpaceSlugTables[tbl]
			if got != want {
				t.Fatalf("RequiresSpaceSlugBackfill(%q) = %v, want %v", tbl, got, want)
			}
			if got {
				backfillCount++
			}
		}
	}
	if backfillCount != 8 {
		t.Fatalf("expected exactly 8 legacy tables requiring space_slug backfill, got %d", backfillCount)
	}
}

func TestAdoptExternalPluginTables_PG17_DryRunAdoptRoleIsolationAndRollback(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	orgID := tk.Org.ID
	userID := tk.Owner.User.ID
	var spaceID, spaceSlug string
	if err := tk.Pool.QueryRow(ctx, `SELECT id::text, slug FROM public.spaces LIMIT 1`).Scan(&spaceID, &spaceSlug); err != nil {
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
		VALUES ('mod-calendar', '0001_mod_calendar.sql', 'breaking', '9.9.9')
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

	// Assert space_slug was added and backfilled on calendars and calendar_events.
	for _, tbl := range []string{"calendars", "calendar_events"} {
		var gotSlug string
		if err := tk.Pool.QueryRow(ctx, `SELECT space_slug FROM app_workspace_calendar.`+tbl+` LIMIT 1`).Scan(&gotSlug); err != nil {
			t.Fatalf("query backfilled space_slug on app_workspace_calendar.%s: %v", tbl, err)
		}
		if gotSlug != spaceSlug {
			t.Fatalf("app_workspace_calendar.%s space_slug = %q, want %q", tbl, gotSlug, spaceSlug)
		}
	}

	// Assert schema_guard external_owned marker was recorded under mod-calendar and allows core startup without built-in calendar!
	owned, ownerSchema, err := storage.IsModuleExternalOwned(ctx, tk.Pool, modcalendar.ModuleSlug)
	if err != nil || !owned || ownerSchema != "app_workspace_calendar" {
		t.Fatalf("IsModuleExternalOwned(%s) = (%v, %q, %v)", modcalendar.ModuleSlug, owned, ownerSchema, err)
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
	ownedAfterRB, _, err := storage.IsModuleExternalOwned(ctx, tk.Pool, modcalendar.ModuleSlug)
	if err != nil || ownedAfterRB {
		t.Fatalf("expected %s external_owned cleared after rollback, got owned=%v err=%v", modcalendar.ModuleSlug, ownedAfterRB, err)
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

	// Create conversations + conversation_participants (adopted) AND agent_runs (retained core table
	// with BOTH incoming FKs to conversations and conversation_participants) plus conversation_messages
	// (adopted with outgoing FK to agent_runs) and agent_profiles (nullable space_id).
	ddl := `
		CREATE TABLE public.conversations (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			title TEXT NOT NULL
		);
		CREATE TABLE public.conversation_participants (
			id UUID PRIMARY KEY,
			conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
			display_name TEXT NOT NULL
		);
		CREATE TABLE public.agent_runs (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
			participant_id UUID REFERENCES public.conversation_participants(id) ON DELETE SET NULL,
			status TEXT NOT NULL
		);
		CREATE INDEX idx_agent_runs_conv ON public.agent_runs (conversation_id);
		CREATE TABLE public.conversation_messages (
			id BIGSERIAL PRIMARY KEY,
			conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
			run_id UUID REFERENCES public.agent_runs(id) ON DELETE SET NULL,
			body TEXT NOT NULL
		);
		CREATE TABLE public.agent_profiles (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID REFERENCES public.spaces(id) ON DELETE CASCADE,
			slug TEXT NOT NULL
		);
	`
	if _, err := tk.Pool.Exec(ctx, ddl); err != nil {
		t.Fatalf("seed hub-chat + agent_runs tables: %v", err)
	}
	const (
		convID  = "44444444-4444-4444-8444-444444444444"
		partID  = "44444444-4444-4444-8444-444444444445"
		runID   = "55555555-5555-4555-8555-555555555555"
		profID  = "66666666-6666-4666-8666-666666666666"
		orgProf = "66666666-6666-4666-8666-666666666667"
	)
	var spaceID, spaceSlug string
	if err := tk.Pool.QueryRow(ctx, `SELECT id::text, slug FROM public.spaces LIMIT 1`).Scan(&spaceID, &spaceSlug); err != nil {
		t.Fatalf("lookup seeded space: %v", err)
	}
	for _, st := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO public.conversations (id, org_id, space_id, title) VALUES ($1, $2, $3, 'General')`, []any{convID, tk.Org.ID, spaceID}},
		{`INSERT INTO public.conversation_participants (id, conversation_id, display_name) VALUES ($1, $2, 'Alice')`, []any{partID, convID}},
		{`INSERT INTO public.agent_runs (id, org_id, conversation_id, participant_id, status) VALUES ($1, $2, $3, $4, 'completed')`, []any{runID, tk.Org.ID, convID, partID}},
		{`INSERT INTO public.conversation_messages (conversation_id, run_id, body) VALUES ($1, $2, 'hello')`, []any{convID, runID}},
		{`INSERT INTO public.agent_profiles (id, org_id, space_id, slug) VALUES ($1, $2, $3, 'researcher')`, []any{profID, tk.Org.ID, spaceID}},
		{`INSERT INTO public.agent_profiles (id, org_id, space_id, slug) VALUES ($1, $2, NULL, 'org-bot')`, []any{orgProf, tk.Org.ID}},
	} {
		if _, err := tk.Pool.Exec(ctx, st.sql, st.args...); err != nil {
			t.Fatalf("insert hub-chat row (%s): %v", st.sql, err)
		}
	}

	// DryRun must detect BOTH outgoing AND incoming FKs from public.agent_runs!
	dryRes, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-hub-chat",
		DryRun:     true,
	})
	if err != nil {
		t.Fatalf("DryRun AdoptExternalPluginTables(workspace-hub-chat): %v", err)
	}
	var sawIncomingConvFK, sawIncomingPartFK bool
	for _, tr := range dryRes.Tables {
		for _, fk := range tr.CrossSchemaFKs {
			if fk.Direction == "incoming" && fk.SourceSchema == "public" && fk.SourceTable == "agent_runs" {
				if tr.TableName == "conversations" && len(fk.Columns) == 1 && fk.Columns[0] == "conversation_id" {
					sawIncomingConvFK = true
					if !fk.HasIndex {
						t.Fatalf("expected existing idx_agent_runs_conv to cover agent_runs(conversation_id): %+v", fk)
					}
				}
				if tr.TableName == "conversation_participants" && len(fk.Columns) == 1 && fk.Columns[0] == "participant_id" {
					sawIncomingPartFK = true
					if fk.HasIndex {
						t.Fatalf("expected agent_runs(participant_id) to need covering index before softening: %+v", fk)
					}
				}
			}
		}
	}
	if !sawIncomingConvFK || !sawIncomingPartFK {
		t.Fatalf("DryRun missed incoming agent_runs FKs: conv=%v part=%v tables=%+v", sawIncomingConvFK, sawIncomingPartFK, dryRes.Tables)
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

	// Retained core table `agent_runs` MUST stay untouched in `public` with its row intact,
	// ZERO physical FKs pointing into app_workspace_hub_chat, and covering indexes on BOTH columns!
	var agentRunsInPublic bool
	var agentRunsCount int64
	_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.agent_runs') IS NOT NULL`).Scan(&agentRunsInPublic)
	_ = tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM public.agent_runs`).Scan(&agentRunsCount)
	if !agentRunsInPublic || agentRunsCount != 1 {
		t.Fatalf("protected table public.agent_runs must remain untouched: exists=%v count=%d", agentRunsInPublic, agentRunsCount)
	}
	var incomingFKCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class sc ON sc.oid = c.conrelid
		JOIN pg_namespace sn ON sn.oid = sc.relnamespace
		JOIN pg_class rc ON rc.oid = c.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE c.contype = 'f'
		  AND sn.nspname = 'public'
		  AND sc.relname = 'agent_runs'
		  AND rn.nspname = 'app_workspace_hub_chat'
	`).Scan(&incomingFKCount); err != nil {
		t.Fatalf("count incoming agent_runs FKs: %v", err)
	}
	if incomingFKCount != 0 {
		t.Fatalf("expected 0 remaining incoming FKs from public.agent_runs to app_workspace_hub_chat, got %d", incomingFKCount)
	}
	var partIdxExists bool
	if err := tk.Pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM pg_indexes
			WHERE schemaname = 'public'
			  AND tablename = 'agent_runs'
			  AND indexname = 'idx_adopt_agent_runs_participant_id'
		)
	`).Scan(&partIdxExists); err != nil || !partIdxExists {
		t.Fatalf("expected covering index idx_adopt_agent_runs_participant_id on public.agent_runs: exists=%v err=%v", partIdxExists, err)
	}

	// Verify space_slug backfill on conversations and agent_profiles (space-scoped vs org-wide NULL space_id).
	var convSpaceSlug, profSpaceSlug, orgProfSpaceSlug string
	if err := tk.Pool.QueryRow(ctx, `SELECT space_slug FROM app_workspace_hub_chat.conversations WHERE id = $1`, convID).Scan(&convSpaceSlug); err != nil || convSpaceSlug != spaceSlug {
		t.Fatalf("conversations.space_slug = %q (err=%v), want %q", convSpaceSlug, err, spaceSlug)
	}
	if err := tk.Pool.QueryRow(ctx, `SELECT space_slug FROM app_workspace_hub_chat.agent_profiles WHERE id = $1`, profID).Scan(&profSpaceSlug); err != nil || profSpaceSlug != spaceSlug {
		t.Fatalf("space-scoped agent_profiles.space_slug = %q (err=%v), want %q", profSpaceSlug, err, spaceSlug)
	}
	if err := tk.Pool.QueryRow(ctx, `SELECT space_slug FROM app_workspace_hub_chat.agent_profiles WHERE id = $1`, orgProf).Scan(&orgProfSpaceSlug); err != nil || orgProfSpaceSlug != "" {
		t.Fatalf("org-wide agent_profiles.space_slug = %q (err=%v), want empty string", orgProfSpaceSlug, err)
	}

	// Verify least-privilege role_app_workspace_hub_chat can DELETE a conversation referenced by public.agent_runs!
	creds, err := overlay.ProvisionAppSchemaCredentials(ctx, tk.Pool, tk.DSN, "workspace-hub-chat")
	if err != nil {
		t.Fatalf("ProvisionAppSchemaCredentials(workspace-hub-chat): %v", err)
	}
	scopedPool, err := pgxpool.New(ctx, creds.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("connect as role_app_workspace_hub_chat: %v", err)
	}
	if _, err := scopedPool.Exec(ctx, `DELETE FROM conversations WHERE id = $1`, convID); err != nil {
		scopedPool.Close()
		t.Fatalf("role_app_workspace_hub_chat DELETE FROM conversations failed (residual incoming FK?): %v", err)
	}
	scopedPool.Close()

	// Both conversations AND agent-rooms module slugs must be marked external_owned.
	for _, modSlug := range []string{modconversations.ModuleSlug, modagentrooms.ModuleSlug} {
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

func TestAdoptExternal_FullLegacyHostAdoptRestartAndRollbackPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// 1. Run all 5 REAL built-in module migrations on a fresh isolated PG17 host database.
	for _, m := range []struct {
		slug string
		fn   func(context.Context, *pgxpool.Pool) error
	}{
		{modcalendar.ModuleSlug, modcalendar.Migrate},
		{modmeetings.ModuleSlug, modmeetings.Migrate},
		{modprojects.ModuleSlug, modprojects.Migrate},
		{modconversations.ModuleSlug, modconversations.Migrate},
		{modagentrooms.ModuleSlug, modagentrooms.Migrate},
	} {
		if err := m.fn(ctx, tk.Pool); err != nil {
			t.Fatalf("legacy module %s migrate: %v", m.slug, err)
		}
	}

	// Seed a second space so we verify per-row space_slug backfilling across distinct spaces.
	var space1ID, space1Slug string
	if err := tk.Pool.QueryRow(ctx, `SELECT id::text, slug FROM public.spaces ORDER BY created_at ASC LIMIT 1`).Scan(&space1ID, &space1Slug); err != nil {
		t.Fatalf("lookup starter space: %v", err)
	}
	const (
		space2ID   = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2"
		space2Slug = "eng-ops"
	)
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO public.spaces (id, org_id, kind, slug, name, mount_path)
		VALUES ($1, $2, 'department', $3, 'Engineering Ops', 'spaces/eng-ops')
	`, space2ID, tk.Org.ID, space2Slug); err != nil {
		t.Fatalf("seed second space: %v", err)
	}

	const (
		calID     = "10000000-0000-4000-8000-000000000001"
		eventID   = "10000000-0000-4000-8000-000000000002"
		meetingID = "10000000-0000-4000-8000-000000000003"
		ruleID    = "10000000-0000-4000-8000-000000000004"
		projID    = "10000000-0000-4000-8000-000000000005"
		groupID   = "10000000-0000-4000-8000-000000000006"
		convID    = "10000000-0000-4000-8000-000000000007"
		partID    = "10000000-0000-4000-8000-000000000008"
		runID     = "10000000-0000-4000-8000-000000000009"
		profSpID  = "10000000-0000-4000-8000-000000000010"
		profOrgID = "10000000-0000-4000-8000-000000000011"
	)
	orgID := tk.Org.ID
	userID := tk.Owner.User.ID

	// 2. Seed realistic legacy business rows across all 8 space_slug tables + retained public.agent_runs.
	seedStmts := []struct {
		sql  string
		args []any
	}{
		{
			`INSERT INTO public.calendars (id, org_id, space_id, owner_id, name) VALUES ($1, $2, $3, $4, 'Ops Calendar')`,
			[]any{calID, orgID, space2ID, userID},
		},
		{
			`INSERT INTO public.calendar_events (id, org_id, space_id, calendar_id, title, dtstart_local, dtend_local, start_utc, end_utc, ical_uid)
			 VALUES ($1, $2, $3, $4, 'Launch Review', '2026-12-25 10:00:00', '2026-12-25 11:00:00', now(), now() + interval '1 hour', 'uid-launch-1')`,
			[]any{eventID, orgID, space2ID, calID},
		},
		{
			`INSERT INTO public.meetings (id, org_id, space_id, title, created_by) VALUES ($1, $2, $3, 'Weekly Standup', $4)`,
			[]any{meetingID, orgID, space1ID, userID},
		},
		{
			`INSERT INTO public.meeting_rules (id, org_id, space_id, kind, name) VALUES ($1, $2, $3, 'template', 'Standup Template')`,
			[]any{ruleID, orgID, space2ID},
		},
		{
			`INSERT INTO public.projects (id, org_id, space_id, slug, name, owner_id) VALUES ($1, $2, $3, 'apollo', 'Project Apollo', $4)`,
			[]any{projID, orgID, space2ID, userID},
		},
		{
			`INSERT INTO public.conversation_groups (id, org_id, space_id, slug, name) VALUES ($1, $2, $3, 'core-channels', 'Core Channels')`,
			[]any{groupID, orgID, space1ID},
		},
		{
			`INSERT INTO public.conversations (id, org_id, space_id, group_id, slug, title, owner_id) VALUES ($1, $2, $3, $4, 'ops-room', 'Ops Room', $5)`,
			[]any{convID, orgID, space2ID, groupID, userID},
		},
		{
			`INSERT INTO public.conversation_participants (id, conversation_id, subject_type, subject_id, role, display_name) VALUES ($1, $2, 'user', $3, 'owner', 'Owner')`,
			[]any{partID, convID, userID},
		},
		{
			`INSERT INTO public.agent_runs (id, org_id, space_id, conversation_id, participant_id, triggered_by_user_id, status)
			 VALUES ($1, $2, $3, $4, $5, $6, 'completed')`,
			[]any{runID, orgID, space2ID, convID, partID, userID},
		},
		{
			`INSERT INTO public.conversation_messages (conversation_id, seq, sender_participant_id, sender_type, content_md, run_id, status)
			 VALUES ($1, 1, $2, 'user', 'hello world', $3, 'complete')`,
			[]any{convID, partID, runID},
		},
		{
			`INSERT INTO public.agent_profiles (id, org_id, space_id, slug, name, kind, engine, created_by)
			 VALUES ($1, $2, $3, 'space-analyst', 'Space Analyst', 'internal', 'pi', $4)`,
			[]any{profSpID, orgID, space2ID, userID},
		},
		{
			`INSERT INTO public.agent_profiles (id, org_id, space_id, slug, name, kind, engine, created_by)
			 VALUES ($1, $2, NULL, 'org-concierge', 'Org Concierge', 'internal', 'pi', $3)`,
			[]any{profOrgID, orgID, userID},
		},
	}
	for _, st := range seedStmts {
		if _, err := tk.Pool.Exec(ctx, st.sql, st.args...); err != nil {
			t.Fatalf("seed legacy data (%s): %v", st.sql, err)
		}
	}

	// 3. Adopt all 4 external plugins via AdoptExternalPluginTables.
	pluginSlugs := []string{
		"workspace-calendar",
		"workspace-meetings",
		"workspace-projects",
		"workspace-hub-chat",
	}
	for _, slug := range pluginSlugs {
		dry, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
			PluginSlug: slug,
			DryRun:     true,
		})
		if err != nil {
			t.Fatalf("DryRun adopt %s: %v", slug, err)
		}
		if !dry.DryRun || dry.Applied {
			t.Fatalf("unexpected DryRun result for %s: %+v", slug, dry)
		}

		res, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
			PluginSlug: slug,
			DryRun:     false,
		})
		if err != nil {
			t.Fatalf("live adopt %s: %v", slug, err)
		}
		if !res.Applied || !res.ExternalOwnedMarked {
			t.Fatalf("unexpected live adopt result for %s: %+v", slug, res)
		}
	}

	// 4. Verify all 8 legacy tables received accurate space_slug backfills (including NULL space_id -> '').
	spaceSlugChecks := []struct {
		query string
		args  []any
		want  string
	}{
		{`SELECT space_slug FROM app_workspace_calendar.calendars WHERE id = $1`, []any{calID}, space2Slug},
		{`SELECT space_slug FROM app_workspace_calendar.calendar_events WHERE id = $1`, []any{eventID}, space2Slug},
		{`SELECT space_slug FROM app_workspace_meetings.meetings WHERE id = $1`, []any{meetingID}, space1Slug},
		{`SELECT space_slug FROM app_workspace_meetings.meeting_rules WHERE id = $1`, []any{ruleID}, space2Slug},
		{`SELECT space_slug FROM app_workspace_projects.projects WHERE id = $1`, []any{projID}, space2Slug},
		{`SELECT space_slug FROM app_workspace_hub_chat.conversation_groups WHERE id = $1`, []any{groupID}, space1Slug},
		{`SELECT space_slug FROM app_workspace_hub_chat.conversations WHERE id = $1`, []any{convID}, space2Slug},
		{`SELECT space_slug FROM app_workspace_hub_chat.agent_profiles WHERE id = $1`, []any{profSpID}, space2Slug},
		{`SELECT space_slug FROM app_workspace_hub_chat.agent_profiles WHERE id = $1`, []any{profOrgID}, ""},
	}
	for _, chk := range spaceSlugChecks {
		var got string
		if err := tk.Pool.QueryRow(ctx, chk.query, chk.args...).Scan(&got); err != nil {
			t.Fatalf("space_slug check (%s): %v", chk.query, err)
		}
		if got != chk.want {
			t.Fatalf("space_slug check (%s) = %q, want %q", chk.query, got, chk.want)
		}
	}

	// 5. Verify ZERO bidirectional cross-schema FKs remain between public and any app_workspace_* schema.
	var bidirectionalCrossFKs int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class sc ON sc.oid = c.conrelid
		JOIN pg_namespace sn ON sn.oid = sc.relnamespace
		JOIN pg_class rc ON rc.oid = c.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE c.contype = 'f'
		  AND (
			  (sn.nspname LIKE 'app_workspace_%' AND rn.nspname = 'public')
			  OR (sn.nspname = 'public' AND rn.nspname LIKE 'app_workspace_%')
		  )
	`).Scan(&bidirectionalCrossFKs); err != nil {
		t.Fatalf("check bidirectional cross-schema FKs: %v", err)
	}
	if bidirectionalCrossFKs != 0 {
		t.Fatalf("expected 0 bidirectional cross-schema FKs between public and app_workspace_*, got %d", bidirectionalCrossFKs)
	}
	// Verify supporting indexes on public.agent_runs were preserved/created for both softened incoming FKs.
	for _, wantIdx := range []string{"idx_agent_runs_conv", "idx_adopt_agent_runs_participant_id"} {
		var exists bool
		if err := tk.Pool.QueryRow(ctx, `
			SELECT EXISTS (
				SELECT 1 FROM pg_indexes
				WHERE schemaname = 'public' AND tablename = 'agent_runs' AND indexname = $1
			)
		`, wantIdx).Scan(&exists); err != nil || !exists {
			t.Fatalf("expected covering index %s on public.agent_runs after incoming FK softening: exists=%v err=%v", wantIdx, exists, err)
		}
	}

	// 6. Verify module_schema_migrations marked REAL rows as external_owned (zero mismatched slugs/sentinels).
	for _, modSlug := range []string{
		modcalendar.ModuleSlug,
		modmeetings.ModuleSlug,
		modprojects.ModuleSlug,
		modconversations.ModuleSlug,
		modagentrooms.ModuleSlug,
	} {
		owned, _, err := storage.IsModuleExternalOwned(ctx, tk.Pool, modSlug)
		if err != nil || !owned {
			t.Fatalf("expected real module %q marked external_owned, got owned=%v err=%v", modSlug, owned, err)
		}
		var sentinelCount int
		if err := tk.Pool.QueryRow(ctx, `
			SELECT COUNT(*) FROM public.module_schema_migrations
			WHERE module_slug = $1 AND version = $2
		`, modSlug, storage.ExternalOwnedSentinelVersion).Scan(&sentinelCount); err != nil {
			t.Fatalf("check sentinel rows for %s: %v", modSlug, err)
		}
		if sentinelCount != 0 {
			t.Fatalf("expected real migration rows updated for %s with 0 sentinel rows, got %d", modSlug, sentinelCount)
		}
	}
	var mismatchedSlugRows int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM public.module_schema_migrations
		WHERE module_slug IN ('calendar', 'agentrooms')
	`).Scan(&mismatchedSlugRows); err != nil {
		t.Fatalf("check mismatched slug rows: %v", err)
	}
	if mismatchedSlugRows != 0 {
		t.Fatalf("expected 0 mismatched module_slug rows ('calendar'/'agentrooms'), got %d", mismatchedSlugRows)
	}

	// 7. Simulate host restart: Schema Version Guard + all 5 built-in migrators run again.
	//    NONE of the 18 adopted tables may be recreated in `public`!
	if _, err := storage.CheckSchemaCompatibility(ctx, tk.Pool, "0.7.0", storage.CheckSchemaCompatibilityOptions{
		KnownCoreMigrations:   storage.EmbeddedCoreMigrations(),
		KnownModuleMigrations: map[string][]string{},
	}); err != nil {
		t.Fatalf("CheckSchemaCompatibility on restart with external_owned failed: %v", err)
	}
	for _, m := range []struct {
		slug string
		fn   func(context.Context, *pgxpool.Pool) error
	}{
		{modcalendar.ModuleSlug, modcalendar.Migrate},
		{modmeetings.ModuleSlug, modmeetings.Migrate},
		{modprojects.ModuleSlug, modprojects.Migrate},
		{modconversations.ModuleSlug, modconversations.Migrate},
		{modagentrooms.ModuleSlug, modagentrooms.Migrate},
	} {
		if err := m.fn(ctx, tk.Pool); err != nil {
			t.Fatalf("restart migrate for external_owned module %s failed: %v", m.slug, err)
		}
	}

	for _, spec := range overlay.ListAdoptableExternalPlugins() {
		for _, tbl := range spec.Tables {
			var pubExists bool
			if err := tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.' || $1) IS NOT NULL`, tbl).Scan(&pubExists); err != nil {
				t.Fatalf("check public.%s after restart: %v", tbl, err)
			}
			if pubExists {
				t.Fatalf("REGRESSION: restart recreated external_owned table public.%s!", tbl)
			}
		}
	}

	// Re-running adopt after restart must succeed cleanly with already_in_target (zero ErrAdoptConflict),
	// idempotently heal any newly empty space_slug rows, and soften any residual incoming FKs on already-moved tables.
	if _, err := tk.Pool.Exec(ctx, `UPDATE app_workspace_projects.projects SET space_slug = '' WHERE id = $1`, projID); err != nil {
		t.Fatalf("reset space_slug to test idempotent heal: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `
		ALTER TABLE public.agent_runs
		ADD CONSTRAINT fk_residual_incoming_conv
		FOREIGN KEY (conversation_id) REFERENCES app_workspace_hub_chat.conversations(id)
	`); err != nil {
		t.Fatalf("add synthetic residual incoming FK to test already_in_target heal: %v", err)
	}
	for _, slug := range pluginSlugs {
		res, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
			PluginSlug: slug,
			DryRun:     false,
		})
		if err != nil {
			t.Fatalf("post-restart idempotent adopt %s failed: %v", slug, err)
		}
		for _, tr := range res.Tables {
			if tr.Action != "already_in_target" {
				t.Fatalf("post-restart adopt %s.%s expected already_in_target, got %q", slug, tr.TableName, tr.Action)
			}
		}
	}
	var residualFKStillExists bool
	if err := tk.Pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM pg_constraint WHERE conname = 'fk_residual_incoming_conv'
		)
	`).Scan(&residualFKStillExists); err != nil || residualFKStillExists {
		t.Fatalf("expected idempotent re-adopt to soften residual incoming FK on already_in_target table: exists=%v err=%v", residualFKStillExists, err)
	}
	var healedSlug string
	if err := tk.Pool.QueryRow(ctx, `SELECT space_slug FROM app_workspace_projects.projects WHERE id = $1`, projID).Scan(&healedSlug); err != nil || healedSlug != space2Slug {
		t.Fatalf("expected idempotent re-adopt to heal projects.space_slug = %q, got %q (err=%v)", space2Slug, healedSlug, err)
	}

	// 8. Verify least-privilege role_app_workspace_hub_chat can DELETE a participant & conversation
	//    even while public.agent_runs holds matching conversation_id/participant_id values.
	creds, err := overlay.ProvisionAppSchemaCredentials(ctx, tk.Pool, tk.DSN, "workspace-hub-chat")
	if err != nil {
		t.Fatalf("ProvisionAppSchemaCredentials(workspace-hub-chat): %v", err)
	}
	scopedPool, err := pgxpool.New(ctx, creds.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("connect role_app_workspace_hub_chat: %v", err)
	}
	if _, err := scopedPool.Exec(ctx, `DELETE FROM conversation_participants WHERE id = $1`, partID); err != nil {
		scopedPool.Close()
		t.Fatalf("role_app_workspace_hub_chat DELETE conversation_participants failed: %v", err)
	}
	if _, err := scopedPool.Exec(ctx, `DELETE FROM conversations WHERE id = $1`, convID); err != nil {
		scopedPool.Close()
		t.Fatalf("role_app_workspace_hub_chat DELETE conversations failed: %v", err)
	}
	scopedPool.Close()

	// 9. Rollback all 4 external plugins back to `public` and verify safe rollback compatibility.
	for _, slug := range pluginSlugs {
		rb, err := overlay.RollbackExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
			PluginSlug: slug,
			DryRun:     false,
		})
		if err != nil {
			t.Fatalf("rollback %s: %v", slug, err)
		}
		if !rb.Applied || rb.ExternalOwnedMarked {
			t.Fatalf("unexpected rollback result for %s: %+v", slug, rb)
		}
	}

	for _, spec := range overlay.ListAdoptableExternalPlugins() {
		targetSchema, _ := overlay.AppSchemaNameForSlug(spec.PluginSlug)
		for _, tbl := range spec.Tables {
			var pubExists, appExists bool
			_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.' || $1) IS NOT NULL`, tbl).Scan(&pubExists)
			_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass($1 || '.' || $2) IS NOT NULL`, targetSchema, tbl).Scan(&appExists)
			if !pubExists || appExists {
				t.Fatalf("after rollback table %s expected in public only: pubExists=%v appExists=%v", tbl, pubExists, appExists)
			}
		}
		for _, modSlug := range spec.ModuleSlugs {
			owned, _, err := storage.IsModuleExternalOwned(ctx, tk.Pool, modSlug)
			if err != nil || owned {
				t.Fatalf("after rollback expected module %q builtin, got owned=%v err=%v", modSlug, owned, err)
			}
		}
	}

	// Legacy built-in insert omitting space_slug must succeed seamlessly after rollback (DEFAULT '').
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO public.projects (id, org_id, space_id, slug, name, owner_id)
		VALUES ('10000000-0000-4000-8000-000000000099', $1, $2, 'post-rollback', 'Post Rollback Project', $3)
	`, orgID, space1ID, userID); err != nil {
		t.Fatalf("legacy insert into rolled-back public.projects omitting space_slug failed: %v", err)
	}
	var rbDefaultSlug string
	if err := tk.Pool.QueryRow(ctx, `SELECT space_slug FROM public.projects WHERE slug = 'post-rollback'`).Scan(&rbDefaultSlug); err != nil || rbDefaultSlug != "" {
		t.Fatalf("rolled-back legacy insert space_slug = %q (err=%v), want empty string default", rbDefaultSlug, err)
	}
}
