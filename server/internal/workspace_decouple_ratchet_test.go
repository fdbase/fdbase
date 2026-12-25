package internal_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose/aiwiring"
)

// checkWorkspaceDecoupleImportViolation enforces ADR-0006 P2/P4 compile-time decoupling invariants:
//   - internal/compose/aiwiring must NEVER import internal/modules/{projects,meetings,agentrooms}.
//   - internal/compose/workflowexec must NEVER import internal/modules/{agentrooms,channels}.
//   - internal/bootstrap/daemon.go must NEVER import internal/modules/channels.
func checkWorkspaceDecoupleImportViolation(srcPkg, relFile, importPath string) string {
	srcPkg = filepath.ToSlash(strings.Trim(srcPkg, "/"))
	relFile = filepath.ToSlash(strings.Trim(relFile, "/"))
	if !strings.HasPrefix(importPath, modulePrefix) {
		return ""
	}
	relImport := strings.TrimPrefix(importPath, modulePrefix)

	if srcPkg == "internal/compose/aiwiring" || strings.HasPrefix(srcPkg, "internal/compose/aiwiring/") {
		for _, forbidden := range []string{
			"internal/modules/projects",
			"internal/modules/meetings",
			"internal/modules/agentrooms",
			"internal/modules/conversations",
		} {
			if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
				return "ADR-0006 P2 ratchet: compose/aiwiring must not directly import " + forbidden + " (use internal/ext/contracts + Cordis Container)"
			}
		}
	}

	if srcPkg == "internal/compose/workflowexec" || strings.HasPrefix(srcPkg, "internal/compose/workflowexec/") {
		for _, forbidden := range []string{
			"internal/modules/agentrooms",
			"internal/modules/channels",
			"internal/modules/conversations",
		} {
			if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
				return "ADR-0006 P4 ratchet: compose/workflowexec must not directly import " + forbidden + " (use internal/ext/contracts + runtime/agent)"
			}
		}
	}

	if relFile == "internal/bootstrap/daemon.go" {
		for _, forbidden := range []string{
			"internal/modules/channels",
			"internal/modules/conversations",
		} {
			if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
				return "ADR-0006 P4 ratchet: bootstrap/daemon.go must not directly import " + forbidden
			}
		}
	}

	if relFile == "internal/bootstrap/slices_foundation.go" {
		for _, forbidden := range []string{
			"internal/modules/conversations",
			"internal/api/projects",
		} {
			if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
				return "ADR-0006 ratchet: bootstrap/slices_foundation.go must not directly import " + forbidden
			}
		}
	}

	return ""
}

// TestWorkspaceDecoupleRatchet permanently locks ADR-0006 P2 and P4 decoupling boundaries using
// Go AST scanning and reflection so optional workspace modules can never re-couple into
// compose/aiwiring, compose/workflowexec, bootstrap/daemon.go, sliceCollab, or sliceCloudAssets.
func TestWorkspaceDecoupleRatchet(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}

	scanDirs := []string{
		filepath.Join(serverRoot, "internal", "compose", "aiwiring"),
		filepath.Join(serverRoot, "internal", "compose", "workflowexec"),
		filepath.Join(serverRoot, "internal", "bootstrap"),
	}

	fset := token.NewFileSet()
	var violations []string
	var scanned int

	for _, dir := range scanDirs {
		err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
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
			relPkg := filepath.ToSlash(filepath.Dir(relFile))

			f, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
			if err != nil {
				return err
			}
			scanned++
			for _, imp := range f.Imports {
				impPath, err := strconv.Unquote(imp.Path.Value)
				if err != nil {
					return err
				}
				if reason := checkWorkspaceDecoupleImportViolation(relPkg, relFile, impPath); reason != "" {
					violations = append(violations, relFile+" imports "+impPath+": "+reason)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", dir, err)
		}
	}

	if scanned == 0 {
		t.Fatalf("expected to scan Go source files, scanned 0")
	}
	if len(violations) > 0 {
		t.Fatalf("workspace decouple AST ratchet violations (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}

	// Verify aiwiring.Deps carries zero optional workspace module pointers.
	depsType := reflect.TypeOf(aiwiring.Deps{})
	for i := 0; i < depsType.NumField(); i++ {
		f := depsType.Field(i)
		ft := f.Type
		for ft.Kind() == reflect.Ptr || ft.Kind() == reflect.Slice || ft.Kind() == reflect.Map {
			ft = ft.Elem()
		}
		for _, forbiddenMod := range []string{
			"/internal/modules/projects",
			"/internal/modules/meetings",
			"/internal/modules/agentrooms",
			"/internal/modules/workflows",
			"/internal/modules/devstudio",
			"/internal/modules/gitkb",
			"/internal/modules/collab",
			"/internal/modules/conversations",
		} {
			if strings.Contains(ft.PkgPath(), forbiddenMod) {
				t.Errorf("aiwiring.Deps.%s leaks optional module type %s.%s", f.Name, ft.PkgPath(), ft.Name())
			}
		}
	}

	// Verify sliceCollab and sliceCloudAssets in bootstrap/slices_vertical.go have zero reverse hooks.
	slicesPath := filepath.Join(serverRoot, "internal", "bootstrap", "slices_vertical.go")
	slicesSrc, err := os.ReadFile(slicesPath)
	if err != nil {
		t.Fatalf("read slices_vertical.go: %v", err)
	}
	slicesFile, err := parser.ParseFile(fset, slicesPath, slicesSrc, 0)
	if err != nil {
		t.Fatalf("parse slices_vertical.go: %v", err)
	}
	for _, decl := range slicesFile.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name == nil || fn.Body == nil {
			continue
		}
		switch fn.Name.Name {
		case "sliceCollab":
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok {
					switch id.Name {
					case "CheckCollabURIProjectAccess", "CapProjectsService", "CapMeetingsService", "CapConversationsService":
						t.Errorf("sliceCollab must not directly reference %q (use Cordis SpaceAccessResolver & ResolverRegistry)", id.Name)
					}
				}
				return true
			})
		case "sliceCloudAssets":
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok && id.Name == "SetCloudAssetFetcher" {
					t.Errorf("sliceCloudAssets must not directly call SetCloudAssetFetcher (provide Cordis CapCloudAssetFetcher token)")
				}
				return true
			})
		}
	}

	// Negative self-tests: confirm regressions are caught immediately.
	forbiddenCases := []struct {
		name    string
		srcPkg  string
		relFile string
		imp     string
	}{
		{"aiwiring -> projects", "internal/compose/aiwiring", "internal/compose/aiwiring/ai_wiring.go", modulePrefix + "internal/modules/projects"},
		{"aiwiring -> meetings", "internal/compose/aiwiring", "internal/compose/aiwiring/ai_wiring.go", modulePrefix + "internal/modules/meetings"},
		{"aiwiring -> agentrooms", "internal/compose/aiwiring", "internal/compose/aiwiring/rooms_runner.go", modulePrefix + "internal/modules/agentrooms"},
		{"workflowexec -> agentrooms", "internal/compose/workflowexec", "internal/compose/workflowexec/executor.go", modulePrefix + "internal/modules/agentrooms"},
		{"workflowexec -> channels", "internal/compose/workflowexec", "internal/compose/workflowexec/executor.go", modulePrefix + "internal/modules/channels"},
		{"daemon -> channels", "internal/bootstrap", "internal/bootstrap/daemon.go", modulePrefix + "internal/modules/channels"},
		{"daemon -> conversations", "internal/bootstrap", "internal/bootstrap/daemon.go", modulePrefix + "internal/modules/conversations"},
		{"slices_foundation -> conversations", "internal/bootstrap", "internal/bootstrap/slices_foundation.go", modulePrefix + "internal/modules/conversations"},
		{"slices_foundation -> api/projects", "internal/bootstrap", "internal/bootstrap/slices_foundation.go", modulePrefix + "internal/api/projects"},
		{"aiwiring -> conversations", "internal/compose/aiwiring", "internal/compose/aiwiring/ai_wiring.go", modulePrefix + "internal/modules/conversations"},
		{"workflowexec -> conversations", "internal/compose/workflowexec", "internal/compose/workflowexec/executor.go", modulePrefix + "internal/modules/conversations"},
	}
	for _, tc := range forbiddenCases {
		if reason := checkWorkspaceDecoupleImportViolation(tc.srcPkg, tc.relFile, tc.imp); reason == "" {
			t.Errorf("%s: expected ratchet violation, got none", tc.name)
		}
	}

	// Positive self-tests: contracts and runtime imports remain allowed.
	allowedCases := []struct {
		name    string
		srcPkg  string
		relFile string
		imp     string
	}{
		{"aiwiring -> contracts", "internal/compose/aiwiring", "internal/compose/aiwiring/ai_wiring.go", modulePrefix + "internal/ext/contracts"},
		{"workflowexec -> contracts", "internal/compose/workflowexec", "internal/compose/workflowexec/executor.go", modulePrefix + "internal/ext/contracts"},
		{"workflowexec -> ext/runtime", "internal/compose/workflowexec", "internal/compose/workflowexec/executor.go", modulePrefix + "internal/ext/runtime"},
		{"slices_foundation -> channels", "internal/bootstrap", "internal/bootstrap/slices_foundation.go", modulePrefix + "internal/modules/channels"},
	}
	for _, tc := range allowedCases {
		if reason := checkWorkspaceDecoupleImportViolation(tc.srcPkg, tc.relFile, tc.imp); reason != "" {
			t.Errorf("%s: expected allowed import, got violation: %s", tc.name, reason)
		}
	}
}
