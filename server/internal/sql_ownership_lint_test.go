package internal_test

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// documentChunksSQLBaseline is permanently locked at ZERO files!
// Only the designated optional RAG plugin (`internal/modules/ragpgvector/`) is permitted
// to own and execute SQL referencing `document_chunks`.
var documentChunksSQLBaseline = map[string]bool{}

var (
	// Matches SQL statements referencing document_chunks (FROM/INTO/UPDATE/JOIN/TABLE/TRUNCATE/DELETE/ALTER/INDEX)
	// as well as bare table-name literals ("document_chunks").
	reDocumentChunksSQL = regexp.MustCompile(`(?i)(?:^document_chunks$|\b(?:from|into|update|join|table|truncate|alter|reindex|on)\s+(?:[a-z0-9_]+\.)?document_chunks\b)`)

	// Matches SQL DML/DDL table references in Go string literals.
	reSQLTableRef = regexp.MustCompile(`(?i)\b(?:from|into|update|join|table|truncate|alter\s+table)\s+(?:only\s+)?(?:public\.)?([a-z][a-z0-9_]+)\b`)
)

func isDesignatedRAGOwner(relFile string) bool {
	slashed := filepath.ToSlash(relFile)
	return strings.HasPrefix(slashed, "internal/modules/ragpgvector/") ||
		strings.HasPrefix(slashed, "internal/modules/rag_pgvector/") ||
		strings.HasPrefix(slashed, "internal/plugins/ext_rag_pgvector/") ||
		strings.HasPrefix(slashed, "internal/ext/rag_pgvector/")
}

func fileContainsDocumentChunksSQL(fset *token.FileSet, filePath string, src any) ([]string, error) {
	f, err := parser.ParseFile(fset, filePath, src, 0)
	if err != nil {
		return nil, err
	}
	var hits []string
	ast.Inspect(f, func(n ast.Node) bool {
		lit, ok := n.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return true
		}
		val, err := strconv.Unquote(lit.Value)
		if err != nil {
			return true
		}
		trimmed := strings.TrimSpace(val)
		if !strings.Contains(strings.ToLower(trimmed), "document_chunks") {
			return true
		}
		if reDocumentChunksSQL.MatchString(trimmed) {
			pos := fset.Position(lit.Pos())
			hits = append(hits, fmt.Sprintf("line %d", pos.Line))
		}
		return true
	})
	return hits, nil
}

// knownDomainTables enumerates all FDBase application tables mapped to their canonical owner
// so future physical schema separation (`mod_<slug>`) has an enforced, auditable contract.
var knownDomainTables = map[string]string{
	// RAG plugin (`ext-rag-pgvector`)
	"document_chunks": "internal/modules/ragpgvector",

	// Module: gitkb (`mod_git_kb`)
	"git_repositories": "internal/modules/gitkb",
	"git_sync_runs":    "internal/modules/gitkb",
	"git_issues":       "internal/modules/gitkb",

	// Module: meetings (`mod_meetings`)
	"meetings":            "internal/modules/meetings",
	"meeting_rules":       "internal/modules/meetings",
	"meeting_attachments": "internal/modules/meetings",
	"action_items":        "internal/modules/meetings",

	// Module: workflows (`mod_workflows`)
	"workflows":          "internal/modules/workflows",
	"workflow_runs":      "internal/modules/workflows",
	"workflow_node_runs": "internal/modules/workflows",
	"workflow_schedules": "internal/modules/workflows",
	"calendar_holidays":  "internal/modules/workflows",

	// Module: projects (`mod_projects`)
	"projects":        "internal/modules/projects",
	"project_members": "internal/modules/projects",
	"project_links":   "internal/modules/projects",
	"project_memory":  "internal/modules/projects",

	// Module: cloudassets (`mod_cloud_assets`)
	"asset_stores":          "internal/modules/cloudassets",
	"asset_store_sync_runs": "internal/modules/cloudassets",

	// Module: collab (`mod_collab`)
	"comments":          "internal/modules/collab",
	"space_file_links":  "internal/modules/collab",
	"dashboard_widgets": "internal/modules/collab",

	// Module: devstudio (`mod_dev_studio`)
	"skills":                 "internal/modules/devstudio",
	"apps":                   "internal/modules/devstudio",
	"mcp_servers":            "internal/modules/devstudio",
	"dev_works":              "internal/modules/devstudio",
	"external_db_connectors": "internal/modules/devstudio",

	// Platform: compute (Layer 1 heterogeneous compute node pool)
	"compute_nodes": "internal/platform/compute",

	// Module: agentrooms (`mod_agent_rooms`)
	"agent_profiles": "internal/modules/agentrooms",

	// Module: kb (VFS & optional refinery)
	"space_files":         "internal/modules/kb",
	"space_folders":       "internal/modules/kb",
	"space_file_versions": "internal/modules/kb",

	// Module: tables
	"tables":                 "internal/modules/tables",
	"table_fields":           "internal/modules/tables",
	"table_views":            "internal/modules/tables",
	"table_records":          "internal/modules/tables",
	"table_record_links":     "internal/modules/tables",
	"table_record_revisions": "internal/modules/tables",
	"table_sequences":        "internal/modules/tables",
	"table_staged_batches":   "internal/modules/tables",

	// Module: conversations
	"conversations":             "internal/modules/conversations",
	"conversation_participants": "internal/modules/conversations",
	"conversation_messages":     "internal/modules/conversations",
	"agent_runs":                "internal/modules/conversations",

	// Core: approvals & governance
	"approval_requests": "internal/core/approvals",
	"audit_logs":        "internal/core/approvals",

	// Core: gateway
	"model_providers":       "internal/core/gateway",
	"model_aliases":         "internal/core/gateway",
	"llm_usage_logs":        "internal/core/gateway",
	"run_token_revocations": "internal/core/gateway",

	// Module: channels
	"im_channels": "internal/modules/channels",
}

// crossTableReadAllowlist is a strict shrink-only allowlist of legitimate cross-package SQL
// reads (e.g. core/ops backup/audit/cost-ledger, core/approvals audit, or legacy read bridges).
// NO new cross-module penetration may ever be added here.
var crossTableReadAllowlist = map[string]map[string]bool{
	// core/ops reads microkernel ledger/auth/gateway/channel tables for cost ledger, backup & support bundle.
	// Strictly FORBIDDEN: meetings, workflow_runs, space_files, document_chunks, projects, git_*, asset_*.
	"internal/core/ops": {
		"approval_requests":         true,
		"audit_logs":                true,
		"llm_usage_logs":            true,
		"model_providers":           true,
		"model_aliases":             true,
		"im_channels":               true,
		"conversations":             true,
		"conversation_participants": true,
		"conversation_messages":     true,
	},
	// agentrooms orchestrates multi-agent rooms over core conversations tables.
	"internal/modules/agentrooms": {
		"conversations":             true,
		"conversation_participants": true,
		"conversation_messages":     true,
	},
	// projects read-only Context Pack joins linked space files, conversations, and approvals.
	"internal/modules/projects": {
		"space_files":       true,
		"conversations":     true,
		"approval_requests": true,
	},
	// internal/storage is permanently locked at ZERO Layer 3 business tables (all space file
	// lookups and space-in-use/delete hooks are registered dynamically via storage hooks).
	"internal/storage": {},
}

// perFileForbiddenTables enforces strict file-level invariants on sensitive decoupled boundaries.
var perFileForbiddenTables = map[string]map[string]bool{
	"internal/core/ops/dashboard.go": {
		"meetings":        true,
		"workflow_runs":   true,
		"space_files":     true,
		"document_chunks": true,
	},
	"internal/core/approvals/service.go": {
		"meetings":        true,
		"workflow_runs":   true,
		"space_files":     true,
		"document_chunks": true,
	},
	"internal/storage/spaces_ext.go": {
		"document_chunks": true,
		"table_records":   true,
		"table_fields":    true,
		"workflow_runs":   true,
	},
}

func packageOwnershipKey(relFile string) string {
	slashed := filepath.ToSlash(relFile)
	parts := strings.Split(slashed, "/")
	if len(parts) >= 3 && parts[0] == "internal" && (parts[1] == "core" || parts[1] == "modules" || parts[1] == "platform") {
		return strings.Join(parts[:3], "/")
	}
	if len(parts) >= 2 && parts[0] == "internal" {
		return strings.Join(parts[:2], "/")
	}
	return slashed
}

func extractSQLReferencedTables(fset *token.FileSet, filePath string, src any) (map[string][]int, error) {
	f, err := parser.ParseFile(fset, filePath, src, 0)
	if err != nil {
		return nil, err
	}
	refs := make(map[string][]int)
	ast.Inspect(f, func(n ast.Node) bool {
		lit, ok := n.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return true
		}
		val, err := strconv.Unquote(lit.Value)
		if err != nil {
			return true
		}
		upper := strings.ToUpper(val)
		if !strings.Contains(upper, "SELECT ") &&
			!strings.Contains(upper, "INSERT ") &&
			!strings.Contains(upper, "UPDATE ") &&
			!strings.Contains(upper, "DELETE ") &&
			!strings.Contains(upper, "ALTER TABLE") &&
			!strings.Contains(upper, "TRUNCATE ") {
			return true
		}
		line := fset.Position(lit.Pos()).Line
		for _, m := range reSQLTableRef.FindAllStringSubmatch(val, -1) {
			tbl := strings.ToLower(m[1])
			if _, tracked := knownDomainTables[tbl]; tracked {
				refs[tbl] = append(refs[tbl], line)
			}
		}
		return true
	})
	return refs, nil
}

// TestDocumentChunksSQLOwnershipRatchet enforces the permanent SQL table-ownership ratchet:
// ZERO non-test Go files outside the designated RAG plugin (`internal/modules/ragpgvector/`)
// may contain SQL queries or table references touching `document_chunks`.
func TestDocumentChunksSQLOwnershipRatchet(t *testing.T) {
	if len(documentChunksSQLBaseline) != 0 {
		t.Fatalf("documentChunksSQLBaseline must remain permanently empty (0 files), got %d", len(documentChunksSQLBaseline))
	}

	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}

	scanRoots := []string{
		filepath.Join(serverRoot, "internal"),
		filepath.Join(serverRoot, "pkg"),
		filepath.Join(serverRoot, "cmd"),
	}

	fset := token.NewFileSet()
	var violations []string
	var filesScanned int

	for _, root := range scanRoots {
		if _, err := os.Stat(root); os.IsNotExist(err) {
			continue
		}
		err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if strings.HasPrefix(d.Name(), ".") || d.Name() == "testdata" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
				return nil
			}

			relFile, err := filepath.Rel(serverRoot, path)
			if err != nil {
				return err
			}
			relFile = filepath.ToSlash(relFile)
			filesScanned++

			if isDesignatedRAGOwner(relFile) {
				return nil
			}

			hits, err := fileContainsDocumentChunksSQL(fset, path, nil)
			if err != nil {
				return fmt.Errorf("parse %s: %w", relFile, err)
			}
			if len(hits) > 0 && !documentChunksSQLBaseline[relFile] {
				violations = append(violations, fmt.Sprintf("%s (%s): forbidden document_chunks SQL outside internal/modules/ragpgvector/", relFile, strings.Join(hits, ", ")))
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", root, err)
		}
	}

	if filesScanned == 0 {
		t.Fatalf("expected to scan Go source files under %s, scanned 0", serverRoot)
	}
	if len(violations) > 0 {
		sort.Strings(violations)
		t.Fatalf("SQL ownership ratchet violations (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}
}

// TestModuleSQLTableOwnershipRatchet enforces per-module and microkernel PG table ownership
// across internal/core/*, internal/modules/*, and internal/storage/* with zero regressions.
func TestModuleSQLTableOwnershipRatchet(t *testing.T) {
	if len(crossTableReadAllowlist["internal/storage"]) != 0 {
		t.Fatalf(`crossTableReadAllowlist["internal/storage"] must remain permanently empty (0 Layer 3 tables), got %d`, len(crossTableReadAllowlist["internal/storage"]))
	}
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}

	scanRoots := []string{
		filepath.Join(serverRoot, "internal", "core"),
		filepath.Join(serverRoot, "internal", "modules"),
		filepath.Join(serverRoot, "internal", "storage"),
	}

	fset := token.NewFileSet()
	var violations []string
	var filesScanned int

	for _, root := range scanRoots {
		if _, err := os.Stat(root); os.IsNotExist(err) {
			continue
		}
		err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if strings.HasPrefix(d.Name(), ".") || d.Name() == "testdata" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
				return nil
			}

			relFile, err := filepath.Rel(serverRoot, path)
			if err != nil {
				return err
			}
			relFile = filepath.ToSlash(relFile)
			filesScanned++

			pkgKey := packageOwnershipKey(relFile)
			refs, err := extractSQLReferencedTables(fset, path, nil)
			if err != nil {
				return fmt.Errorf("parse %s: %w", relFile, err)
			}

			for tbl, lines := range refs {
				if perFileForbiddenTables[relFile][tbl] {
					violations = append(violations, fmt.Sprintf("%s (line %d): explicitly forbidden table %q", relFile, lines[0], tbl))
					continue
				}
				owner := knownDomainTables[tbl]
				if owner == "" || owner == pkgKey {
					continue
				}
				if crossTableReadAllowlist[pkgKey][tbl] {
					continue
				}
				violations = append(violations, fmt.Sprintf("%s (line %d): cross-owner SQL penetration into %q (owned by %s)", relFile, lines[0], tbl, owner))
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", root, err)
		}
	}

	if filesScanned == 0 {
		t.Fatalf("expected to scan Go source files under %s, scanned 0", serverRoot)
	}
	if len(violations) > 0 {
		sort.Strings(violations)
		t.Fatalf("module SQL table ownership violations (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}
}

func TestDocumentChunksRatchetDetectsSQLAndIgnoresComments(t *testing.T) {
	fset := token.NewFileSet()

	sqlCases := []string{
		"package p\nconst q = `SELECT id FROM document_chunks WHERE space_id = $1`",
		"package p\nconst q = `INSERT INTO document_chunks (id) VALUES ($1)`",
		"package p\nconst q = `UPDATE document_chunks SET content = $1`",
		"package p\nconst q = `DELETE FROM public.document_chunks WHERE id = $1`",
		"package p\nconst q = `SELECT * FROM rrf JOIN document_chunks c ON c.id = rrf.id`",
		"package p\nconst tbl = \"document_chunks\"",
	}
	for i, src := range sqlCases {
		hits, err := fileContainsDocumentChunksSQL(fset, fmt.Sprintf("bad_%d.go", i), src)
		if err != nil {
			t.Fatalf("case %d parse error: %v", i, err)
		}
		if len(hits) == 0 {
			t.Fatalf("case %d expected document_chunks SQL hit, got none: %s", i, src)
		}
	}

	benignCases := []string{
		"package p\n// Deprecated: legacy document_chunks comment only\nconst q = `SELECT id FROM spaces`",
		"package p\nconst doc = \"legacy document_chunks architecture deprecated\"",
	}
	for i, src := range benignCases {
		hits, err := fileContainsDocumentChunksSQL(fset, fmt.Sprintf("ok_%d.go", i), src)
		if err != nil {
			t.Fatalf("benign case %d parse error: %v", i, err)
		}
		if len(hits) > 0 {
			t.Fatalf("benign case %d unexpectedly matched: %v", i, hits)
		}
	}
}

func TestModuleSQLTableOwnershipRatchetDetectsCrossOwnerSQL(t *testing.T) {
	fset := token.NewFileSet()
	src := "package cloudassets\nconst q = `UPDATE space_files SET sync_state = 'synced' WHERE id = $1`"
	refs, err := extractSQLReferencedTables(fset, "bad_cloudassets.go", src)
	if err != nil {
		t.Fatalf("parse error: %v", err)
	}
	if len(refs["space_files"]) == 0 {
		t.Fatalf("expected space_files table reference to be detected, got %+v", refs)
	}
}
