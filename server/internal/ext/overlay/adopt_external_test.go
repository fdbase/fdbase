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

// Canonical legacy built-in module slugs for all 5 Stage 3A/3B excised office modules.
const (
	legacyCalendarModuleSlug      = "mod-calendar"
	legacyMeetingsModuleSlug      = "meetings"
	legacyProjectsModuleSlug      = "projects"
	legacyConversationsModuleSlug = "conversations"
	legacyAgentRoomsModuleSlug    = "agent-rooms"
)

func ensureLegacyModuleSchemaMigrationsTable(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public.module_schema_migrations (
			module_slug           TEXT NOT NULL,
			version               TEXT NOT NULL,
			applied_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
			risk                  TEXT NOT NULL DEFAULT 'safe',
			min_server_version    TEXT NOT NULL DEFAULT '',
			ownership             TEXT NOT NULL DEFAULT 'builtin',
			external_owner_schema TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (module_slug, version)
		);
	`)
	return err
}

func seedLegacyCalendarSchema(ctx context.Context, pool *pgxpool.Pool) error {
	if err := ensureLegacyModuleSchemaMigrationsTable(ctx, pool); err != nil {
		return err
	}
	_, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public.calendars (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			owner_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
			name TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_calendars_org_space ON public.calendars (org_id, space_id);
		CREATE TABLE IF NOT EXISTS public.calendar_events (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			calendar_id UUID NOT NULL REFERENCES public.calendars(id) ON DELETE CASCADE,
			title TEXT NOT NULL,
			dtstart_local TEXT NOT NULL DEFAULT '',
			dtend_local TEXT NOT NULL DEFAULT '',
			start_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
			end_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
			ical_uid TEXT NOT NULL DEFAULT '',
			created_by UUID REFERENCES public.users(id) ON DELETE SET NULL
		);
		CREATE TABLE IF NOT EXISTS public.event_occurrences (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			calendar_id UUID NOT NULL REFERENCES public.calendars(id) ON DELETE CASCADE,
			event_id UUID NOT NULL REFERENCES public.calendar_events(id) ON DELETE CASCADE,
			starts_at TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.calendar_sync_outbox (
			id BIGSERIAL PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			calendar_id UUID NOT NULL REFERENCES public.calendars(id) ON DELETE CASCADE,
			payload TEXT NOT NULL DEFAULT '{}'
		);
		CREATE TABLE IF NOT EXISTS public.calendar_reminder_dispatches (
			id BIGSERIAL PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			event_id UUID NOT NULL REFERENCES public.calendar_events(id) ON DELETE CASCADE,
			status TEXT NOT NULL DEFAULT 'pending'
		);
		INSERT INTO public.module_schema_migrations (module_slug, version, risk, min_server_version)
		VALUES ('mod-calendar', '0001_mod_calendar.sql', 'safe', '')
		ON CONFLICT (module_slug, version) DO NOTHING;
	`)
	return err
}

func seedLegacyProjectsSchema(ctx context.Context, pool *pgxpool.Pool) error {
	if err := ensureLegacyModuleSchemaMigrationsTable(ctx, pool); err != nil {
		return err
	}
	_, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public.projects (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			slug TEXT NOT NULL,
			name TEXT NOT NULL,
			owner_id UUID REFERENCES public.users(id) ON DELETE SET NULL
		);
		CREATE TABLE IF NOT EXISTS public.project_members (
			project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
			user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
			role TEXT NOT NULL DEFAULT 'member',
			PRIMARY KEY (project_id, user_id)
		);
		CREATE TABLE IF NOT EXISTS public.project_links (
			id UUID PRIMARY KEY,
			project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
			target_uri TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS public.project_memory (
			id UUID PRIMARY KEY,
			project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
			title TEXT NOT NULL
		);
		INSERT INTO public.module_schema_migrations (module_slug, version, risk, min_server_version)
		VALUES ('projects', '0001_mod_projects.sql', 'safe', '')
		ON CONFLICT (module_slug, version) DO NOTHING;
	`)
	return err
}

func seedLegacyConversationsSchema(ctx context.Context, pool *pgxpool.Pool) error {
	if err := ensureLegacyModuleSchemaMigrationsTable(ctx, pool); err != nil {
		return err
	}
	_, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public.conversation_groups (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			slug TEXT NOT NULL,
			name TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS public.conversations (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			group_id UUID REFERENCES public.conversation_groups(id) ON DELETE SET NULL,
			slug TEXT NOT NULL DEFAULT '',
			title TEXT NOT NULL,
			owner_id UUID REFERENCES public.users(id) ON DELETE SET NULL
		);
		CREATE TABLE IF NOT EXISTS public.conversation_participants (
			id UUID PRIMARY KEY,
			conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
			subject_type TEXT NOT NULL,
			subject_id UUID NOT NULL,
			role TEXT NOT NULL DEFAULT 'member'
		);
		CREATE TABLE IF NOT EXISTS public.conversation_messages (
			id BIGSERIAL PRIMARY KEY,
			conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
			seq BIGINT NOT NULL DEFAULT 1,
			sender_participant_id UUID REFERENCES public.conversation_participants(id) ON DELETE SET NULL,
			sender_type TEXT NOT NULL DEFAULT 'user',
			content_md TEXT NOT NULL DEFAULT '',
			run_id UUID REFERENCES public.agent_runs(id) ON DELETE SET NULL
		);
		CREATE TABLE IF NOT EXISTS public.conversation_thread_reads (
			conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
			user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
			last_read_seq BIGINT NOT NULL DEFAULT 0,
			PRIMARY KEY (conversation_id, user_id)
		);
		-- Re-attach pre-Stage-3A incoming FKs from public.agent_runs -> conversations / conversation_participants
		-- to verify AdoptExternalPluginTables detects and softens incoming FKs cleanly.
		DO $$
		BEGIN
			IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_legacy_agent_runs_conv') THEN
				ALTER TABLE public.agent_runs
					ADD CONSTRAINT fk_legacy_agent_runs_conv
					FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;
			END IF;
			IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_legacy_agent_runs_part') THEN
				ALTER TABLE public.agent_runs
					ADD CONSTRAINT fk_legacy_agent_runs_part
					FOREIGN KEY (participant_id) REFERENCES public.conversation_participants(id) ON DELETE SET NULL;
			END IF;
		END $$;
		INSERT INTO public.module_schema_migrations (module_slug, version, risk, min_server_version)
		VALUES ('conversations', '0001_mod_conversations.sql', 'safe', '')
		ON CONFLICT (module_slug, version) DO NOTHING;
	`)
	return err
}

func seedLegacyAgentRoomsSchema(ctx context.Context, pool *pgxpool.Pool) error {
	if err := ensureLegacyModuleSchemaMigrationsTable(ctx, pool); err != nil {
		return err
	}
	_, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public.agent_profiles (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID REFERENCES public.spaces(id) ON DELETE CASCADE,
			slug TEXT NOT NULL,
			name TEXT NOT NULL,
			kind TEXT NOT NULL DEFAULT 'internal',
			engine TEXT NOT NULL DEFAULT 'pi',
			created_by UUID REFERENCES public.users(id) ON DELETE SET NULL
		);
		INSERT INTO public.module_schema_migrations (module_slug, version, risk, min_server_version)
		VALUES ('agent-rooms', '0001_mod_agent_rooms.sql', 'safe', '')
		ON CONFLICT (module_slug, version) DO NOTHING;
	`)
	return err
}

func seedLegacyMeetingsSchema(ctx context.Context, pool *pgxpool.Pool) error {
	if err := ensureLegacyModuleSchemaMigrationsTable(ctx, pool); err != nil {
		return err
	}
	_, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public.meetings (
			id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id                   UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id                 UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			title                    TEXT NOT NULL,
			source                   TEXT NOT NULL DEFAULT 'upload',
			status                   TEXT NOT NULL DEFAULT 'ready',
			search_tokens            TSVECTOR,
			raw_segments_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
			speaker_centroids_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
			speaker_matches_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
			promoted_from_meeting_id UUID REFERENCES public.meetings(id) ON DELETE SET NULL,
			promoted_by              UUID REFERENCES public.users(id) ON DELETE SET NULL,
			promoted_at              TIMESTAMPTZ,
			created_by               UUID REFERENCES public.users(id) ON DELETE SET NULL,
			created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.meeting_rules (
			id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id          UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id        UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			kind            TEXT NOT NULL,
			name            TEXT NOT NULL,
			prompt_template TEXT NOT NULL DEFAULT '',
			enabled         BOOLEAN NOT NULL DEFAULT true,
			created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.meeting_attachments (
			id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			meeting_id UUID NOT NULL REFERENCES public.meetings(id) ON DELETE CASCADE,
			org_id     UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id   UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			filename   TEXT NOT NULL,
			created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
			created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.org_voiceprint_policies (
			org_id     UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
			policy     TEXT NOT NULL DEFAULT 'disabled',
			updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.speaker_voiceprints (
			id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id             UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			owner_user_id      UUID REFERENCES public.users(id) ON DELETE CASCADE,
			linked_user_id     UUID REFERENCES public.users(id) ON DELETE SET NULL,
			display_name       TEXT NOT NULL,
			role               TEXT NOT NULL DEFAULT 'contact',
			embedding_model_id TEXT NOT NULL DEFAULT 'campp-192-v1',
			centroid_vec       BYTEA NOT NULL,
			created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.voiceprint_prototypes (
			id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			voiceprint_id UUID NOT NULL REFERENCES public.speaker_voiceprints(id) ON DELETE CASCADE,
			org_id        UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			source_tag    TEXT NOT NULL DEFAULT '',
			proto_vec     BYTEA NOT NULL,
			created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.asr_glossary_terms (
			id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id     UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id   UUID REFERENCES public.spaces(id) ON DELETE CASCADE,
			kind       TEXT NOT NULL DEFAULT 'hotword',
			term       TEXT NOT NULL DEFAULT '',
			created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
			created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.asr_evolution_candidates (
			id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id      UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id    UUID REFERENCES public.spaces(id) ON DELETE CASCADE,
			meeting_id  UUID REFERENCES public.meetings(id) ON DELETE SET NULL,
			wrong_text  TEXT NOT NULL,
			right_text  TEXT NOT NULL,
			status      TEXT NOT NULL DEFAULT 'pending',
			reviewed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
			created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.capture_sessions (
			id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id             UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id           UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			user_id            UUID REFERENCES public.users(id) ON DELETE SET NULL,
			device_id          TEXT NOT NULL DEFAULT '',
			source_type        TEXT NOT NULL DEFAULT 'webhook',
			status             TEXT NOT NULL DEFAULT 'recording',
			meeting_id         UUID REFERENCES public.meetings(id) ON DELETE SET NULL,
			primary_session_id UUID REFERENCES public.capture_sessions(id) ON DELETE SET NULL,
			coverage_gaps      JSONB NOT NULL DEFAULT '[]'::jsonb,
			created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		ALTER TABLE public.meetings
			ADD COLUMN IF NOT EXISTS capture_session_id UUID REFERENCES public.capture_sessions(id) ON DELETE SET NULL;
		CREATE TABLE IF NOT EXISTS public.audio_segments (
			id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			session_id              UUID NOT NULL REFERENCES public.capture_sessions(id) ON DELETE CASCADE,
			org_id                  UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			seq_no                  INT NOT NULL DEFAULT 0,
			sha256                  TEXT NOT NULL,
			duplicate_of_segment_id UUID REFERENCES public.audio_segments(id) ON DELETE SET NULL,
			created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.meeting_action_proposals (
			id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id       UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id     UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			meeting_id   UUID NOT NULL REFERENCES public.meetings(id) ON DELETE CASCADE,
			created_by   UUID REFERENCES public.users(id) ON DELETE SET NULL,
			decided_by   UUID REFERENCES public.users(id) ON DELETE SET NULL,
			title        TEXT NOT NULL DEFAULT '',
			evidence_uri TEXT NOT NULL,
			action_uri   TEXT NOT NULL,
			status       TEXT NOT NULL DEFAULT 'draft',
			created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS public.meeting_evidence_links (
			id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id       UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id     UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			meeting_id   UUID NOT NULL REFERENCES public.meetings(id) ON DELETE CASCADE,
			quote        TEXT NOT NULL DEFAULT '',
			deep_link    TEXT NOT NULL DEFAULT '',
			target_kind  TEXT NOT NULL DEFAULT 'ontology_object',
			target_type  TEXT NOT NULL DEFAULT 'Task',
			created_by   UUID REFERENCES public.users(id) ON DELETE SET NULL,
			created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		INSERT INTO public.module_schema_migrations (module_slug, version, risk, min_server_version)
		VALUES
			('meetings', '0001_mod_meetings.sql', 'safe', ''),
			('meetings', '0002_mod_meetings_v2.sql', 'safe', ''),
			('meetings', '0003_soften_cross_module_fks.sql', 'safe', ''),
			('meetings', '0004_voice_plugins_and_voiceprints.sql', 'safe', ''),
			('meetings', '0005_capture_sessions_and_promotion.sql', 'safe', ''),
			('meetings', '0005_extend_meeting_sources.sql', 'safe', ''),
			('meetings', '0006_step3_honest_retrieval_and_action_proposals.sql', 'safe', ''),
			('meetings', '0007_meeting_evidence_links.sql', 'safe', '')
		ON CONFLICT (module_slug, version) DO NOTHING;
	`)
	return err
}

func TestAdoptExternal_WhitelistAndProtectedCoreGuards(t *testing.T) {
	plugins := overlay.ListAdoptableExternalPlugins()
	if len(plugins) != 4 {
		t.Fatalf("expected 4 allowlisted workspace plugins, got %d", len(plugins))
	}

	// Verify exact ADR-0006 §4.2 & ADR-0011 (0001..0007) table mappings.
	expectedCounts := map[string]int{
		"workspace-calendar": 5,
		"workspace-meetings": 12,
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

	// Explicitly assert every single ADR-0011 meetings migration table (0001..0006) is covered.
	mtgSpec, err := overlay.LookupExternalPluginTables("workspace-meetings")
	if err != nil {
		t.Fatalf("LookupExternalPluginTables(workspace-meetings): %v", err)
	}
	wantMeetingTables := []string{
		"meetings",
		"meeting_rules",
		"meeting_attachments",
		"org_voiceprint_policies",
		"speaker_voiceprints",
		"voiceprint_prototypes",
		"asr_glossary_terms",
		"asr_evolution_candidates",
		"capture_sessions",
		"audio_segments",
		"meeting_action_proposals",
		"meeting_evidence_links",
	}
	mtgSet := make(map[string]bool, len(mtgSpec.Tables))
	for _, tbl := range mtgSpec.Tables {
		mtgSet[tbl] = true
	}
	for _, wantTbl := range wantMeetingTables {
		if !mtgSet[wantTbl] {
			t.Fatalf("workspace-meetings adoption whitelist missing ADR-0011 table %q (got %v)", wantTbl, mtgSpec.Tables)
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

func TestAdoptExternal_ModuleSlugsParityWithBuiltinModules(t *testing.T) {
	// Guard against drift between externalPluginTableWhitelist and each built-in module's
	// canonical ModuleSlug constant written to module_schema_migrations.
	wantByPlugin := map[string][]string{
		"workspace-calendar": {legacyCalendarModuleSlug},
		"workspace-meetings": {legacyMeetingsModuleSlug},
		"workspace-projects": {legacyProjectsModuleSlug},
		"workspace-hub-chat": {legacyConversationsModuleSlug, legacyAgentRoomsModuleSlug},
	}

	plugins := overlay.ListAdoptableExternalPlugins()
	if len(plugins) != len(wantByPlugin) {
		t.Fatalf("allowlisted plugin count = %d, want %d (update parity assertions when adding/removing adoptable plugins)", len(plugins), len(wantByPlugin))
	}

	for _, spec := range plugins {
		wantSlugs, ok := wantByPlugin[spec.PluginSlug]
		if !ok {
			t.Fatalf("unexpected allowlisted plugin %q missing from ModuleSlug parity map", spec.PluginSlug)
		}
		if len(spec.ModuleSlugs) != len(wantSlugs) {
			t.Fatalf("plugin %q ModuleSlugs = %v, want %v", spec.PluginSlug, spec.ModuleSlugs, wantSlugs)
		}
		for i := range wantSlugs {
			if spec.ModuleSlugs[i] != wantSlugs[i] {
				t.Fatalf("plugin %q ModuleSlugs[%d] = %q, want %q (canonical ModuleSlug)", spec.PluginSlug, i, spec.ModuleSlugs[i], wantSlugs[i])
			}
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

	// Assert schema_guard external_owned marker was recorded and allows core startup without built-in calendar!
	owned, ownerSchema, err := storage.IsModuleExternalOwned(ctx, tk.Pool, legacyCalendarModuleSlug)
	if err != nil || !owned || ownerSchema != "app_workspace_calendar" {
		t.Fatalf("IsModuleExternalOwned(%s) = (%v, %q, %v)", legacyCalendarModuleSlug, owned, ownerSchema, err)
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
	ownedAfterRB, _, err := storage.IsModuleExternalOwned(ctx, tk.Pool, legacyCalendarModuleSlug)
	if err != nil || ownedAfterRB {
		t.Fatalf("expected %s external_owned cleared after rollback, got owned=%v err=%v", legacyCalendarModuleSlug, ownedAfterRB, err)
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

	// Create legacy hub-chat tables (adopted) alongside the retained Layer 1/2 core `public.agent_runs`
	// table (already created by 0013_kernel_agent_runs.sql), with conversation_messages referencing agent_runs.
	ddl := `
		CREATE TABLE public.conversations (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			title TEXT NOT NULL
		);
		ALTER TABLE public.agent_runs
			ADD CONSTRAINT fk_legacy_agent_runs_conv
			FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;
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
		{`INSERT INTO public.agent_runs (id, org_id, space_id, conversation_id, status) VALUES ($1, $2, $3, $4, 'completed')`, []any{runID, tk.Org.ID, spaceID, convID}},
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

	// Both conversations AND agent-rooms module slugs must be marked external_owned.
	for _, modSlug := range []string{legacyConversationsModuleSlug, legacyAgentRoomsModuleSlug} {
		owned, sch, err := storage.IsModuleExternalOwned(ctx, tk.Pool, modSlug)
		if err != nil || !owned || sch != "app_workspace_hub_chat" {
			t.Fatalf("expected module %q external_owned in app_workspace_hub_chat, got (%v, %q, %v)", modSlug, owned, sch, err)
		}
	}

	// Verify incoming FK from public.agent_runs -> app_workspace_hub_chat.conversations was softened too!
	var incomingFKCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class cl ON cl.oid = c.conrelid
		JOIN pg_namespace sn ON sn.oid = cl.relnamespace
		JOIN pg_class rc ON rc.oid = c.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE c.contype = 'f'
		  AND sn.nspname = 'public'
		  AND rn.nspname = 'app_workspace_hub_chat'
	`).Scan(&incomingFKCount); err != nil {
		t.Fatalf("check incoming cross-schema FKs from public: %v", err)
	}
	if incomingFKCount != 0 {
		t.Fatalf("expected 0 incoming cross-schema FKs from public -> app_workspace_hub_chat, got %d", incomingFKCount)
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

func TestAdoptExternal_PG17_RealBuiltinMigrationsAdoptRestartAndRollback(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// 1. Apply ALL 5 real built-in module migrations (producing exact production public.* schemas
	//    and canonical module_schema_migrations rows: mod-calendar, meetings, projects, conversations, agent-rooms).
	for _, m := range []struct {
		slug string
		fn   func(context.Context, *pgxpool.Pool) error
	}{
		{legacyCalendarModuleSlug, seedLegacyCalendarSchema},
		{legacyMeetingsModuleSlug, seedLegacyMeetingsSchema},
		{legacyProjectsModuleSlug, seedLegacyProjectsSchema},
		{legacyConversationsModuleSlug, seedLegacyConversationsSchema},
		{legacyAgentRoomsModuleSlug, seedLegacyAgentRoomsSchema},
	} {
		if err := m.fn(ctx, tk.Pool); err != nil {
			t.Fatalf("builtin %s.Migrate: %v", m.slug, err)
		}
	}

	orgID := tk.Org.ID
	userID := tk.Owner.User.ID

	var defaultSpaceID, defaultSpaceSlug string
	if err := tk.Pool.QueryRow(ctx, `SELECT id::text, slug FROM public.spaces LIMIT 1`).Scan(&defaultSpaceID, &defaultSpaceSlug); err != nil {
		t.Fatalf("lookup default space: %v", err)
	}
	if defaultSpaceSlug == "" {
		t.Fatalf("expected non-empty default space slug")
	}

	// Seed a second distinct space so space_slug backfill proves per-row space_id -> spaces.slug matching.
	const engSpaceID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	const engSpaceSlug = "engineering-lab"
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO public.spaces (id, org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1, $2, $3, 'enterprise', $4, 'Engineering Lab', 'spaces/engineering-lab')
	`, engSpaceID, orgID, userID, engSpaceSlug); err != nil {
		t.Fatalf("seed second space: %v", err)
	}

	// 2. Seed realistic legacy host data across ALL 8 space_slug-needing tables + public.agent_runs
	//    (with both conversation_id and participant_id FKs populated).
	const (
		calID            = "10000000-0000-4000-8000-000000000001"
		calEventID       = "10000000-0000-4000-8000-000000000002"
		meetingID        = "20000000-0000-4000-8000-000000000001"
		meetingRule      = "20000000-0000-4000-8000-000000000002"
		meetingAttachID  = "20000000-0000-4000-8000-000000000003"
		voiceprintID     = "20000000-0000-4000-8000-000000000004"
		protoID          = "20000000-0000-4000-8000-000000000005"
		glossarySpaceID  = "20000000-0000-4000-8000-000000000006"
		glossaryOrgID    = "20000000-0000-4000-8000-000000000007"
		evoCandID        = "20000000-0000-4000-8000-000000000008"
		captureSessID    = "20000000-0000-4000-8000-000000000009"
		audioSegID       = "20000000-0000-4000-8000-000000000010"
		actionProposalID = "20000000-0000-4000-8000-000000000011"
		evidenceLinkID   = "20000000-0000-4000-8000-000000000012"
		projectID        = "30000000-0000-4000-8000-000000000001"
		groupID      = "40000000-0000-4000-8000-000000000001"
		convID       = "40000000-0000-4000-8000-000000000002"
		partID       = "40000000-0000-4000-8000-000000000003"
		agentRunID   = "40000000-0000-4000-8000-000000000004"
		spaceAgentID = "40000000-0000-4000-8000-000000000005"
		orgAgentID   = "40000000-0000-4000-8000-000000000006"
	)

	seedStmts := []struct {
		sql  string
		args []any
	}{
		{
			`INSERT INTO public.calendars (id, org_id, space_id, owner_id, name) VALUES ($1, $2, $3, $4, 'Eng Calendar')`,
			[]any{calID, orgID, engSpaceID, userID},
		},
		{
			`INSERT INTO public.calendar_events (id, org_id, space_id, calendar_id, title, dtstart_local, dtend_local, start_utc, end_utc, ical_uid, created_by)
			 VALUES ($1, $2, $3, $4, 'Sprint Planning', '2026-01-10 09:00:00', '2026-01-10 10:00:00', '2026-01-10T09:00:00Z', '2026-01-10T10:00:00Z', 'uid-sprint-1', $5)`,
			[]any{calEventID, orgID, engSpaceID, calID, userID},
		},
		{
			`INSERT INTO public.meetings (id, org_id, space_id, title, created_by) VALUES ($1, $2, $3, 'Design Sync', $4)`,
			[]any{meetingID, orgID, defaultSpaceID, userID},
		},
		{
			`INSERT INTO public.meeting_rules (id, org_id, space_id, kind, name) VALUES ($1, $2, $3, 'template', 'Standup Template')`,
			[]any{meetingRule, orgID, engSpaceID},
		},
		{
			`INSERT INTO public.meeting_attachments (id, meeting_id, org_id, space_id, filename, created_by) VALUES ($1, $2, $3, $4, 'agenda.pdf', $5)`,
			[]any{meetingAttachID, meetingID, orgID, defaultSpaceID, userID},
		},
		{
			`INSERT INTO public.org_voiceprint_policies (org_id, policy, updated_by) VALUES ($1, 'personal_only', $2)`,
			[]any{orgID, userID},
		},
		{
			`INSERT INTO public.speaker_voiceprints (id, org_id, owner_user_id, display_name, role, centroid_vec) VALUES ($1, $2, $3, 'Alice', 'me', $4)`,
			[]any{voiceprintID, orgID, userID, []byte{1, 2, 3, 4}},
		},
		{
			`INSERT INTO public.voiceprint_prototypes (id, voiceprint_id, org_id, source_tag, proto_vec) VALUES ($1, $2, $3, 'enroll', $4)`,
			[]any{protoID, voiceprintID, orgID, []byte{1, 2, 3, 4}},
		},
		{
			`INSERT INTO public.asr_glossary_terms (id, org_id, space_id, kind, term, created_by) VALUES ($1, $2, $3, 'hotword', 'FDBase', $4)`,
			[]any{glossarySpaceID, orgID, engSpaceID, userID},
		},
		{
			`INSERT INTO public.asr_glossary_terms (id, org_id, space_id, kind, term, created_by) VALUES ($1, $2, NULL, 'hotword', 'OrgTerm', $3)`,
			[]any{glossaryOrgID, orgID, userID},
		},
		{
			`INSERT INTO public.asr_evolution_candidates (id, org_id, space_id, meeting_id, wrong_text, right_text) VALUES ($1, $2, $3, $4, 'FD Base', 'FDBase')`,
			[]any{evoCandID, orgID, engSpaceID, meetingID},
		},
		{
			`INSERT INTO public.capture_sessions (id, org_id, space_id, user_id, device_id, source_type, meeting_id) VALUES ($1, $2, $3, $4, 'mac-1', 'desktop_dual_track', $5)`,
			[]any{captureSessID, orgID, engSpaceID, userID, meetingID},
		},
		{
			`INSERT INTO public.audio_segments (id, session_id, org_id, seq_no, sha256) VALUES ($1, $2, $3, 0, 'abc123')`,
			[]any{audioSegID, captureSessID, orgID},
		},
		{
			`INSERT INTO public.meeting_action_proposals (id, org_id, space_id, meeting_id, created_by, title, evidence_uri, action_uri) VALUES ($1, $2, $3, $4, $5, 'Create PO', 'fdb://org-all/ext:meetings/meeting/1#t=1000-2000', 'action://erp/create_po')`,
			[]any{actionProposalID, orgID, engSpaceID, meetingID, userID},
		},
		{
			`INSERT INTO public.meeting_evidence_links (id, org_id, space_id, meeting_id, quote, deep_link, target_kind, target_type, created_by) VALUES ($1, $2, $3, $4, 'Ship Stage 3B', 'fdb://org-all/ext:workspace-meetings/meeting/1#t=1000-2000', 'ontology_object', 'Task', $5)`,
			[]any{evidenceLinkID, orgID, engSpaceID, meetingID, userID},
		},
		{
			`INSERT INTO public.projects (id, org_id, space_id, slug, name, owner_id) VALUES ($1, $2, $3, 'alpha', 'Project Alpha', $4)`,
			[]any{projectID, orgID, engSpaceID, userID},
		},
		{
			`INSERT INTO public.conversation_groups (id, org_id, space_id, slug, name) VALUES ($1, $2, $3, 'core', 'Core Channels')`,
			[]any{groupID, orgID, engSpaceID},
		},
		{
			`INSERT INTO public.conversations (id, org_id, space_id, group_id, slug, title, owner_id) VALUES ($1, $2, $3, $4, 'arch-room', 'Architecture Room', $5)`,
			[]any{convID, orgID, engSpaceID, groupID, userID},
		},
		{
			`INSERT INTO public.conversation_participants (id, conversation_id, subject_type, subject_id, role) VALUES ($1, $2, 'user', $3, 'owner')`,
			[]any{partID, convID, userID},
		},
		{
			`INSERT INTO public.agent_runs (id, org_id, space_id, conversation_id, participant_id, triggered_by_user_id, status)
			 VALUES ($1, $2, $3, $4, $5, $6, 'completed')`,
			[]any{agentRunID, orgID, engSpaceID, convID, partID, userID},
		},
		{
			`INSERT INTO public.conversation_messages (conversation_id, seq, sender_participant_id, sender_type, content_md, run_id)
			 VALUES ($1, 1, $2, 'user', 'hello hub chat', $3)`,
			[]any{convID, partID, agentRunID},
		},
		{
			`INSERT INTO public.agent_profiles (id, org_id, space_id, slug, name, kind, engine, created_by)
			 VALUES ($1, $2, $3, 'eng-agent', 'Eng Agent', 'internal', 'pi', $4)`,
			[]any{spaceAgentID, orgID, engSpaceID, userID},
		},
		{
			`INSERT INTO public.agent_profiles (id, org_id, space_id, slug, name, kind, engine, created_by)
			 VALUES ($1, $2, NULL, 'org-agent', 'Org Agent', 'internal', 'pi', $3)`,
			[]any{orgAgentID, orgID, userID},
		},
	}
	for _, st := range seedStmts {
		if _, err := tk.Pool.Exec(ctx, st.sql, st.args...); err != nil {
			t.Fatalf("seed legacy data (%s): %v", st.sql, err)
		}
	}

	// Simulate pre-0013 legacy databases where public.agent_runs still held physical incoming FKs
	// referencing conversations(id) and conversation_participants(id), ensuring adopt_external softens them.
	if _, err := tk.Pool.Exec(ctx, `
		ALTER TABLE public.agent_runs
			ADD CONSTRAINT fk_legacy_agent_runs_conversation FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE,
			ADD CONSTRAINT fk_legacy_agent_runs_participant FOREIGN KEY (participant_id) REFERENCES public.conversation_participants(id) ON DELETE SET NULL;
	`); err != nil {
		t.Fatalf("attach legacy pre-0013 agent_runs FKs: %v", err)
	}

	// 3. DryRun on workspace-hub-chat MUST detect BOTH incoming FKs from public.agent_runs
	//    (conversation_id already indexed; participant_id unindexed) and plan space_slug backfill!
	hubDry, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-hub-chat",
		DryRun:     true,
	})
	if err != nil {
		t.Fatalf("DryRun workspace-hub-chat: %v", err)
	}
	var sawConvIncoming, sawPartIncoming bool
	for _, tr := range hubDry.Tables {
		for _, fk := range tr.CrossSchemaFKs {
			if tr.TableName == "conversations" && fk.Direction == "incoming" && fk.SourceTable == "agent_runs" && len(fk.Columns) == 1 && fk.Columns[0] == "conversation_id" {
				sawConvIncoming = true
				if !fk.HasIndex {
					t.Fatalf("expected public.agent_runs(conversation_id) to report HasIndex=true via idx_agent_runs_conv, got %+v", fk)
				}
			}
			if tr.TableName == "conversation_participants" && fk.Direction == "incoming" && fk.SourceTable == "agent_runs" && len(fk.Columns) == 1 && fk.Columns[0] == "participant_id" {
				sawPartIncoming = true
				if fk.HasIndex {
					t.Fatalf("expected public.agent_runs(participant_id) to report HasIndex=false before adoption, got %+v", fk)
				}
			}
		}
	}
	if !sawConvIncoming || !sawPartIncoming {
		t.Fatalf("DryRun must detect both incoming agent_runs FKs (conv=%v, part=%v); tables=%+v", sawConvIncoming, sawPartIncoming, hubDry.Tables)
	}

	// 4. Live Adopt ALL 4 workspace-suite plugins!
	allPlugins := []string{"workspace-calendar", "workspace-meetings", "workspace-projects", "workspace-hub-chat"}
	for _, pSlug := range allPlugins {
		res, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
			PluginSlug: pSlug,
			DryRun:     false,
		})
		if err != nil {
			t.Fatalf("AdoptExternalPluginTables(%s): %v", pSlug, err)
		}
		if !res.Applied || !res.ExternalOwnedMarked {
			t.Fatalf("AdoptExternalPluginTables(%s) unexpected result: %+v", pSlug, res)
		}
	}

	// 5. Verify Bug 1 fix: ALL 5 real module slugs marked external_owned on their REAL migration rows,
	//    zero builtin rows remaining, zero bogus sentinel slugs ('calendar', 'agentrooms').
	for _, tc := range []struct {
		modSlug string
		schema  string
	}{
		{legacyCalendarModuleSlug, "app_workspace_calendar"},
		{legacyMeetingsModuleSlug, "app_workspace_meetings"},
		{legacyProjectsModuleSlug, "app_workspace_projects"},
		{legacyConversationsModuleSlug, "app_workspace_hub_chat"},
		{legacyAgentRoomsModuleSlug, "app_workspace_hub_chat"},
	} {
		owned, sch, err := storage.IsModuleExternalOwned(ctx, tk.Pool, tc.modSlug)
		if err != nil || !owned || sch != tc.schema {
			t.Fatalf("IsModuleExternalOwned(%q) = (%v, %q, %v), want (true, %q, nil)", tc.modSlug, owned, sch, err, tc.schema)
		}
		var builtinCount int
		if err := tk.Pool.QueryRow(ctx, `
			SELECT COUNT(*) FROM public.module_schema_migrations
			WHERE module_slug = $1 AND ownership <> 'external_owned'
		`, tc.modSlug).Scan(&builtinCount); err != nil {
			t.Fatalf("count builtin rows for %s: %v", tc.modSlug, err)
		}
		if builtinCount != 0 {
			t.Fatalf("module %q still has %d non-external_owned rows in module_schema_migrations", tc.modSlug, builtinCount)
		}
	}
	var bogusSentinelCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM public.module_schema_migrations
		WHERE module_slug IN ('calendar', 'agentrooms')
	`).Scan(&bogusSentinelCount); err != nil {
		t.Fatalf("check bogus sentinel rows: %v", err)
	}
	if bogusSentinelCount != 0 {
		t.Fatalf("expected 0 mismatched legacy sentinel rows ('calendar', 'agentrooms'), got %d", bogusSentinelCount)
	}

	// 6. Verify Bug 2 fix: ALL 8 legacy tables have space_slug backfilled from public.spaces.slug
	//    (and org-wide agent_profiles with NULL space_id keeps '').
	spaceSlugChecks := []struct {
		schema   string
		table    string
		id       string
		wantSlug string
	}{
		{"app_workspace_calendar", "calendars", calID, engSpaceSlug},
		{"app_workspace_calendar", "calendar_events", calEventID, engSpaceSlug},
		{"app_workspace_meetings", "meetings", meetingID, defaultSpaceSlug},
		{"app_workspace_meetings", "meeting_rules", meetingRule, engSpaceSlug},
		{"app_workspace_meetings", "asr_glossary_terms", glossarySpaceID, engSpaceSlug},
		{"app_workspace_meetings", "asr_glossary_terms", glossaryOrgID, ""},
		{"app_workspace_meetings", "asr_evolution_candidates", evoCandID, engSpaceSlug},
		{"app_workspace_meetings", "capture_sessions", captureSessID, engSpaceSlug},
		{"app_workspace_meetings", "meeting_action_proposals", actionProposalID, engSpaceSlug},
		{"app_workspace_meetings", "meeting_evidence_links", evidenceLinkID, engSpaceSlug},
		{"app_workspace_projects", "projects", projectID, engSpaceSlug},
		{"app_workspace_hub_chat", "conversation_groups", groupID, engSpaceSlug},
		{"app_workspace_hub_chat", "conversations", convID, engSpaceSlug},
		{"app_workspace_hub_chat", "agent_profiles", spaceAgentID, engSpaceSlug},
		{"app_workspace_hub_chat", "agent_profiles", orgAgentID, ""},
	}
	for _, sc := range spaceSlugChecks {
		var gotSlug string
		q := `SELECT space_slug FROM ` + sc.schema + `.` + sc.table + ` WHERE id = $1`
		if err := tk.Pool.QueryRow(ctx, q, sc.id).Scan(&gotSlug); err != nil {
			t.Fatalf("query backfilled space_slug on %s.%s: %v", sc.schema, sc.table, err)
		}
		if gotSlug != sc.wantSlug {
			t.Fatalf("%s.%s id=%s space_slug = %q, want %q", sc.schema, sc.table, sc.id, gotSlug, sc.wantSlug)
		}
	}

	// 7. Verify Bug 3 fix: ZERO cross-schema FKs in EITHER direction across all 4 app schemas,
	//    supporting indexes on public.agent_runs preserved/created, AND role_app_workspace_hub_chat
	//    can query space_slug and delete conversations cleanly without permission errors!
	var anyCrossSchemaFKs int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class cl ON cl.oid = c.conrelid
		JOIN pg_namespace sn ON sn.oid = cl.relnamespace
		JOIN pg_class rc ON rc.oid = c.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE c.contype = 'f'
		  AND (
			(sn.nspname LIKE 'app_workspace_%' AND rn.nspname = 'public')
			OR
			(sn.nspname = 'public' AND rn.nspname LIKE 'app_workspace_%')
		  )
	`).Scan(&anyCrossSchemaFKs); err != nil {
		t.Fatalf("check bidirectional cross-schema FKs: %v", err)
	}
	if anyCrossSchemaFKs != 0 {
		t.Fatalf("expected 0 bidirectional cross-schema FKs between public and app_workspace_*, got %d", anyCrossSchemaFKs)
	}

	// Verify both supporting indexes exist on public.agent_runs.
	var hasConvIdx, hasPartIdx bool
	_ = tk.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'agent_runs' AND indexname = 'idx_agent_runs_conv')`).Scan(&hasConvIdx)
	_ = tk.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'agent_runs' AND indexname = 'idx_adopt_agent_runs_participant_id')`).Scan(&hasPartIdx)
	if !hasConvIdx || !hasPartIdx {
		t.Fatalf("expected public.agent_runs supporting indexes preserved/created: idx_agent_runs_conv=%v idx_adopt_agent_runs_participant_id=%v", hasConvIdx, hasPartIdx)
	}

	// Connect as least-privilege role_app_workspace_hub_chat and exercise plugin PGStore queries + DELETE!
	hubCreds, err := overlay.ProvisionAppSchemaCredentials(ctx, tk.Pool, tk.DSN, "workspace-hub-chat")
	if err != nil {
		t.Fatalf("ProvisionAppSchemaCredentials(workspace-hub-chat): %v", err)
	}
	hubPool, err := pgxpool.New(ctx, hubCreds.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("connect as role_app_workspace_hub_chat: %v", err)
	}
	var convTitle string
	if err := hubPool.QueryRow(ctx, `SELECT title FROM conversations WHERE space_slug = $1`, engSpaceSlug).Scan(&convTitle); err != nil || convTitle != "Architecture Room" {
		hubPool.Close()
		t.Fatalf("role_app_workspace_hub_chat SELECT conversations WHERE space_slug failed: title=%q err=%v", convTitle, err)
	}
	if _, err := hubPool.Exec(ctx, `DELETE FROM conversations WHERE id = $1`, convID); err != nil {
		hubPool.Close()
		t.Fatalf("role_app_workspace_hub_chat DELETE FROM conversations failed (incoming agent_runs FK regression!): %v", err)
	}
	hubPool.Close()

	// Retained public.agent_runs row MUST remain intact after plugin deleted the conversation!
	var retainedRunCount int64
	if err := tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM public.agent_runs WHERE id = $1`, agentRunID).Scan(&retainedRunCount); err != nil || retainedRunCount != 1 {
		t.Fatalf("expected retained public.agent_runs row intact after conversation deletion, count=%d err=%v", retainedRunCount, err)
	}

	// Verify ALL 11 ADR-0011 workspace-meetings tables live in app_workspace_meetings with
	// 100% row preservation, intra-plugin FKs intact, and least-privilege role_app_workspace_meetings access.
	mtgSpecLive, _ := overlay.LookupExternalPluginTables("workspace-meetings")
	for _, tbl := range mtgSpecLive.Tables {
		var pubExists, appExists bool
		_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.' || $1) IS NOT NULL`, tbl).Scan(&pubExists)
		_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('app_workspace_meetings.' || $1) IS NOT NULL`, tbl).Scan(&appExists)
		if pubExists || !appExists {
			t.Fatalf("workspace-meetings table %s expected in app_workspace_meetings only: pub=%v app=%v", tbl, pubExists, appExists)
		}
		var cnt int64
		if err := tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM app_workspace_meetings.`+tbl).Scan(&cnt); err != nil || cnt < 1 {
			t.Fatalf("workspace-meetings table %s row preservation check failed: count=%d err=%v", tbl, cnt, err)
		}
	}
	var mtgIntraFKCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class cl ON cl.oid = c.conrelid
		JOIN pg_namespace sn ON sn.oid = cl.relnamespace
		JOIN pg_class rc ON rc.oid = c.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE c.contype = 'f'
		  AND sn.nspname = 'app_workspace_meetings'
		  AND rn.nspname = 'app_workspace_meetings'
	`).Scan(&mtgIntraFKCount); err != nil || mtgIntraFKCount < 7 {
		t.Fatalf("expected >= 7 intra-plugin FKs preserved inside app_workspace_meetings (0001..0006), got %d err=%v", mtgIntraFKCount, err)
	}
	mtgCreds, err := overlay.ProvisionAppSchemaCredentials(ctx, tk.Pool, tk.DSN, "workspace-meetings")
	if err != nil {
		t.Fatalf("ProvisionAppSchemaCredentials(workspace-meetings): %v", err)
	}
	mtgPool, err := pgxpool.New(ctx, mtgCreds.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("connect as role_app_workspace_meetings: %v", err)
	}
	var gotPropTitle string
	if err := mtgPool.QueryRow(ctx, `SELECT title FROM meeting_action_proposals WHERE space_slug = $1`, engSpaceSlug).Scan(&gotPropTitle); err != nil || gotPropTitle != "Create PO" {
		mtgPool.Close()
		t.Fatalf("role_app_workspace_meetings SELECT meeting_action_proposals failed: title=%q err=%v", gotPropTitle, err)
	}
	var gotPolicy string
	if err := mtgPool.QueryRow(ctx, `SELECT policy FROM org_voiceprint_policies WHERE org_id = $1`, orgID).Scan(&gotPolicy); err != nil || gotPolicy != "personal_only" {
		mtgPool.Close()
		t.Fatalf("role_app_workspace_meetings SELECT org_voiceprint_policies failed: policy=%q err=%v", gotPolicy, err)
	}
	if _, err := mtgPool.Exec(ctx, `SELECT count(*) FROM public.users`); err == nil {
		mtgPool.Close()
		t.Fatalf("SECURITY VIOLATION: role_app_workspace_meetings was allowed to query public.users")
	}
	mtgPool.Close()

	// 8. Simulate server restart with external_owned:
	//    schema_guard passes even when all extracted modules (including meetings) are absent from binary,
	//    and ZERO adopted tables exist in public!
	if _, err := storage.CheckSchemaCompatibility(ctx, tk.Pool, "0.6.0", storage.CheckSchemaCompatibilityOptions{
		KnownCoreMigrations:   storage.EmbeddedCoreMigrations(),
		KnownModuleMigrations: map[string][]string{},
	}); err != nil {
		t.Fatalf("CheckSchemaCompatibility after full adoption failed: %v", err)
	}
	for _, spec := range overlay.ListAdoptableExternalPlugins() {
		for _, tbl := range spec.Tables {
			var pubExists bool
			_ = tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.' || $1) IS NOT NULL`, tbl).Scan(&pubExists)
			if pubExists {
				t.Fatalf("REGRESSION: adopted table public.%s still exists while external_owned!", tbl)
			}
		}
	}

	// 9. Rollback ALL 4 plugins back to `public` and verify safe rollback compatibility!
	for _, pSlug := range allPlugins {
		rb, err := overlay.RollbackExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
			PluginSlug: pSlug,
			DryRun:     false,
		})
		if err != nil {
			t.Fatalf("RollbackExternalPluginTables(%s): %v", pSlug, err)
		}
		if !rb.Applied || rb.ExternalOwnedMarked {
			t.Fatalf("RollbackExternalPluginTables(%s) unexpected result: %+v", pSlug, rb)
		}
	}

	// Verify all 26 tables (5 calendar + 11 meetings + 4 projects + 6 hub-chat) returned to `public`,
	// external_owned cleared on all 5 real slugs, AND legacy built-in INSERT omitting `space_slug` works transparently!
	for _, modSlug := range []string{legacyCalendarModuleSlug, legacyMeetingsModuleSlug, legacyProjectsModuleSlug, legacyConversationsModuleSlug, legacyAgentRoomsModuleSlug} {
		owned, _, err := storage.IsModuleExternalOwned(ctx, tk.Pool, modSlug)
		if err != nil || owned {
			t.Fatalf("expected module %q external_owned cleared after rollback, got owned=%v err=%v", modSlug, owned, err)
		}
	}
	const newCalID = "10000000-0000-4000-8000-000000000099"
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO public.calendars (id, org_id, space_id, owner_id, name)
		VALUES ($1, $2, $3, $4, 'Post-Rollback Calendar')
	`, newCalID, orgID, defaultSpaceID, userID); err != nil {
		t.Fatalf("legacy built-in INSERT omitting space_slug after rollback must succeed: %v", err)
	}
	if _, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-calendar",
		DryRun:     false,
	}); err != nil {
		t.Fatalf("re-adopt workspace-calendar after rollback: %v", err)
	}
	var newCalSlug string
	if err := tk.Pool.QueryRow(ctx, `SELECT space_slug FROM app_workspace_calendar.calendars WHERE id = $1`, newCalID).Scan(&newCalSlug); err != nil || newCalSlug != defaultSpaceSlug {
		t.Fatalf("expected re-adopt to backfill space_slug=%q for post-rollback row, got %q err=%v", defaultSpaceSlug, newCalSlug, err)
	}
}

func TestAdoptExternal_PG17_HealAlreadyInTargetTables(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Simulate a database previously adopted by an older buggy version:
	// - tables are already in app_workspace_hub_chat, WITHOUT space_slug column
	// - public.agent_runs STILL holds an incoming FK pointing to app_workspace_hub_chat.conversations
	if err := seedLegacyConversationsSchema(ctx, tk.Pool); err != nil {
		t.Fatalf("seedLegacyConversationsSchema: %v", err)
	}
	if err := seedLegacyAgentRoomsSchema(ctx, tk.Pool); err != nil {
		t.Fatalf("seedLegacyAgentRoomsSchema: %v", err)
	}
	var spaceID, spaceSlug string
	if err := tk.Pool.QueryRow(ctx, `SELECT id::text, slug FROM public.spaces LIMIT 1`).Scan(&spaceID, &spaceSlug); err != nil {
		t.Fatalf("lookup space: %v", err)
	}
	const convID = "50000000-0000-4000-8000-000000000001"
	const runID = "50000000-0000-4000-8000-000000000002"
	if _, err := tk.Pool.Exec(ctx, `INSERT INTO public.conversations (id, org_id, space_id, slug, title) VALUES ($1, $2, $3, 'legacy-adopted', 'Legacy Adopted')`, convID, tk.Org.ID, spaceID); err != nil {
		t.Fatalf("insert conversation: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `INSERT INTO public.agent_runs (id, org_id, space_id, conversation_id, status) VALUES ($1, $2, $3, $4, 'completed')`, runID, tk.Org.ID, spaceID, convID); err != nil {
		t.Fatalf("insert agent_run: %v", err)
	}
	// Simulate pre-0013 legacy physical FK from public.agent_runs -> conversations before partial adopt.
	if _, err := tk.Pool.Exec(ctx, `ALTER TABLE public.agent_runs ADD CONSTRAINT fk_legacy_heal_agent_runs_conv FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;`); err != nil {
		t.Fatalf("attach legacy heal FK: %v", err)
	}
	// Manually move conversations into app_workspace_hub_chat without softening incoming FK or adding space_slug.
	if _, err := tk.Pool.Exec(ctx, `CREATE SCHEMA IF NOT EXISTS app_workspace_hub_chat; ALTER TABLE public.conversations SET SCHEMA app_workspace_hub_chat;`); err != nil {
		t.Fatalf("simulate pre-fix partial adopt: %v", err)
	}

	// Re-running AdoptExternalPluginTables MUST heal the already_in_target table:
	// soften the residual incoming FK from public.agent_runs AND add+backfill space_slug!
	res, err := overlay.AdoptExternalPluginTables(ctx, tk.Pool, overlay.AdoptExternalOptions{
		PluginSlug: "workspace-hub-chat",
		DryRun:     false,
	})
	if err != nil {
		t.Fatalf("healing AdoptExternalPluginTables: %v", err)
	}
	if !res.Applied {
		t.Fatalf("expected Applied=true")
	}
	var gotSlug string
	if err := tk.Pool.QueryRow(ctx, `SELECT space_slug FROM app_workspace_hub_chat.conversations WHERE id = $1`, convID).Scan(&gotSlug); err != nil || gotSlug != spaceSlug {
		t.Fatalf("expected healed space_slug=%q on already_in_target conversations, got %q err=%v", spaceSlug, gotSlug, err)
	}
	var residualIncoming int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class cl ON cl.oid = c.conrelid
		JOIN pg_namespace sn ON sn.oid = cl.relnamespace
		JOIN pg_class rc ON rc.oid = c.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE c.contype = 'f'
		  AND sn.nspname = 'public'
		  AND rn.nspname = 'app_workspace_hub_chat'
	`).Scan(&residualIncoming); err != nil || residualIncoming != 0 {
		t.Fatalf("expected 0 residual incoming cross-schema FKs after healing adopt, got %d err=%v", residualIncoming, err)
	}
}
