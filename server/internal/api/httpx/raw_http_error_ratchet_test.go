package httpx_test

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// findRawHTTPErrorCalls inspects a parsed Go file and returns line-numbered violations
// for any call to net/http.Error (including aliased imports of "net/http").
func findRawHTTPErrorCalls(fset *token.FileSet, relFile string, f *ast.File) []string {
	httpAliases := make(map[string]bool)
	for _, imp := range f.Imports {
		impPath, err := strconv.Unquote(imp.Path.Value)
		if err != nil || impPath != "net/http" {
			continue
		}
		if imp.Name != nil {
			if imp.Name.Name != "_" && imp.Name.Name != "." {
				httpAliases[imp.Name.Name] = true
			}
		} else {
			httpAliases["http"] = true
		}
	}
	if len(httpAliases) == 0 {
		return nil
	}

	var violations []string
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel == nil || sel.Sel.Name != "Error" {
			return true
		}
		ident, ok := sel.X.(*ast.Ident)
		if !ok || !httpAliases[ident.Name] {
			return true
		}
		pos := fset.Position(call.Pos())
		violations = append(violations, fmt.Sprintf("%s:%d: forbidden bare %s.Error(...) call; use httpx.WriteRawErr / httpx.WriteJSONStatusError / httpx.WriteCodedStatusError", relFile, pos.Line, ident.Name))
		return true
	})
	return violations
}

// TestNoBareHTTPErrorInAPIAndServer enforces zero bare net/http.Error(...) calls across all
// non-test Go source files under server/internal/api/** and server/internal/server/** so raw
// routes never degrade to unstructured text/plain errors.
func TestNoBareHTTPErrorInAPIAndServer(t *testing.T) {
	serverRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}

	scanRoots := []string{
		filepath.Join(serverRoot, "internal", "api"),
		filepath.Join(serverRoot, "internal", "server"),
	}

	fset := token.NewFileSet()
	var violations []string
	var filesScanned int

	for _, root := range scanRoots {
		if _, err := os.Stat(root); os.IsNotExist(err) {
			t.Fatalf("expected scan root %s to exist", root)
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
			f, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				return fmt.Errorf("parse %s: %w", relFile, err)
			}
			filesScanned++
			violations = append(violations, findRawHTTPErrorCalls(fset, filepath.ToSlash(relFile), f)...)
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", root, err)
		}
	}

	if filesScanned == 0 {
		t.Fatalf("expected to scan non-test Go files under internal/api and internal/server, scanned 0")
	}
	if len(violations) > 0 {
		t.Fatalf("bare net/http.Error calls detected (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}

	// Self-tests: verify standard and aliased net/http.Error calls are caught while httpx helpers pass.
	t.Run("self_test_catches_standard_and_aliased_http_error", func(t *testing.T) {
		badStd := `package sample
import "net/http"
func h(w http.ResponseWriter) { http.Error(w, "boom", http.StatusBadRequest) }
`
		badAlias := `package sample
import nethttp "net/http"
func h(w nethttp.ResponseWriter) { nethttp.Error(w, "boom", nethttp.StatusInternalServerError) }
`
		goodSrc := `package sample
import (
	"net/http"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
)
func h(w http.ResponseWriter) { httpx.WriteJSONStatusError(w, http.StatusBadRequest, "bad") }
`
		tfset := token.NewFileSet()
		f1, err := parser.ParseFile(tfset, "bad_std.go", badStd, 0)
		if err != nil {
			t.Fatalf("parse badStd: %v", err)
		}
		if got := findRawHTTPErrorCalls(tfset, "bad_std.go", f1); len(got) != 1 {
			t.Fatalf("expected 1 violation for badStd, got %v", got)
		}
		f2, err := parser.ParseFile(tfset, "bad_alias.go", badAlias, 0)
		if err != nil {
			t.Fatalf("parse badAlias: %v", err)
		}
		if got := findRawHTTPErrorCalls(tfset, "bad_alias.go", f2); len(got) != 1 {
			t.Fatalf("expected 1 violation for badAlias, got %v", got)
		}
		f3, err := parser.ParseFile(tfset, "good.go", goodSrc, 0)
		if err != nil {
			t.Fatalf("parse goodSrc: %v", err)
		}
		if got := findRawHTTPErrorCalls(tfset, "good.go", f3); len(got) != 0 {
			t.Fatalf("expected 0 violations for goodSrc, got %v", got)
		}
	})
}

// findLegacyUncodedErrorMapperCalls inspects a parsed Go file for calls to legacy uncoded
// httpx.RegisterErrorMapper(...).
func findLegacyUncodedErrorMapperCalls(fset *token.FileSet, relFile string, f *ast.File) []string {
	var violations []string
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel == nil || sel.Sel.Name != "RegisterErrorMapper" {
			return true
		}
		pos := fset.Position(call.Pos())
		violations = append(violations, fmt.Sprintf("%s:%d: use httpx.RegisterCodedErrorMapper instead of legacy uncoded RegisterErrorMapper", relFile, pos.Line))
		return true
	})
	return violations
}

// TestNoLegacyUncodedRegisterErrorMapperInAPI enforces that all API packages under
// server/internal/api/** use httpx.RegisterCodedErrorMapper instead of legacy uncoded
// httpx.RegisterErrorMapper so every module error exposes a stable machine error code.
func TestNoLegacyUncodedRegisterErrorMapperInAPI(t *testing.T) {
	serverRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}
	apiRoot := filepath.Join(serverRoot, "internal", "api")
	fset := token.NewFileSet()
	var violations []string
	var filesScanned int

	err = filepath.WalkDir(apiRoot, func(path string, d fs.DirEntry, walkErr error) error {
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
		if filepath.ToSlash(relFile) == "internal/api/httpx/errors.go" {
			return nil
		}
		f, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return fmt.Errorf("parse %s: %w", relFile, err)
		}
		filesScanned++
		violations = append(violations, findLegacyUncodedErrorMapperCalls(fset, filepath.ToSlash(relFile), f)...)
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", apiRoot, err)
	}
	if filesScanned == 0 {
		t.Fatalf("expected non-test Go files under %s, scanned 0", apiRoot)
	}
	if len(violations) > 0 {
		t.Fatalf("legacy uncoded RegisterErrorMapper calls detected (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}

	t.Run("self_test_catches_legacy_register_error_mapper", func(t *testing.T) {
		badSrc := `package sample
import "github.com/fdbase/fdbase/server/internal/api/httpx"
func init() { httpx.RegisterErrorMapper(func(error) int { return 0 }) }
`
		goodSrc := `package sample
import "github.com/fdbase/fdbase/server/internal/api/httpx"
func init() { httpx.RegisterCodedErrorMapper(func(error) (int, string) { return 0, "" }) }
`
		tfset := token.NewFileSet()
		fBad, err := parser.ParseFile(tfset, "bad.go", badSrc, 0)
		if err != nil {
			t.Fatalf("parse badSrc: %v", err)
		}
		if got := findLegacyUncodedErrorMapperCalls(tfset, "bad.go", fBad); len(got) != 1 {
			t.Fatalf("expected 1 violation for badSrc, got %v", got)
		}
		fGood, err := parser.ParseFile(tfset, "good.go", goodSrc, 0)
		if err != nil {
			t.Fatalf("parse goodSrc: %v", err)
		}
		if got := findLegacyUncodedErrorMapperCalls(tfset, "good.go", fGood); len(got) != 0 {
			t.Fatalf("expected 0 violations for goodSrc, got %v", got)
		}
	})
}
