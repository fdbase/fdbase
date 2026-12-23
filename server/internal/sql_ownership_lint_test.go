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

// documentChunksSQLBaseline is a strict shrink-only ratchet of legacy non-test Go files
// that currently contain SQL references to `document_chunks`.
//
// Rules:
//   - NO new file may ever be added to this baseline.
//   - As Stage 2 extracts each module to native tools / optional ext-rag-pgvector,
//     delete files from this baseline until it reaches 0.
//   - Only the dedicated vector RAG plugin package (`ext_rag_pgvector` / `rag_pgvector`)
//     is permanently permitted to own `document_chunks` / `rag_chunks` SQL.
var documentChunksSQLBaseline = map[string]bool{
	"internal/core/kb/refinery.go":             true,
	"internal/core/kb/search.go":               true,
	"internal/core/kb/tree.go":                 true,
	"internal/core/kb/vfs_service.go":          true,
	"internal/core/tables/ai_extract.go":       true,
	"internal/modules/agentrooms/inbox_import.go": true,
	"internal/modules/gitkb/indexer.go":        true,
	"internal/modules/gitkb/service.go":        true,
	"internal/modules/meetings/ingest.go":      true,
	"internal/modules/meetings/service.go":     true,
	"internal/modules/meetings/service_v2.go":  true,
	"internal/modules/projects/context_pack.go": true,
	"internal/modules/workflows/engine.go":     true,
	"internal/platform/db/sqlkit.go":           true,
	"internal/storage/spaces_ext.go":           true,
}

var (
	// Matches SQL statements referencing document_chunks (FROM/INTO/UPDATE/JOIN/TABLE/TRUNCATE/DELETE/ALTER/INDEX)
	// as well as bare table-name literals ("document_chunks").
	reDocumentChunksSQL = regexp.MustCompile(`(?i)(?:^document_chunks$|\b(?:from|into|update|join|table|truncate|alter|reindex|on)\s+(?:[a-z0-9_]+\.)?document_chunks\b)`)
)

func isDesignatedRAGOwner(relFile string) bool {
	slashed := filepath.ToSlash(relFile)
	return strings.HasPrefix(slashed, "internal/modules/rag_pgvector/") ||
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

// TestDocumentChunksSQLOwnershipRatchet enforces the SQL table-ownership ratchet:
// no new non-test Go file outside the designated RAG plugin may introduce SQL queries
// or table references touching `document_chunks`.
func TestDocumentChunksSQLOwnershipRatchet(t *testing.T) {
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
				violations = append(violations, fmt.Sprintf("%s (%s): forbidden new document_chunks SQL reference outside RAG owner / legacy baseline", relFile, strings.Join(hits, ", ")))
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
