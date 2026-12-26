package overlay_test

import (
	"context"
	"errors"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestW0C_ResolveManifestSchemaName_SingleSourceOfTruth(t *testing.T) {
	got, err := overlay.ResolveManifestSchemaName("workspace-projects", nil)
	if err != nil || got != "app_workspace_projects" {
		t.Fatalf("nil storage expected app_workspace_projects, got %q (err=%v)", got, err)
	}

	got, err = overlay.ResolveManifestSchemaName("workspace-projects", &extsdk.StorageSpec{
		PGIsolation: extsdk.IsolationAppSchema,
		SchemaName:  "app_workspace_projects",
	})
	if err != nil || got != "app_workspace_projects" {
		t.Fatalf("matching storage.schemaName expected app_workspace_projects, got %q (err=%v)", got, err)
	}

	got, err = overlay.ResolveManifestSchemaName("ext-ledger", &extsdk.StorageSpec{
		PGIsolation: extsdk.IsolationAppSchema,
		SchemaName:  "app_ledger",
	})
	if err != nil || got != "app_ledger" {
		t.Fatalf("short ext- prefix schema expected app_ledger, got %q (err=%v)", got, err)
	}

	if _, err := overlay.ResolveManifestSchemaName("workspace-projects", &extsdk.StorageSpec{
		PGIsolation: extsdk.IsolationAppSchema,
		SchemaName:  "app_workspace_calendar",
	}); !errors.Is(err, overlay.ErrInvalidSchemaName) {
		t.Fatalf("cross-plugin schema hijack expected ErrInvalidSchemaName, got %v", err)
	}
}

func TestW0C_AdoptTransferOwner_SidecarDDL_HostRead_AndRollbackFKRestore(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	pool := tk.Pool

	var hostUser string
	if err := pool.QueryRow(ctx, `SELECT current_user`).Scan(&hostUser); err != nil {
		t.Fatalf("query current_user: %v", err)
	}

	if err := seedLegacyCalendarSchema(ctx, pool); err != nil {
		t.Fatalf("seedLegacyCalendarSchema: %v", err)
	}

	var spaceID string
	if err := pool.QueryRow(ctx, `SELECT id FROM public.spaces WHERE org_id = $1 LIMIT 1`, tk.Org.ID).Scan(&spaceID); err != nil {
		t.Fatalf("query space id: %v", err)
	}

	calID := "11111111-2222-3333-4444-555555555555"
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.calendars (id, org_id, space_id, owner_id, name)
		VALUES ($1, $2, $3, $4, 'Main Engineering Calendar')
	`, calID, tk.Org.ID, spaceID, tk.Owner.User.ID); err != nil {
		t.Fatalf("insert legacy calendar: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.calendar_sync_outbox (org_id, calendar_id, payload)
		VALUES ($1, $2, '{"op":"seed"}')
	`, tk.Org.ID, calID); err != nil {
		t.Fatalf("insert legacy outbox row: %v", err)
	}

	// Count outgoing physical FKs on public.calendars before adoption.
	var preFKCount int
	if err := pool.QueryRow(ctx, `
		SELECT count(*)
		FROM pg_constraint c
		JOIN pg_class rel ON rel.oid = c.conrelid
		JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
		WHERE c.contype = 'f' AND nsp.nspname = 'public' AND rel.relname = 'calendars'
	`).Scan(&preFKCount); err != nil {
		t.Fatalf("count pre-adopt FKs: %v", err)
	}
	if preFKCount < 3 {
		t.Fatalf("expected >= 3 physical FKs on public.calendars before adopt, got %d", preFKCount)
	}

	// 1. Adopt workspace-calendar tables into app_workspace_calendar.
	adoptRes, err := overlay.AdoptExternalPluginTables(ctx, pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-calendar",
	})
	if err != nil {
		t.Fatalf("AdoptExternalPluginTables: %v", err)
	}
	if !adoptRes.Applied || adoptRes.TargetSchema != "app_workspace_calendar" || adoptRes.RoleName != "role_app_workspace_calendar" {
		t.Fatalf("unexpected adopt result: %+v", adoptRes)
	}

	// 2. Verify table ownership and owned BIGSERIAL sequence ownership transferred to role_app_workspace_calendar.
	for _, tbl := range []string{"calendars", "calendar_events", "calendar_sync_outbox"} {
		var owner string
		if err := pool.QueryRow(ctx, `
			SELECT tableowner FROM pg_tables WHERE schemaname = 'app_workspace_calendar' AND tablename = $1
		`, tbl).Scan(&owner); err != nil {
			t.Fatalf("query tableowner for %s: %v", tbl, err)
		}
		if owner != "role_app_workspace_calendar" {
			t.Fatalf("expected %s owner=role_app_workspace_calendar, got %q", tbl, owner)
		}
	}

	var seqOwner string
	if err := pool.QueryRow(ctx, `
		SELECT pg_get_userbyid(sc.relowner)
		FROM pg_class sc
		JOIN pg_namespace sn ON sn.oid = sc.relnamespace
		WHERE sc.relkind = 'S'
		  AND sn.nspname = 'app_workspace_calendar'
		  AND sc.relname = 'calendar_sync_outbox_id_seq'
	`).Scan(&seqOwner); err != nil {
		t.Fatalf("query sequence owner: %v", err)
	}
	if seqOwner != "role_app_workspace_calendar" {
		t.Fatalf("expected sequence owner=role_app_workspace_calendar, got %q", seqOwner)
	}

	// 3. Verify softened FK metadata was recorded in app_workspace_calendar._fdbase_softened_fks.
	var metaCount int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM app_workspace_calendar._fdbase_softened_fks WHERE plugin_slug = 'workspace-calendar'
	`).Scan(&metaCount); err != nil {
		t.Fatalf("query _fdbase_softened_fks: %v", err)
	}
	if metaCount < preFKCount {
		t.Fatalf("expected >= %d softened FK metadata rows, got %d", preFKCount, metaCount)
	}

	// 4. Verify sidecar role can execute DDL (CREATE INDEX / ALTER TABLE / CREATE TABLE) AND sequence DML,
	// and host current_user retains SELECT visibility on newly created sidecar tables (pg_dump safety).
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin role test tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		SET LOCAL ROLE role_app_workspace_calendar;
		SET LOCAL search_path TO app_workspace_calendar;
		CREATE INDEX idx_w0c_calendars_name ON calendars (name);
		CREATE TABLE sidecar_runtime_probe (id INT PRIMARY KEY, label TEXT NOT NULL);
		INSERT INTO sidecar_runtime_probe (id, label) VALUES (1, 'pg_dump_visible');
		INSERT INTO calendar_sync_outbox (org_id, calendar_id, payload) VALUES ('` + tk.Org.ID + `', '` + calID + `', '{"op":"sidecar"}');
	`); err != nil {
		t.Fatalf("sidecar role DDL/DML failed (ownership or sequence regression): %v", err)
	}
	if _, err := tx.Exec(ctx, `RESET ROLE`); err != nil {
		t.Fatalf("RESET ROLE: %v", err)
	}
	var hasSelect bool
	if err := tx.QueryRow(ctx, `
		SELECT has_table_privilege($1, 'app_workspace_calendar.sidecar_runtime_probe', 'SELECT')
	`, hostUser).Scan(&hasSelect); err != nil {
		t.Fatalf("check host SELECT privilege: %v", err)
	}
	if !hasSelect {
		t.Fatalf("expected host user %q to retain SELECT privilege on sidecar-created table for pg_dump", hostUser)
	}
	_ = tx.Rollback(ctx)

	// 5. Rollback tables to public and verify ownership + physical foreign keys are restored.
	rbRes, err := overlay.RollbackExternalPluginTables(ctx, pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-calendar",
	})
	if err != nil {
		t.Fatalf("RollbackExternalPluginTables: %v", err)
	}
	if !rbRes.Applied {
		t.Fatalf("expected RollbackExternalPluginTables Applied=true: %+v", rbRes)
	}

	for _, tbl := range []string{"calendars", "calendar_events", "calendar_sync_outbox"} {
		var owner string
		if err := pool.QueryRow(ctx, `
			SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = $1
		`, tbl).Scan(&owner); err != nil {
			t.Fatalf("query public.%s owner after rollback: %v", tbl, err)
		}
		if owner != hostUser {
			t.Fatalf("expected public.%s owner restored to %q, got %q", tbl, hostUser, owner)
		}
	}

	var restoredFKCount int
	if err := pool.QueryRow(ctx, `
		SELECT count(*)
		FROM pg_constraint c
		JOIN pg_class rel ON rel.oid = c.conrelid
		JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
		WHERE c.contype = 'f' AND nsp.nspname = 'public' AND rel.relname = 'calendars'
	`).Scan(&restoredFKCount); err != nil {
		t.Fatalf("count restored FKs on public.calendars: %v", err)
	}
	if restoredFKCount != preFKCount {
		t.Fatalf("expected %d physical FKs restored on public.calendars after rollback, got %d", preFKCount, restoredFKCount)
	}
}
