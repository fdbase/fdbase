package internal_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose/aiwiring"
	"github.com/fdbase/fdbase/server/internal/config"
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
				return "ADR-0006 P2 ratchet: compose/aiwiring must not directly import " + forbidden + " (use internal/ext/contracts + internal/runtime/agent + Cordis Container)"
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
				return "ADR-0006 P4 ratchet: compose/workflowexec must not directly import " + forbidden + " (use internal/ext/contracts + internal/runtime/agent + Cordis Container)"
			}
		}
	}

	if relFile == "internal/bootstrap/daemon.go" {
		for _, forbidden := range []string{
			"internal/modules/channels",
			"internal/modules/conversations",
		} {
			if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
				return "ADR-0006 P4 ratchet: bootstrap/daemon.go must not directly import " + forbidden + " (use internal/ext/contracts + internal/runtime/agent)"
			}
		}
	}

	if relFile == "internal/bootstrap/slices_foundation.go" {
		if relImport == "internal/api/projects" || strings.HasPrefix(relImport, "internal/api/projects/") {
			return "ADR-0006 P4 ratchet: bootstrap/slices_foundation.go must not directly import internal/api/projects (use httpx.CheckProjectBridgeReadAccess + contracts.ProjectsBridge)"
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
			"/internal/modules/conversations",
			"/internal/modules/workflows",
			"/internal/modules/devstudio",
			"/internal/modules/gitkb",
			"/internal/modules/collab",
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
		{"aiwiring -> conversations", "internal/compose/aiwiring", "internal/compose/aiwiring/ai_wiring.go", modulePrefix + "internal/modules/conversations"},
		{"workflowexec -> agentrooms", "internal/compose/workflowexec", "internal/compose/workflowexec/executor.go", modulePrefix + "internal/modules/agentrooms"},
		{"workflowexec -> channels", "internal/compose/workflowexec", "internal/compose/workflowexec/executor.go", modulePrefix + "internal/modules/channels"},
		{"workflowexec -> conversations", "internal/compose/workflowexec", "internal/compose/workflowexec/executor.go", modulePrefix + "internal/modules/conversations"},
		{"daemon -> channels", "internal/bootstrap", "internal/bootstrap/daemon.go", modulePrefix + "internal/modules/channels"},
		{"daemon -> conversations", "internal/bootstrap", "internal/bootstrap/daemon.go", modulePrefix + "internal/modules/conversations"},
		{"slices_foundation -> apiprojects", "internal/bootstrap", "internal/bootstrap/slices_foundation.go", modulePrefix + "internal/api/projects"},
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

// TestStage3PhysicalExcisionRatchet permanently locks ADR-0006 Option B Stage 3B final state (DECISIONS #27, #29 & #33):
//  1. ALL 6 excised office/cloud-drive packages (agentrooms, calendar, cloudassets, conversations,
//     meetings, projects) and their deleted compose/api wiring MUST NOT exist anywhere under server/
//     (core backend built-in office suite is permanently ZERO).
//  2. The 3 excised builtin channel transport drivers (drivers_builtin.go, transport_feishu.go,
//     transport_wecom.go, transport_email_xoauth2.go) MUST NOT exist under internal/modules/channels/.
//  3. Zero Go files (production or test) under server/ may import any of the 6 excised modules/apis
//     or compose/meetingswire.
//  4. Zero SQL migration files anywhere under server/ may contain DROP TABLE (production tables are
//     handed over to workspace-suite zero-downtime via `fdbase migrate-adopt-external`).
//  5. Required retained host capabilities remain intact: `agent_runs` core kernel migration + runtime/agent,
//     L2 voice/scoped-ticket contracts (`internal/ext/contracts/voice_bridges.go`), `adopt_external.go`,
//     kbconnectors, channels pure protocol gateway, L2 /apps proxy, and default `fde` profile
//     (with enterprise/workspace backward compatibility).
func TestStage3PhysicalExcisionRatchet(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}

	excisedModules := []string{
		"agentrooms",
		"calendar",
		"cloudassets",
		"conversations",
		"meetings",
		"projects",
	}

	// 1. Excised module/api directories and deleted compose files must be physically absent.
	forbiddenPaths := []string{
		"internal/compose/aiwiring/rooms_runner.go",
		"internal/compose/meetingswire",
		"internal/compose/providers/agentrooms.go",
		"internal/compose/providers/calendar.go",
		"internal/compose/providers/conversations.go",
		"internal/compose/providers/meetings.go",
		"internal/compose/providers/projects.go",
		"internal/compose/toolproviders/calendar.go",
		"internal/compose/toolproviders/conversations.go",
		"internal/compose/toolproviders/meetings.go",
		"internal/compose/toolproviders/projects.go",
		// 2. Excised builtin channel transport drivers (pure protocol gateway retained).
		"internal/modules/channels/drivers_builtin.go",
		"internal/modules/channels/transport_feishu.go",
		"internal/modules/channels/transport_wecom.go",
		"internal/modules/channels/transport_email_xoauth2.go",
	}
	for _, mod := range excisedModules {
		forbiddenPaths = append(forbiddenPaths,
			filepath.ToSlash(filepath.Join("internal/modules", mod)),
			filepath.ToSlash(filepath.Join("internal/api", mod)),
		)
	}
	for _, rel := range forbiddenPaths {
		if _, statErr := os.Stat(filepath.Join(serverRoot, filepath.FromSlash(rel))); !os.IsNotExist(statErr) {
			t.Errorf("Stage 3 excision ratchet violation: forbidden path %q exists (err=%v)", rel, statErr)
		}
	}

	// 3. Zero Go files under server/ may import any of the 6 excised internal/modules/*, internal/api/*, or compose/meetingswire packages.
	fset := token.NewFileSet()
	var importViolations []string
	err = filepath.WalkDir(serverRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			name := d.Name()
			if strings.HasPrefix(name, ".") || name == "testdata" || name == "vendor" || name == "bin" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".go") {
			return nil
		}
		relFile, err := filepath.Rel(serverRoot, path)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(relFile)
		f, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, imp := range f.Imports {
			impPath, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				return err
			}
			if !strings.HasPrefix(impPath, modulePrefix) {
				continue
			}
			relImp := strings.TrimPrefix(impPath, modulePrefix)
			if relImp == "internal/compose/meetingswire" || strings.HasPrefix(relImp, "internal/compose/meetingswire/") {
				importViolations = append(importViolations, relSlash+" imports excised package "+impPath)
			}
			for _, mod := range excisedModules {
				for _, prefix := range []string{"internal/modules/" + mod, "internal/api/" + mod} {
					if relImp == prefix || strings.HasPrefix(relImp, prefix+"/") {
						importViolations = append(importViolations, relSlash+" imports excised package "+impPath)
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk server root: %v", err)
	}
	if len(importViolations) > 0 {
		t.Errorf("Stage 3 excised-package import violations (%d):\n  - %s", len(importViolations), strings.Join(importViolations, "\n  - "))
	}

	// 4. Zero DROP TABLE statements across all core and module SQL migrations.
	reDropTable := regexp.MustCompile(`(?i)\bDROP\s+TABLE\b`)
	var dropViolations []string
	var migCount int
	for _, root := range []string{
		filepath.Join(serverRoot, "internal", "storage", "migrations"),
		filepath.Join(serverRoot, "internal", "modules"),
	} {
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
			relSlash := filepath.ToSlash(relFile)
			if !strings.Contains(relSlash, "/migrations/") {
				return nil
			}
			migCount++
			raw, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			stripped := stripSQLCommentsAndStrings(string(raw))
			if reDropTable.MatchString(stripped) {
				dropViolations = append(dropViolations, relSlash)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk migrations %s: %v", root, err)
		}
	}
	if migCount == 0 {
		t.Fatalf("expected SQL migration files under server/, found 0")
	}
	if len(dropViolations) > 0 {
		t.Errorf("Stage 3 redline violation: forbidden DROP TABLE found in migration(s): %v", dropViolations)
	}

	// 5. Required retained host capabilities and default FDBASE_PROFILE=fde remain intact.
	requiredRetainedPaths := []string{
		"internal/storage/migrations/0013_agent_runs_core.sql",
		"internal/runtime/agent/service.go",
		"internal/runtime/agent/store.go",
		"internal/api/agent/routes.go",
		"internal/ext/contracts/voice_bridges.go",
		"internal/ext/overlay/adopt_external.go",
		"internal/modules/kbconnectors",
		"internal/modules/channels",
		"internal/storage/migrate_cli.go",
		"internal/storage/schema_guard.go",
		"internal/ext/wire/http_assets.go",
	}
	for _, rel := range requiredRetainedPaths {
		if _, statErr := os.Stat(filepath.Join(serverRoot, filepath.FromSlash(rel))); statErr != nil {
			t.Errorf("Stage 3 retained capability missing: %q (%v)", rel, statErr)
		}
	}
	if got := config.NormalizeProfile(""); got != config.ProfileFDE {
		t.Errorf("default profile = %q, want %q", got, config.ProfileFDE)
	}
	if got := config.NormalizeProfile("enterprise"); got != config.ProfileEnterprise {
		t.Errorf("legacy enterprise profile compatibility broken: got %q", got)
	}
	if got := config.NormalizeProfile("workspace"); got != config.ProfileWorkspace {
		t.Errorf("legacy workspace profile compatibility broken: got %q", got)
	}
}
