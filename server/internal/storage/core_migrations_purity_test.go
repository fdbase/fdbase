package storage

import (
	"io/fs"
	"regexp"
	"strings"
	"testing"
)

// forbiddenCoreL3Tables lists all Layer 3 business tables that MUST NOT be created or altered
// by Layer 1 core migrations (`server/internal/storage/migrations/*.sql`).
var forbiddenCoreL3Tables = []string{
	// kb (4)
	"space_folders",
	"space_files",
	"space_file_versions",
	"share_links",
	// ragpgvector (1)
	"document_chunks",
	// channels (1)
	"im_channels",
	// conversations (4)
	"conversations",
	"conversation_participants",
	"agent_runs",
	"conversation_messages",
	// tables (8)
	"tables",
	"table_fields",
	"table_views",
	"table_records",
	"table_record_revisions",
	"table_record_links",
	"table_sequences",
	"table_staged_batches",
}

var (
	reCoreDDLTable = regexp.MustCompile(`(?i)\b(?:CREATE\s+TABLE|ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+CONCURRENTLY)?\s+(?:IF\s+NOT\s+EXISTS\s+)?[^\s(]+\s+ON)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\.)?"?([a-z][a-z0-9_]*)"?\b`)
	reCoreFKRef    = regexp.MustCompile(`(?i)\bREFERENCES\s+(?:"?public"?\.)?"?([a-z][a-z0-9_]*)"?\s*\(`)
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
