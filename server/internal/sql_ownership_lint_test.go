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

	// Matches SQL statements containing DML/DDL keywords regardless of trailing whitespace (\n, \t, space).
	reSQLKeyword = regexp.MustCompile(`(?i)\b(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP|REFERENCES|COPY|MERGE|LOCK)\b`)

	// Matches SQL DML/DDL table references in Go string literals (including double-quoted identifiers).
	// Captures optional schema prefix (group 1) and table name (group 2) so system schemas
	// (`information_schema`, `pg_catalog`) are never misclassified as application tables.
	reSQLTableRef = regexp.MustCompile(`(?i)\b(?:from|into|update|join|table|truncate|references|copy|alter\s+table(?:\s+if\s+exists)?|create\s+table(?:\s+if\s+not\s+exists)?|drop\s+table(?:\s+if\s+exists)?)\s+(?:only\s+)?(?:(?:"?([a-z][a-z0-9_]*)"?)\.)?"?([a-z][a-z0-9_]+)"?\b`)

	// Matches mutating DML/DDL table targets (`INSERT INTO`, `UPDATE`, `DELETE FROM`, `TRUNCATE`, `MERGE INTO`, `COPY ... FROM`, `ALTER/DROP/CREATE TABLE`).
	reSQLWriteTableRef = regexp.MustCompile(`(?i)\b(?:insert\s+into|merge\s+into|update|delete\s+from|truncate(?:\s+table)?|alter\s+table(?:\s+if\s+exists)?|drop\s+table(?:\s+if\s+exists)?|create\s+table(?:\s+if\s+not\s+exists)?)\s+(?:only\s+)?(?:(?:"?([a-z][a-z0-9_]*)"?)\.)?"?([a-z][a-z0-9_]+)"?\b`)

	reSQLFromKeyword      = regexp.MustCompile(`(?i)\bFROM\s+`)
	reSQLCommaRelIdent    = regexp.MustCompile(`^\s*(?:(?i:only|lateral)\s+)?(?:(?:"?([a-zA-Z][a-zA-Z0-9_]*)"?)\.)?"?([a-zA-Z][a-zA-Z0-9_]+)"?`)
	reSQLClauseStopWord   = regexp.MustCompile(`^(?i:where|group|order|having|limit|offset|union|intersect|except|window|for|returning|join|left|right|inner|outer|cross|full|natural|on|set|values|into)\b`)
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
	consts := fileStringConsts(f)
	var hits []string
	checkVal := func(pos token.Pos, val string) {
		trimmed := strings.TrimSpace(stripSQLCommentsAndStrings(val))
		if !strings.Contains(strings.ToLower(trimmed), "document_chunks") {
			return
		}
		if reDocumentChunksSQL.MatchString(trimmed) {
			hits = append(hits, fmt.Sprintf("line %d", fset.Position(pos).Line))
		}
	}
	ast.Inspect(f, func(n ast.Node) bool {
		if bin, ok := n.(*ast.BinaryExpr); ok {
			if val, ok := collectStringExpr(bin, consts); ok {
				checkVal(bin.Pos(), val)
				return false
			}
		}
		if lit, ok := n.(*ast.BasicLit); ok && lit.Kind == token.STRING {
			if val, err := strconv.Unquote(lit.Value); err == nil {
				checkVal(lit.Pos(), val)
			}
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

	// Module: workflows (`mod_workflows`)
	"workflows":            "internal/modules/workflows",
	"workflow_runs":        "internal/modules/workflows",
	"workflow_node_runs":   "internal/modules/workflows",
	"workflow_schedules":   "internal/modules/workflows",
	"calendar_holidays":    "internal/modules/workflows",
	"workflow_run_waits":   "internal/modules/workflows",
	"workflow_credentials": "internal/modules/workflows",
	"workflow_plugin_kv":   "internal/modules/workflows",

	// Module: kbconnectors (`kb-connectors`)
	"kb_connector_bindings":  "internal/modules/kbconnectors",
	"kb_connector_documents": "internal/modules/kbconnectors",
	"kb_connector_sync_runs": "internal/modules/kbconnectors",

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

	// Platform: compute, ha, jobs, webhooks (Layer 0/1 infrastructure)
	"compute_nodes":      "internal/platform/compute",
	"cluster_nodes":      "internal/platform/ha",
	"fdbase_jobs":        "internal/platform/jobs",
	"webhook_endpoints":  "internal/platform/webhooks",
	"webhook_deliveries": "internal/platform/webhooks",

	// Module: kb (VFS, enterprise governance, taxonomy, ACL, native FTS, knowledge gaps & living proposals)
	"space_files":         "internal/modules/kb",
	"space_folders":       "internal/modules/kb",
	"space_file_versions": "internal/modules/kb",
	"share_links":         "internal/modules/kb",
	"kb_doc_governance":   "internal/modules/kb",
	"kb_taxonomy_terms":   "internal/modules/kb",
	"kb_file_tags":        "internal/modules/kb",
	"kb_acl_policies":     "internal/modules/kb",
	"kb_acl_entries":      "internal/modules/kb",
	"space_file_fts":      "internal/modules/kb",
	"kb_knowledge_gaps":     "internal/modules/kb",
	"kb_proposals":          "internal/modules/kb",
	"kb_proposal_evidences": "internal/modules/kb",

	// Module: tables
	"tables":                 "internal/modules/tables",
	"table_fields":           "internal/modules/tables",
	"table_views":            "internal/modules/tables",
	"table_records":          "internal/modules/tables",
	"table_record_links":     "internal/modules/tables",
	"table_record_revisions": "internal/modules/tables",
	"table_sequences":        "internal/modules/tables",
	"table_staged_batches":   "internal/modules/tables",
	"table_cell_provenance":  "internal/modules/tables",
	"table_field_deps":       "internal/modules/tables",
	"table_calc_jobs":        "internal/modules/tables",
	"table_public_forms":     "internal/modules/tables",
	"table_search_index":     "internal/modules/tables",
	"table_writeback_outbox": "internal/modules/tables",

	// Core Runtime: Agent Execution Kernel (`internal/runtime/agent`, 0013_agent_runs_core.sql)
	"agent_runs": "internal/runtime/agent",

	// Core: auth, approvals, ops & governance
	"oidc_providers":        "internal/core/auth",
	"auth_challenges":       "internal/core/auth",
	"auth_sessions":         "internal/core/auth",
	"api_tokens":            "internal/core/auth",
	"fitout_business_roles": "internal/core/auth",
	"user_business_roles":   "internal/core/auth",
	"approval_requests":     "internal/core/approvals",
	"audit_logs":            "internal/core/approvals",
	"audit_log_chain_heads": "internal/core/ops",
	"audit_merkle_epochs":   "internal/core/ops",
	"system_restore_fence":  "internal/core/ops",

	// Layer 2 Extension Platform: Three-Layer Fit-Out Overlay, Layer 4 Lifecycle Engine, & Runtime Toggle States
	"fitout_bundles":            "internal/ext/overlay",
	"fitout_tenant_overlays":    "internal/ext/overlay",
	"fitout_releases":           "internal/ext/fitout",
	"fitout_asset_ledger":       "internal/ext/fitout",
	"instance_plugin_states":    "internal/ext/runtime",
	"instance_runtime_settings": "internal/ext/runtime",

	// Core: gateway
	"model_providers":       "internal/core/gateway",
	"model_aliases":         "internal/core/gateway",
	"llm_usage_logs":        "internal/core/gateway",
	"llm_budget_rollups":    "internal/core/gateway",
	"run_token_revocations": "internal/core/gateway",

	// Module: channels
	"im_channels": "internal/modules/channels",

	// Module: ontology
	"ontology_schemas":           "internal/modules/ontology",
	"ontology_deployments":       "internal/modules/ontology",
	"ontology_action_executions": "internal/modules/ontology",
	"ontology_links":             "internal/modules/ontology",

	// Module: connectors
	"connector_sources":              "internal/modules/connectors",
	"connector_projections":          "internal/modules/connectors",
	"connector_sync_runs":            "internal/modules/connectors",
	"connector_writeback_outbox":     "internal/modules/connectors",
	"connector_writeback_echo_cache": "internal/modules/connectors",
	"connector_webhook_deliveries":   "internal/modules/connectors",
	"connector_sync_conflicts":       "internal/modules/connectors",
}

// sharedKernelCoreTables enumerates Layer 1 identity/tenancy/partition tables that are
// intentionally shared across packages (e.g., spaces/users lookups or default partitions)
// and therefore tracked for migration completeness rather than single-package exclusivity.
var sharedKernelCoreTables = map[string]bool{
	"organizations":          true,
	"departments":            true,
	"users":                  true,
	"user_identities":        true,
	"spaces":                 true,
	"space_grants":           true,
	"audit_logs_default":     true,
	"llm_usage_logs_default": true,
}

// crossTableReadAllowlist is a strict shrink-only allowlist of legitimate cross-package SQL
// reads (e.g. core/ops backup/audit/cost-ledger, core/approvals audit, or legacy read bridges).
// NO new cross-module penetration may ever be added here.
var crossTableReadAllowlist = map[string]map[string]bool{
	// core/ops reads ONLY Layer 1 microkernel ledger/auth/gateway/approval tables.
	// Strictly ZERO Layer 3 tables (conversations, im_channels, meetings, workflow_runs, space_files, document_chunks, etc.).
	"internal/core/ops": {
		"approval_requests":  true,
		"audit_logs":         true,
		"llm_usage_logs":     true,
		"llm_budget_rollups": true,
		"model_providers":    true,
		"model_aliases":      true,
		"auth_sessions":      true,
		"api_tokens":         true,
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
	if len(parts) >= 3 && parts[0] == "internal" && (parts[1] == "core" || parts[1] == "modules" || parts[1] == "platform" || parts[1] == "ext" || parts[1] == "api" || parts[1] == "runtime") {
		return strings.Join(parts[:3], "/")
	}
	if len(parts) >= 2 && (parts[0] == "internal" || parts[0] == "cmd") {
		return strings.Join(parts[:2], "/")
	}
	return slashed
}

func extractSQLTableRefsFromCleaned(cleaned string) [][2]string {
	var out [][2]string
	for _, m := range reSQLTableRef.FindAllStringSubmatch(cleaned, -1) {
		out = append(out, [2]string{strings.ToLower(m[1]), strings.ToLower(m[2])})
	}
	// Detect comma-separated FROM relations (`SELECT * FROM spaces s, public.space_files f WHERE ...`).
	for _, loc := range reSQLFromKeyword.FindAllStringIndex(cleaned, -1) {
		rest := cleaned[loc[1]:]
		depth := 0
		for i := 0; i < len(rest); i++ {
			ch := rest[i]
			switch ch {
			case '(':
				depth++
			case ')':
				if depth == 0 {
					i = len(rest)
				} else {
					depth--
				}
			case ';':
				if depth == 0 {
					i = len(rest)
				}
			case ',':
				if depth == 0 {
					if m := reSQLCommaRelIdent.FindStringSubmatch(rest[i+1:]); len(m) == 3 {
						out = append(out, [2]string{strings.ToLower(m[1]), strings.ToLower(m[2])})
					}
				}
			default:
				if depth == 0 && (i == 0 || !isSQLIdentByte(rest[i-1])) && isSQLIdentStart(ch) {
					if reSQLClauseStopWord.MatchString(rest[i:]) {
						i = len(rest)
					}
				}
			}
		}
	}
	return out
}

func isSQLIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isSQLIdentByte(b byte) bool {
	return isSQLIdentStart(b) || (b >= '0' && b <= '9')
}

type sqlFileAnalysis struct {
	domainRefs         map[string][]int
	sharedKernelWrites map[string][]int
	partitionRefs      map[string][]int
}

func analyzeSQLFile(fset *token.FileSet, filePath string, src any) (sqlFileAnalysis, error) {
	f, err := parser.ParseFile(fset, filePath, src, 0)
	if err != nil {
		return sqlFileAnalysis{}, err
	}
	consts := fileStringConsts(f)
	res := sqlFileAnalysis{
		domainRefs:         make(map[string][]int),
		sharedKernelWrites: make(map[string][]int),
		partitionRefs:      make(map[string][]int),
	}
	checkVal := func(pos token.Pos, val string) {
		cleaned := stripSQLCommentsAndStrings(val)
		if !reSQLKeyword.MatchString(cleaned) {
			return
		}
		line := fset.Position(pos).Line
		for _, pair := range extractSQLTableRefsFromCleaned(cleaned) {
			schema, tbl := pair[0], pair[1]
			if schema == "information_schema" || schema == "pg_catalog" {
				continue
			}
			if _, tracked := knownDomainTables[tbl]; tracked {
				res.domainRefs[tbl] = append(res.domainRefs[tbl], line)
			}
			if strings.HasPrefix(tbl, "audit_logs_") || strings.HasPrefix(tbl, "llm_usage_logs_") {
				res.partitionRefs[tbl] = append(res.partitionRefs[tbl], line)
			}
		}
		for _, m := range reSQLWriteTableRef.FindAllStringSubmatch(cleaned, -1) {
			schema := strings.ToLower(m[1])
			if schema == "information_schema" || schema == "pg_catalog" {
				continue
			}
			tbl := strings.ToLower(m[2])
			if sharedKernelCoreTables[tbl] {
				res.sharedKernelWrites[tbl] = append(res.sharedKernelWrites[tbl], line)
			}
		}
	}
	ast.Inspect(f, func(n ast.Node) bool {
		if bin, ok := n.(*ast.BinaryExpr); ok {
			if val, ok := collectStringExpr(bin, consts); ok {
				checkVal(bin.Pos(), val)
				return false
			}
		}
		if lit, ok := n.(*ast.BasicLit); ok && lit.Kind == token.STRING {
			if val, err := strconv.Unquote(lit.Value); err == nil {
				checkVal(lit.Pos(), val)
			}
		}
		return true
	})
	return res, nil
}

func isAllowedPartitionSQLPackage(pkgKey, partTable string) bool {
	if pkgKey == "internal/storage" || pkgKey == "internal/testkernel" || pkgKey == "internal/core/ops" {
		return true
	}
	if strings.HasPrefix(partTable, "audit_logs_") && pkgKey == "internal/core/approvals" {
		return true
	}
	if strings.HasPrefix(partTable, "llm_usage_logs_") && pkgKey == "internal/core/gateway" {
		return true
	}
	return false
}

func extractSQLReferencedTables(fset *token.FileSet, filePath string, src any) (map[string][]int, error) {
	analysis, err := analyzeSQLFile(fset, filePath, src)
	if err != nil {
		return nil, err
	}
	return analysis.domainRefs, nil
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

	for _, forbiddenL3 := range []string{"im_channels", "conversations", "conversation_participants", "conversation_messages"} {
		if crossTableReadAllowlist["internal/core/ops"][forbiddenL3] {
			t.Fatalf(`crossTableReadAllowlist["internal/core/ops"] must not allow Layer 3 table %q`, forbiddenL3)
		}
	}
	for pkgKey, allowed := range crossTableReadAllowlist {
		if strings.HasPrefix(pkgKey, "internal/modules/") && len(allowed) > 0 {
			t.Fatalf("crossTableReadAllowlist[%q] must remain permanently empty (0 cross-brick SQL tables), got %+v", pkgKey, allowed)
		}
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

			pkgKey := packageOwnershipKey(relFile)
			analysis, err := analyzeSQLFile(fset, path, nil)
			if err != nil {
				return fmt.Errorf("parse %s: %w", relFile, err)
			}

			for tbl, lines := range analysis.domainRefs {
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
			if strings.HasPrefix(pkgKey, "internal/modules/") {
				for tbl, lines := range analysis.sharedKernelWrites {
					violations = append(violations, fmt.Sprintf("%s (line %d): Layer 3 module %s must never mutate shared L1 kernel table %q", relFile, lines[0], pkgKey, tbl))
				}
			}
			for partTbl, lines := range analysis.partitionRefs {
				if !isAllowedPartitionSQLPackage(pkgKey, partTbl) {
					violations = append(violations, fmt.Sprintf("%s (line %d): forbidden direct partition SQL against %q in %s", relFile, lines[0], partTbl, pkgKey))
				}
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
	cases := []struct {
		name      string
		relFile   string
		src       string
		wantTable string
	}{
		{
			name:      "update space_files in cloudassets",
			relFile:   "internal/modules/cloudassets/bad.go",
			src:       "package cloudassets\nconst q = `UPDATE space_files SET sync_state = 'synced' WHERE id = $1`",
			wantTable: "space_files",
		},
		{
			name:      "multiline SELECT newline",
			relFile:   "internal/platform/db/launder.go",
			src:       "package db\nconst q = `SELECT\n\tid\nFROM space_files WHERE id = $1`",
			wantTable: "space_files",
		},
		{
			name:      "SELECT tab",
			relFile:   "internal/platform/db/launder_tab.go",
			src:       "package db\nconst q = \"SELECT\\tid FROM workflows\"",
			wantTable: "workflows",
		},
		{
			name:      "double-quoted table identifier",
			relFile:   "internal/platform/db/quoted.go",
			src:       "package db\nconst q = `SELECT id FROM \"space_files\" WHERE id = $1`",
			wantTable: "space_files",
		},
		{
			name:      "schema-qualified double-quoted identifier",
			relFile:   "internal/ext/bridge/quoted.go",
			src:       "package bridge\nconst q = `DELETE FROM \"public\".\"share_links\" WHERE id = $1`",
			wantTable: "share_links",
		},
		{
			name:      "DDL CREATE TABLE and REFERENCES",
			relFile:   "internal/storage/bad_ddl.go",
			src:       "package storage\nconst q = `CREATE TABLE IF NOT EXISTS foo (wid UUID REFERENCES workflows(id))`",
			wantTable: "workflows",
		},
		{
			name:      "DROP TABLE share_links",
			relFile:   "cmd/fdbased/bad.go",
			src:       "package main\nconst q = `DROP TABLE IF EXISTS share_links`",
			wantTable: "share_links",
		},
		{
			name:      "string concatenation evasion SELECT + space_files",
			relFile:   "internal/modules/cloudassets/concat_evasion.go",
			src:       "package cloudassets\nconst q = \"SELECT id \" + \"FROM \" + \"space_files WHERE id = $1\"",
			wantTable: "space_files",
		},
		{
			name:      "parenthesized concatenation evasion into webhook_endpoints",
			relFile:   "internal/modules/devstudio/concat_webhooks.go",
			src:       "package devstudio\nconst q = (\"DELETE \" + \"FROM \") + \"webhook_endpoints WHERE id = $1\"",
			wantTable: "webhook_endpoints",
		},
		{
			name:      "const identifier concatenation evasion",
			relFile:   "internal/modules/kb/const_concat.go",
			src:       "package kb\nconst targetTbl = \"workflow_runs\"\nconst q = \"SELECT * FROM \" + targetTbl",
			wantTable: "workflow_runs",
		},
		{
			name:      "inline SQL block comment evasion",
			relFile:   "internal/modules/tables/comment_evasion.go",
			src:       "package tables\nconst q = `DELETE /* bypass */ FROM /* c2 */ \"public\".\"space_files\" WHERE id = $1`",
			wantTable: "space_files",
		},
		{
			name:      "comma-join FROM evasion",
			relFile:   "internal/modules/collab/comma_join.go",
			src:       "package collab\nconst q = `SELECT s.id FROM spaces s, public.workflows w WHERE w.space_id = s.id`",
			wantTable: "workflows",
		},
		{
			name:      "LOCK TABLE cross-owner evasion",
			relFile:   "internal/modules/gitkb/lock_table.go",
			src:       "package gitkb\nconst q = `LOCK TABLE ONLY approval_requests IN EXCLUSIVE MODE`",
			wantTable: "approval_requests",
		},
		{
			name:      "MERGE INTO cross-owner evasion",
			relFile:   "internal/modules/workflows/merge_into.go",
			src:       "package workflows\nconst q = `MERGE INTO api_tokens t USING (SELECT 1) s ON true WHEN MATCHED THEN DO NOTHING`",
			wantTable: "api_tokens",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			refs, err := extractSQLReferencedTables(fset, tc.relFile, tc.src)
			if err != nil {
				t.Fatalf("parse error: %v", err)
			}
			if len(refs[tc.wantTable]) == 0 {
				t.Fatalf("expected %q table reference to be detected in %s, got %+v", tc.wantTable, tc.relFile, refs)
			}
			pkgKey := packageOwnershipKey(tc.relFile)
			owner := knownDomainTables[tc.wantTable]
			if owner == pkgKey {
				t.Fatalf("expected %s (%s) to NOT own %q", tc.relFile, pkgKey, tc.wantTable)
			}
		})
	}

	// Self-test: Layer 3 modules mutating sharedKernelCoreTables or bypassing audit_logs_* / llm_usage_logs_* partitions must be caught.
	t.Run("shared kernel write and partition bypass detection", func(t *testing.T) {
		a1, err := analyzeSQLFile(fset, "internal/modules/kb/bad_kernel_write.go", "package kb\nconst q = `UPDATE users SET role = 'owner' WHERE id = $1`")
		if err != nil || len(a1.sharedKernelWrites["users"]) == 0 {
			t.Fatalf("expected shared kernel write on users to be detected, got %+v (err=%v)", a1, err)
		}
		a2, err := analyzeSQLFile(fset, "internal/modules/tables/bad_partition.go", "package tables\nconst q = `DELETE FROM audit_logs_default WHERE id = 1`")
		if err != nil || len(a2.partitionRefs["audit_logs_default"]) == 0 {
			t.Fatalf("expected direct partition reference on audit_logs_default to be detected, got %+v (err=%v)", a2, err)
		}
		if isAllowedPartitionSQLPackage("internal/modules/tables", "audit_logs_default") {
			t.Fatalf("internal/modules/tables must never be allowed to touch audit_logs_* partitions")
		}
	})
}

var reSQLFKReference = regexp.MustCompile(`(?i)\bREFERENCES\s+(?:(?:"?[a-z_][a-z0-9_]*"?)\.)?"?([a-z_][a-z0-9_]*)"?\s*\(`)

func findCrossBrickForeignKeysInSQL(relFile, pkgKey, rawSQL string) []string {
	stripped := stripSQLCommentsAndStrings(rawSQL)
	var violations []string
	for _, loc := range reSQLFKReference.FindAllStringSubmatchIndex(stripped, -1) {
		tbl := strings.ToLower(stripped[loc[2]:loc[3]])
		owner := knownDomainTables[tbl]
		if owner != "" && strings.HasPrefix(owner, "internal/modules/") && owner != pkgKey {
			lineNo := 1 + strings.Count(stripped[:loc[0]], "\n")
			violations = append(violations, fmt.Sprintf("%s:%d: cross-brick physical FK REFERENCES %q (owned by %s)", relFile, lineNo, tbl, owner))
		}
	}
	return violations
}

// TestModuleMigrationsZeroCrossBrickForeignKeys scans all Layer 3 module SQL migrations using
// full-file comment/string stripping so multi-line REFERENCES and inline block comments cannot bypass detection.
func TestModuleMigrationsZeroCrossBrickForeignKeys(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}
	modulesRoot := filepath.Join(serverRoot, "internal", "modules")
	var violations []string
	var sqlFiles int

	err = filepath.WalkDir(modulesRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".sql") {
			return nil
		}
		relFile, err := filepath.Rel(serverRoot, path)
		if err != nil {
			return err
		}
		relFile = filepath.ToSlash(relFile)
		if !strings.Contains(relFile, "/migrations/") {
			return nil
		}
		sqlFiles++
		pkgKey := packageOwnershipKey(relFile)
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		violations = append(violations, findCrossBrickForeignKeysInSQL(relFile, pkgKey, string(raw))...)
		return nil
	})
	if err != nil {
		t.Fatalf("walk module migrations: %v", err)
	}
	if sqlFiles == 0 {
		t.Fatalf("expected module migration SQL files under %s, found 0", modulesRoot)
	}
	if len(violations) > 0 {
		sort.Strings(violations)
		t.Fatalf("cross-brick physical FK violations (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}

	// Self-test: multiline REFERENCES and block-comment-split REFERENCES must be caught; comments/strings ignored.
	multilineSQL := `
CREATE TABLE IF NOT EXISTS demo (
	-- REFERENCES workflows(id)
	note TEXT DEFAULT 'REFERENCES space_files(id)',
	wid UUID REFERENCES
		workflows(id),
	fid UUID REFERENCES /* sneak */ "public"."space_files" (id)
);`
	got := findCrossBrickForeignKeysInSQL("internal/modules/collab/migrations/9999_bad.sql", "internal/modules/collab", multilineSQL)
	if len(got) != 2 {
		t.Fatalf("expected 2 multiline/comment-split FK violations, got %d: %v", len(got), got)
	}
}

// TestMigrationsCreateTableCompleteness automatically parses every CREATE TABLE across all
// core and module `migrations/*.sql` files and enforces 100% registration completeness against
// `knownDomainTables` + `sharedKernelCoreTables` (zero unregistered tables, zero stale phantom entries).
func TestMigrationsCreateTableCompleteness(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}

	reCreateTable := regexp.MustCompile(`(?i)\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"?[a-z_][a-z0-9_]*"?)\.)?"?([a-z_][a-z0-9_]*)"?\b`)
	discovered := make(map[string][]string)

	scanDirs := []string{
		filepath.Join(serverRoot, "internal", "storage", "migrations"),
		filepath.Join(serverRoot, "internal", "modules"),
	}
	var sqlFiles int
	for _, root := range scanDirs {
		err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() || !strings.HasSuffix(d.Name(), ".sql") {
				return nil
			}
			relFile, err := filepath.Rel(serverRoot, path)
			if err != nil {
				return err
			}
			relFile = filepath.ToSlash(relFile)
			if !strings.Contains(relFile, "/migrations/") {
				return nil
			}
			sqlFiles++
			raw, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			stripped := stripSQLCommentsAndStrings(string(raw))
			for _, m := range reCreateTable.FindAllStringSubmatch(stripped, -1) {
				tbl := strings.ToLower(m[1])
				discovered[tbl] = append(discovered[tbl], relFile)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk migrations under %s: %v", root, err)
		}
	}
	if sqlFiles == 0 {
		t.Fatalf("expected migration SQL files, found 0")
	}

	var unregistered []string
	for tbl, files := range discovered {
		if _, tracked := knownDomainTables[tbl]; tracked {
			continue
		}
		if sharedKernelCoreTables[tbl] {
			continue
		}
		unregistered = append(unregistered, fmt.Sprintf("%s (created in %s)", tbl, strings.Join(files, ", ")))
	}
	if len(unregistered) > 0 {
		sort.Strings(unregistered)
		t.Fatalf("unregistered CREATE TABLE(s) missing from knownDomainTables / sharedKernelCoreTables (%d):\n  - %s",
			len(unregistered), strings.Join(unregistered, "\n  - "))
	}

	var phantom []string
	for tbl, owner := range knownDomainTables {
		if _, ok := discovered[tbl]; !ok {
			phantom = append(phantom, fmt.Sprintf("%s (owner %s)", tbl, owner))
		}
	}
	if len(phantom) > 0 {
		sort.Strings(phantom)
		t.Fatalf("stale/phantom knownDomainTables entries not created by any migration (%d):\n  - %s",
			len(phantom), strings.Join(phantom, "\n  - "))
	}
}

// TestCoreMigrationsPurityParityWithKnownDomainTables enforces a single source of truth between
// `knownDomainTables` (all `internal/modules/*` Layer 3 tables) and `forbiddenCoreL3Tables` in
// `internal/storage/core_migrations_purity_test.go`, and directly verifies every Layer 1 core
// migration file creates or references ZERO Layer 3 tables.
func TestCoreMigrationsPurityParityWithKnownDomainTables(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}

	// 1. Collect all Layer 3 tables from knownDomainTables SSOT.
	l3Tables := make(map[string]string)
	for tbl, owner := range knownDomainTables {
		if strings.HasPrefix(owner, "internal/modules/") {
			l3Tables[tbl] = owner
		}
	}
	if len(l3Tables) == 0 {
		t.Fatalf("expected non-empty L3 module tables in knownDomainTables")
	}

	// 2. Parse forbiddenCoreL3Tables from internal/storage/core_migrations_purity_test.go via Go AST.
	purityPath := filepath.Join(serverRoot, "internal", "storage", "core_migrations_purity_test.go")
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, purityPath, nil, 0)
	if err != nil {
		t.Fatalf("parse %s: %v", purityPath, err)
	}
	listed := make(map[string]int)
	ast.Inspect(f, func(n ast.Node) bool {
		vs, ok := n.(*ast.ValueSpec)
		if !ok || len(vs.Names) != 1 || vs.Names[0].Name != "forbiddenCoreL3Tables" || len(vs.Values) != 1 {
			return true
		}
		cl, ok := vs.Values[0].(*ast.CompositeLit)
		if !ok {
			return true
		}
		for _, elt := range cl.Elts {
			lit, ok := elt.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				continue
			}
			if val, uErr := strconv.Unquote(lit.Value); uErr == nil {
				listed[strings.ToLower(strings.TrimSpace(val))]++
			}
		}
		return false
	})

	var missing, extra, duplicates []string
	for tbl, owner := range l3Tables {
		if listed[tbl] == 0 {
			missing = append(missing, fmt.Sprintf("%s (%s)", tbl, owner))
		}
	}
	for tbl, count := range listed {
		if count > 1 {
			duplicates = append(duplicates, fmt.Sprintf("%s (x%d)", tbl, count))
		}
		if _, ok := l3Tables[tbl]; !ok {
			extra = append(extra, tbl)
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		t.Fatalf("core_migrations_purity_test.go forbiddenCoreL3Tables is missing %d L3 table(s) from knownDomainTables SSOT:\n  - %s", len(missing), strings.Join(missing, "\n  - "))
	}
	if len(extra) > 0 {
		sort.Strings(extra)
		t.Fatalf("core_migrations_purity_test.go forbiddenCoreL3Tables has %d stale/unknown table(s) not in knownDomainTables L3 SSOT:\n  - %s", len(extra), strings.Join(extra, "\n  - "))
	}
	if len(duplicates) > 0 {
		sort.Strings(duplicates)
		t.Fatalf("core_migrations_purity_test.go forbiddenCoreL3Tables has duplicate entries:\n  - %s", strings.Join(duplicates, "\n  - "))
	}

	// 3. Directly scan internal/storage/migrations/*.sql (full-file, stripping comments & string literals)
	// against the full knownDomainTables L3 SSOT so multi-line DDL/DML/FKs can never slip through.
	coreMigDir := filepath.Join(serverRoot, "internal", "storage", "migrations")
	entries, err := os.ReadDir(coreMigDir)
	if err != nil {
		t.Fatalf("read core migrations dir: %v", err)
	}
	reCoreSQL := regexp.MustCompile(`(?i)\b(?:CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|TRUNCATE(?:\s+TABLE)?|INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+CONCURRENTLY)?(?:\s+IF\s+NOT\s+EXISTS)?(?:\s+[^\s(]+)?\s+ON|REFERENCES)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\.)?"?([a-z][a-z0-9_]*)"?\b`)
	var sqlFiles int
	var violations []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".sql") {
			continue
		}
		sqlFiles++
		raw, err := os.ReadFile(filepath.Join(coreMigDir, e.Name()))
		if err != nil {
			t.Fatalf("read %s: %v", e.Name(), err)
		}
		stripped := stripSQLCommentsAndStrings(string(raw))
		for _, m := range reCoreSQL.FindAllStringSubmatch(stripped, -1) {
			tbl := strings.ToLower(m[1])
			if owner, isL3 := l3Tables[tbl]; isL3 {
				violations = append(violations, fmt.Sprintf("migrations/%s references L3 table %q (%s)", e.Name(), tbl, owner))
			}
		}
	}
	if sqlFiles == 0 {
		t.Fatalf("expected core migration SQL files in %s, found 0", coreMigDir)
	}
	if len(violations) > 0 {
		sort.Strings(violations)
		t.Fatalf("core migrations reference Layer 3 tables (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}
}

func stripSQLCommentsAndStrings(src string) string {
	var b strings.Builder
	b.Grow(len(src))
	n := len(src)
	for i := 0; i < n; {
		if i+1 < n && src[i] == '-' && src[i+1] == '-' {
			for i < n && src[i] != '\n' {
				i++
			}
			continue
		}
		if i+1 < n && src[i] == '/' && src[i+1] == '*' {
			i += 2
			for i+1 < n && !(src[i] == '*' && src[i+1] == '/') {
				if src[i] == '\n' {
					b.WriteByte('\n')
				}
				i++
			}
			if i+1 < n {
				i += 2
			}
			b.WriteByte(' ')
			continue
		}
		if src[i] == '\'' {
			i++
			b.WriteByte(' ')
			for i < n {
				if src[i] == '\'' {
					if i+1 < n && src[i+1] == '\'' {
						i += 2
						continue
					}
					i++
					break
				}
				if src[i] == '\n' {
					b.WriteByte('\n')
				}
				i++
			}
			continue
		}
		b.WriteByte(src[i])
		i++
	}
	return b.String()
}

// fileStringConsts collects file-scoped string constants (including multi-part string constant concatenations)
// so AST SQL linters resolve `"SELECT * FROM " + targetTblConst` expressions deterministically.
func fileStringConsts(f *ast.File) map[string]string {
	rawExprs := make(map[string]ast.Expr)
	for _, decl := range f.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.CONST {
			continue
		}
		for _, spec := range gd.Specs {
			vs, ok := spec.(*ast.ValueSpec)
			if !ok {
				continue
			}
			for i, name := range vs.Names {
				if name != nil && name.Name != "_" && i < len(vs.Values) {
					rawExprs[name.Name] = vs.Values[i]
				}
			}
		}
	}
	resolved := make(map[string]string, len(rawExprs))
	visiting := make(map[string]bool, len(rawExprs))
	var resolve func(name string) (string, bool)
	var eval func(expr ast.Expr) (string, bool)
	eval = func(expr ast.Expr) (string, bool) {
		switch e := expr.(type) {
		case *ast.ParenExpr:
			return eval(e.X)
		case *ast.BasicLit:
			if e.Kind != token.STRING {
				return "", false
			}
			v, err := strconv.Unquote(e.Value)
			return v, err == nil
		case *ast.Ident:
			return resolve(e.Name)
		case *ast.BinaryExpr:
			if e.Op != token.ADD {
				return "", false
			}
			l, lok := eval(e.X)
			r, rok := eval(e.Y)
			if lok && rok {
				return l + r, true
			}
		}
		return "", false
	}
	resolve = func(name string) (string, bool) {
		if v, ok := resolved[name]; ok {
			return v, true
		}
		expr, ok := rawExprs[name]
		if !ok || visiting[name] {
			return "", false
		}
		visiting[name] = true
		v, ok := eval(expr)
		delete(visiting, name)
		if ok {
			resolved[name] = v
		}
		return v, ok
	}
	for name := range rawExprs {
		_, _ = resolve(name)
	}
	return resolved
}

// collectStringExpr flattens constant string concatenation expressions (`"SELECT " + tblConst`).
func collectStringExpr(expr ast.Expr, consts map[string]string) (string, bool) {
	switch e := expr.(type) {
	case *ast.ParenExpr:
		return collectStringExpr(e.X, consts)
	case *ast.BasicLit:
		if e.Kind != token.STRING {
			return "", false
		}
		v, err := strconv.Unquote(e.Value)
		return v, err == nil
	case *ast.Ident:
		if consts != nil {
			if v, ok := consts[e.Name]; ok {
				return v, true
			}
		}
	case *ast.BinaryExpr:
		if e.Op != token.ADD {
			return "", false
		}
		l, lok := collectStringExpr(e.X, consts)
		r, rok := collectStringExpr(e.Y, consts)
		if lok && rok {
			return l + r, true
		}
	}
	return "", false
}

// TestBootstrapZeroDirectDomainSQL enforces that the composition root (`internal/bootstrap/...`,
// recursively across all subdirectories) only wires pools/stores and NEVER executes direct SQL
// statements against domain or core tables.
func TestBootstrapZeroDirectDomainSQL(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}
	bootstrapDir := filepath.Join(serverRoot, "internal", "bootstrap")

	fset := token.NewFileSet()
	var violations []string
	var scanned int
	err = filepath.WalkDir(bootstrapDir, func(path string, d fs.DirEntry, walkErr error) error {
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
		scanned++

		f, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return fmt.Errorf("parse %s: %w", relFile, err)
		}
		consts := fileStringConsts(f)
		checkVal := func(pos token.Pos, val string) {
			cleaned := stripSQLCommentsAndStrings(val)
			if !reSQLKeyword.MatchString(cleaned) {
				return
			}
			line := fset.Position(pos).Line
			for _, pair := range extractSQLTableRefsFromCleaned(cleaned) {
				schema, tbl := pair[0], pair[1]
				if schema == "information_schema" || schema == "pg_catalog" {
					continue
				}
				_, isDomain := knownDomainTables[tbl]
				if isDomain || sharedKernelCoreTables[tbl] || strings.HasPrefix(tbl, "audit_logs_") || strings.HasPrefix(tbl, "llm_usage_logs_") {
					violations = append(violations, fmt.Sprintf("%s:%d executes direct SQL against table %q", relFile, line, tbl))
				}
			}
		}
		ast.Inspect(f, func(n ast.Node) bool {
			if bin, ok := n.(*ast.BinaryExpr); ok {
				if val, ok := collectStringExpr(bin, consts); ok {
					checkVal(bin.Pos(), val)
					return false
				}
			}
			if lit, ok := n.(*ast.BasicLit); ok && lit.Kind == token.STRING {
				if val, err := strconv.Unquote(lit.Value); err == nil {
					checkVal(lit.Pos(), val)
				}
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("walk internal/bootstrap: %v", err)
	}
	if scanned == 0 {
		t.Fatalf("expected non-test Go files in %s, found 0", bootstrapDir)
	}
	if len(violations) > 0 {
		sort.Strings(violations)
		t.Fatalf("internal/bootstrap direct SQL violations (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}
}

var reModTablesSchemaRef = regexp.MustCompile(`(?i)\b(mod_tables_data|mod_tables_views)\b`)

func fileContainsModTablesSchemaRef(fset *token.FileSet, filePath string, src any) ([]string, error) {
	f, err := parser.ParseFile(fset, filePath, src, 0)
	if err != nil {
		return nil, err
	}
	consts := fileStringConsts(f)
	var hits []string
	checkVal := func(pos token.Pos, val string) {
		if m := reModTablesSchemaRef.FindStringSubmatch(stripSQLCommentsAndStrings(val)); len(m) > 1 {
			hits = append(hits, fmt.Sprintf("line %d (%s)", fset.Position(pos).Line, strings.ToLower(m[1])))
		}
	}
	ast.Inspect(f, func(n ast.Node) bool {
		if bin, ok := n.(*ast.BinaryExpr); ok {
			if val, ok := collectStringExpr(bin, consts); ok {
				checkVal(bin.Pos(), val)
				return false
			}
		}
		if lit, ok := n.(*ast.BasicLit); ok && lit.Kind == token.STRING {
			if val, err := strconv.Unquote(lit.Value); err == nil {
				checkVal(lit.Pos(), val)
			}
		}
		return true
	})
	return hits, nil
}

// TestModTablesSchemasOwnershipRatchet enforces that the dedicated dynamic physical-table schema
// (`mod_tables_data`) and opt-in readonly view schema (`mod_tables_views`) may ONLY be accessed
// by `internal/modules/tables`.
func TestModTablesSchemasOwnershipRatchet(t *testing.T) {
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

			if strings.HasPrefix(relFile, "internal/modules/tables/") {
				return nil
			}

			hits, err := fileContainsModTablesSchemaRef(fset, path, nil)
			if err != nil {
				return fmt.Errorf("parse %s: %w", relFile, err)
			}
			if len(hits) > 0 {
				violations = append(violations, fmt.Sprintf("%s (%s): forbidden mod_tables_data/mod_tables_views reference outside internal/modules/tables/", relFile, strings.Join(hits, ", ")))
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
		t.Fatalf("mod_tables schema ownership violations (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}

	// Self-test: cross-package references to mod_tables_data or mod_tables_views must be caught.
	badCases := []string{
		"package ops\nconst q = `SELECT * FROM mod_tables_data.t_abc123`",
		"package api\nconst q = \"SELECT * FROM \" + \"mod_tables_views.v_sales\"",
	}
	for i, src := range badCases {
		hits, err := fileContainsModTablesSchemaRef(fset, fmt.Sprintf("bad_schema_%d.go", i), src)
		if err != nil {
			t.Fatalf("self-test case %d parse error: %v", i, err)
		}
		if len(hits) == 0 {
			t.Fatalf("self-test case %d expected schema ownership hit, got none", i)
		}
	}
}
