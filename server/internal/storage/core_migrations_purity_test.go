package storage

import (
	"io/fs"
	"regexp"
	"strings"
	"testing"
)

// forbiddenCoreL3Tables lists all Layer 3 business tables (all internal/modules/* tables)
// that MUST NOT be created or altered by Layer 1 core migrations (`server/internal/storage/migrations/*.sql`).
// Kept in strict 1:1 parity with `knownDomainTables` in `server/internal/sql_ownership_lint_test.go`.
var forbiddenCoreL3Tables = []string{
	// ragpgvector (1)
	"document_chunks",
	// gitkb (3)
	"git_repositories",
	"git_sync_runs",
	"git_issues",
	// meetings (11)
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
	// calendar (5)
	"calendars",
	"calendar_events",
	"event_occurrences",
	"calendar_sync_outbox",
	"calendar_reminder_dispatches",
	// workflows (8)
	"workflows",
	"workflow_runs",
	"workflow_node_runs",
	"workflow_schedules",
	"calendar_holidays",
	"workflow_run_waits",
	"workflow_credentials",
	"workflow_plugin_kv",
	// projects (4)
	"projects",
	"project_members",
	"project_links",
	"project_memory",
	// cloudassets (2)
	"asset_stores",
	"asset_store_sync_runs",
	// kbconnectors (3)
	"kb_connector_bindings",
	"kb_connector_documents",
	"kb_connector_sync_runs",
	// collab (3)
	"comments",
	"space_file_links",
	"dashboard_widgets",
	// devstudio (5)
	"skills",
	"apps",
	"mcp_servers",
	"dev_works",
	"external_db_connectors",
	// agentrooms (1)
	"agent_profiles",
	// kb (13)
	"space_folders",
	"space_files",
	"space_file_versions",
	"share_links",
	"kb_doc_governance",
	"kb_taxonomy_terms",
	"kb_file_tags",
	"kb_acl_policies",
	"kb_acl_entries",
	"space_file_fts",
	"kb_knowledge_gaps",
	"kb_proposals",
	"kb_proposal_evidences",
	// channels (1)
	"im_channels",
	// conversations (5 — agent_runs belongs to core Agent Execution Kernel internal/runtime/agent)
	"conversations",
	"conversation_participants",
	"conversation_messages",
	"conversation_groups",
	"conversation_thread_reads",
	// tables (12)
	"tables",
	"table_fields",
	"table_views",
	"table_records",
	"table_record_revisions",
	"table_record_links",
	"table_sequences",
	"table_staged_batches",
	"table_cell_provenance",
	"table_field_deps",
	"table_calc_jobs",
	"table_public_forms",
	"table_search_index",
	"table_writeback_outbox",
	// ontology (4)
	"ontology_schemas",
	"ontology_deployments",
	"ontology_action_executions",
	"ontology_links",
	// connectors (7)
	"connector_sources",
	"connector_projections",
	"connector_sync_runs",
	"connector_writeback_outbox",
	"connector_writeback_echo_cache",
	"connector_webhook_deliveries",
	"connector_sync_conflicts",
}

var (
	reCoreDDLTable = regexp.MustCompile(`(?i)\b(?:CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+CONCURRENTLY)?(?:\s+IF\s+NOT\s+EXISTS)?(?:\s+[^\s(]+)?\s+ON)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\.)?"?([a-z][a-z0-9_]*)"?\b`)
	reCoreFKRef    = regexp.MustCompile(`(?i)\bREFERENCES\s+(?:"?public"?\.)?"?([a-z][a-z0-9_]*)"?\b`)
	reCoreVector   = regexp.MustCompile(`(?i)(?:\bCREATE\s+EXTENSION\b[^;]*\bvector\b|\bpg_available_extensions\b[^;]*'vector')`)
)

// TestCoreMigrationsZeroL3Tables statically verifies that Layer 1 core migrations create
// ZERO Layer 3 business tables, ZERO pgvector extensions, and ZERO L1->L3 physical FKs.
func TestCoreMigrationsZeroL3Tables(t *testing.T) {
	forbiddenSet := make(map[string]bool, len(forbiddenCoreL3Tables))
	for _, tbl := range forbiddenCoreL3Tables {
		forbiddenSet[tbl] = true
	}

	files := EmbeddedCoreMigrations()
	if len(files) == 0 {
		t.Fatalf("expected embedded core migrations, got 0")
	}

	for _, name := range files {
		raw, err := fs.ReadFile(migrationsFS, "migrations/"+name)
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		stripped := stripSQLCommentsAndLiterals(string(raw))

		if reCoreVector.MatchString(string(raw)) {
			t.Errorf("core migration %s must not reference/create optional pgvector extension", name)
		}

		for _, m := range reCoreDDLTable.FindAllStringSubmatch(stripped, -1) {
			tbl := strings.ToLower(m[1])
			if forbiddenSet[tbl] {
				t.Errorf("core migration %s contains forbidden Layer 3 DDL on table %q", name, tbl)
			}
		}

		for _, m := range reCoreFKRef.FindAllStringSubmatch(stripped, -1) {
			tbl := strings.ToLower(m[1])
			if forbiddenSet[tbl] {
				t.Errorf("core migration %s contains forbidden L1->L3 physical FK REFERENCES %q", name, tbl)
			}
		}
	}
}
