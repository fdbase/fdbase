package internal_test

import (
	"fmt"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const modulePrefix = "github.com/realchendahuang/fdbase/server/"

// TestArchitectureBoundaryScan enforces FDBase microkernel unidirectional dependency rules
// defined in EXTENSION_ARCHITECTURE.md §6 + Wave 2 Rule 8 using Go AST (go/parser) scanning.
func TestArchitectureBoundaryScan(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}

	scanRoots := []string{
		filepath.Join(serverRoot, "internal"),
		filepath.Join(serverRoot, "pkg"),
		filepath.Join(serverRoot, "cmd", "fdbase"),
		filepath.Join(serverRoot, "cmd", "fdbase-conformance"),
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
			relPkg := filepath.ToSlash(filepath.Dir(relFile))

			f, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
			if err != nil {
				return fmt.Errorf("parse %s: %w", relFile, err)
			}
			filesScanned++

			for _, imp := range f.Imports {
				impPath, err := strconv.Unquote(imp.Path.Value)
				if err != nil {
					return fmt.Errorf("unquote import in %s: %w", relFile, err)
				}
				if reason := checkImportViolation(relPkg, impPath); reason != "" {
					violations = append(violations, fmt.Sprintf("%s imports %q: %s", filepath.ToSlash(relFile), impPath, reason))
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
		t.Fatalf("architecture boundary violations detected (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}
}

// checkImportViolation evaluates a single (source package relative path -> import path) edge
// against FDBase microkernel dependency invariants.
func checkImportViolation(srcPkg, importPath string) string {
	srcPkg = filepath.ToSlash(strings.Trim(srcPkg, "/"))
	relImport := strings.TrimPrefix(importPath, modulePrefix)
	isInternalModuleImport := strings.HasPrefix(importPath, modulePrefix)

	// Rule 1: pkg/extsdk must NEVER import any internal/* package.
	if srcPkg == "pkg/extsdk" || strings.HasPrefix(srcPkg, "pkg/extsdk/") {
		if isInternalModuleImport && (relImport == "internal" || strings.HasPrefix(relImport, "internal/")) {
			return "pkg/extsdk must never import internal/* packages"
		}
	}

	// Rule 2: internal/platform/* must NEVER import internal/core/*, internal/ext/*, internal/modules/*, internal/compose/*, internal/api/*, internal/server/*, or internal/storage/*.
	if srcPkg == "internal/platform" || strings.HasPrefix(srcPkg, "internal/platform/") {
		if isInternalModuleImport {
			for _, forbidden := range []string{"internal/core", "internal/ext", "internal/modules", "internal/compose", "internal/api", "internal/server", "internal/storage", "internal/bootstrap"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("internal/platform/* must not depend on %s/*", forbidden)
				}
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return "internal/platform/* must not depend on huma/chi HTTP routing frameworks"
		}
	}

	// Rule 2b: internal/storage must NEVER import internal/core/*, internal/ext/*, internal/modules/*, internal/compose/*, internal/api/*, internal/server/*, or huma/chi.
	if srcPkg == "internal/storage" || strings.HasPrefix(srcPkg, "internal/storage/") {
		if isInternalModuleImport {
			for _, forbidden := range []string{"internal/core", "internal/ext", "internal/modules", "internal/compose", "internal/api", "internal/server", "internal/bootstrap"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("internal/storage must not depend on %s/*", forbidden)
				}
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return "internal/storage must not depend on huma/chi HTTP routing frameworks"
		}
	}

	// Rule 3: internal/core/* must NEVER import internal/modules/*, internal/compose/*, internal/api/*, internal/server/*, or huma/chi.
	if srcPkg == "internal/core" || strings.HasPrefix(srcPkg, "internal/core/") {
		if isInternalModuleImport {
			for _, forbidden := range []string{"internal/modules", "internal/compose", "internal/api", "internal/server", "internal/bootstrap"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("internal/core/* must not depend on %s/*", forbidden)
				}
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return "internal/core/* must not depend on huma/chi HTTP routing frameworks"
		}
	}

	// Rule 4: internal/ext/* must NEVER import internal/modules/*, internal/compose/*, internal/api/*, internal/server/*, or huma/chi.
	if srcPkg == "internal/ext" || strings.HasPrefix(srcPkg, "internal/ext/") {
		if isInternalModuleImport {
			for _, forbidden := range []string{"internal/modules", "internal/compose", "internal/api", "internal/server", "internal/bootstrap"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("internal/ext/* must not depend on %s/*", forbidden)
				}
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return "internal/ext/* must not depend on huma/chi HTTP routing frameworks"
		}
	}

	// Rule 5: internal/modules/<modA>/* must NEVER directly import internal/modules/<modB>/* (modA != modB),
	// internal/compose/*, internal/api/*, internal/server/*, or huma/chi.
	if srcPkg == "internal/modules" || strings.HasPrefix(srcPkg, "internal/modules/") {
		if isInternalModuleImport {
			if strings.HasPrefix(relImport, "internal/modules/") {
				srcMod := firstPathSegment(strings.TrimPrefix(srcPkg, "internal/modules/"))
				impMod := firstPathSegment(strings.TrimPrefix(relImport, "internal/modules/"))
				if srcMod != "" && impMod != "" && srcMod != impMod {
					return fmt.Sprintf("cross-module direct import forbidden: module %q cannot import module %q (use internal/ext events or contracts)", srcMod, impMod)
				}
			}
			for _, forbidden := range []string{"internal/compose", "internal/api", "internal/server", "internal/bootstrap"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("internal/modules/* must not depend on %s/*", forbidden)
				}
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return "internal/modules/* must not depend on huma/chi HTTP routing frameworks"
		}
	}

	// Rule 6: cmd/fdbase (~7MB pure-HTTP CLI) must NEVER import database drivers or storage internals.
	if srcPkg == "cmd/fdbase" || strings.HasPrefix(srcPkg, "cmd/fdbase/") {
		if strings.HasPrefix(importPath, "github.com/jackc/pgx") ||
			(isInternalModuleImport && (relImport == "internal/storage" || strings.HasPrefix(relImport, "internal/storage/") ||
				relImport == "internal/platform/db" || strings.HasPrefix(relImport, "internal/platform/db/"))) {
			return "cmd/fdbase must remain a pure-HTTP CLI with zero database dependencies"
		}
	}

	// Rule 7: cmd/fdbase-conformance must NEVER import runtime internal/* packages or pgx
	// (stdlib, pkg/extsdk, and pure-stdlib internal/config for Version injection only).
	if srcPkg == "cmd/fdbase-conformance" || strings.HasPrefix(srcPkg, "cmd/fdbase-conformance/") {
		if strings.HasPrefix(importPath, "github.com/jackc/pgx") ||
			(isInternalModuleImport && relImport != "internal/config" && (relImport == "internal" || strings.HasPrefix(relImport, "internal/"))) {
			return "cmd/fdbase-conformance must depend only on Go stdlib, pkg/extsdk, and internal/config (zero runtime internal/* or DB dependencies)"
		}
	}

	// Rule 8: Presentation & composition boundary:
	// - internal/server/*, internal/compose/*, and internal/api/* must NEVER import pgx/pgxpool to execute direct SQL.
	// - internal/server/* must NEVER import internal/modules/* (keeps router shell decoupled & < 2.5k LOC).
	// - internal/compose/* must NEVER import huma/chi or internal/server/* or internal/api/*.
	// - internal/api/httpx (and subpackages) must NEVER import internal/modules/* (keeps shared HTTP kernel decoupled from Layer 3).
	if srcPkg == "internal/server" || strings.HasPrefix(srcPkg, "internal/server/") {
		if strings.HasPrefix(importPath, "github.com/jackc/pgx") {
			return "Rule 8: internal/server must not import pgx/pgxpool for direct SQL"
		}
		if isInternalModuleImport && (relImport == "internal/modules" || strings.HasPrefix(relImport, "internal/modules/")) {
			return "Rule 8: internal/server shell must not directly import internal/modules/*"
		}
		if isInternalModuleImport && (relImport == "internal/bootstrap" || strings.HasPrefix(relImport, "internal/bootstrap/")) {
			return "Rule 8: internal/server must not depend on internal/bootstrap/*"
		}
	}
	if srcPkg == "internal/compose" || strings.HasPrefix(srcPkg, "internal/compose/") {
		if strings.HasPrefix(importPath, "github.com/jackc/pgx") {
			return "Rule 8: internal/compose must not import pgx/pgxpool for direct SQL"
		}
		if isHTTPFrameworkImport(importPath) {
			return "Rule 8: internal/compose must not depend on huma/chi HTTP routing frameworks"
		}
		if isInternalModuleImport {
			for _, forbidden := range []string{"internal/server", "internal/api", "internal/bootstrap"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("Rule 8: internal/compose must not depend on %s/*", forbidden)
				}
			}
		}
	}
	if srcPkg == "internal/api" || strings.HasPrefix(srcPkg, "internal/api/") {
		if strings.HasPrefix(importPath, "github.com/jackc/pgx") {
			return "Rule 8: internal/api/* must not import pgx/pgxpool for direct SQL"
		}
		if isInternalModuleImport && (relImport == "internal/server" || strings.HasPrefix(relImport, "internal/server/")) {
			return "Rule 8: internal/api/* must not depend on internal/server/*"
		}
		if isInternalModuleImport && (relImport == "internal/bootstrap" || strings.HasPrefix(relImport, "internal/bootstrap/")) {
			return "Rule 8: internal/api/* must not depend on internal/bootstrap/*"
		}
	}
	// Layer 1/2 core API packages must NEVER import Layer 3 internal/modules/* or internal/compose/*.
	for _, coreAPIPkg := range []string{
		"internal/api/httpx",
		"internal/api/auth",
		"internal/api/approvals",
		"internal/api/ops",
		"internal/api/spaces",
		"internal/api/gateway",
		"internal/api/extensions",
		"internal/api/fabric",
	} {
		if srcPkg == coreAPIPkg || strings.HasPrefix(srcPkg, coreAPIPkg+"/") {
			if isInternalModuleImport {
				for _, forbidden := range []string{"internal/modules", "internal/compose"} {
					if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
						return fmt.Sprintf("Rule 8: Layer 1/2 %s must not import %s/*", coreAPIPkg, forbidden)
					}
				}
			}
		}
	}

	// Rule 9: Cordis runtime (internal/ext/runtime/*) and unified wire v2 (internal/ext/wire/*)
	// must NEVER import ANY internal/core/*, internal/modules/*, internal/compose/*,
	// internal/api/*, internal/server/*, internal/storage/*, or huma/chi.
	if srcPkg == "internal/ext/runtime" || strings.HasPrefix(srcPkg, "internal/ext/runtime/") ||
		srcPkg == "internal/ext/wire" || strings.HasPrefix(srcPkg, "internal/ext/wire/") {
		if isInternalModuleImport {
			for _, forbidden := range []string{
				"internal/core",
				"internal/modules",
				"internal/compose",
				"internal/api",
				"internal/server",
				"internal/storage",
				"internal/bootstrap",
			} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("Rule 9: %s must never depend on %s/*", srcPkg, forbidden)
				}
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return fmt.Sprintf("Rule 9: %s must not depend on huma/chi HTTP routing frameworks", srcPkg)
		}
	}

	return ""
}

// coreSubpackageAllowlist locks server/internal/core/ permanently to the 5 immutable
// security microkernel primitives defined in docs/PLUGIN_ARCHITECTURE.md §3.1.
// All business modules (kb, tables, channels, samples, conversations, etc.) now live
// under server/internal/modules/ as zero-privilege first-party plugins.
var coreSubpackageAllowlist = map[string]bool{
	"approvals": true,
	"auth":      true,
	"brand":     true,
	"gateway":   true,
	"ops":       true,
}

// TestCoreSubpackageAllowlist enforces that server/internal/core/ can only shrink
// toward the 5 immutable microkernel primitives and never grow new subpackages.
func TestCoreSubpackageAllowlist(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}
	coreDir := filepath.Join(serverRoot, "internal", "core")
	entries, err := os.ReadDir(coreDir)
	if err != nil {
		t.Fatalf("read %s: %v", coreDir, err)
	}
	var unexpected []string
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") || entry.Name() == "testdata" {
			continue
		}
		if !coreSubpackageAllowlist[entry.Name()] {
			unexpected = append(unexpected, entry.Name())
		}
	}
	if len(unexpected) > 0 {
		t.Fatalf("forbidden new subpackages under internal/core/ (allowlist is shrink-only): %v", unexpected)
	}
}

func isHTTPFrameworkImport(importPath string) bool {
	return strings.HasPrefix(importPath, "github.com/danielgtaylor/huma") ||
		strings.HasPrefix(importPath, "github.com/go-chi/chi")
}

func firstPathSegment(p string) string {
	p = strings.Trim(p, "/")
	if p == "" {
		return ""
	}
	if i := strings.IndexByte(p, '/'); i >= 0 {
		return p[:i]
	}
	return p
}

func TestArchitectureBoundaryRulesCatchViolations(t *testing.T) {
	forbiddenCases := []struct {
		name   string
		srcPkg string
		imp    string
	}{
		{"core imports modules", "internal/core/auth", modulePrefix + "internal/modules/gitkb"},
		{"core imports compose", "internal/core/ops", modulePrefix + "internal/compose"},
		{"core imports huma", "internal/core/gateway", "github.com/danielgtaylor/huma/v2"},
		{"core imports chi", "internal/core/ops", "github.com/go-chi/chi/v5"},
		{"platform imports modules", "internal/platform/db", modulePrefix + "internal/modules/projects"},
		{"platform imports core", "internal/platform/crypto", modulePrefix + "internal/core/auth"},
		{"platform imports compose", "internal/platform/webhooks", modulePrefix + "internal/compose"},
		{"platform ha imports core", "internal/platform/ha", modulePrefix + "internal/core/approvals"},
		{"platform ha imports server", "internal/platform/ha", modulePrefix + "internal/server"},
		{"platform jobs imports core", "internal/platform/jobs", modulePrefix + "internal/core/approvals"},
		{"platform jobs imports modules", "internal/platform/jobs", modulePrefix + "internal/modules/workflows"},
		{"platform jobs imports server", "internal/platform/jobs", modulePrefix + "internal/server"},
		{"platform jobs imports ext", "internal/platform/jobs", modulePrefix + "internal/ext/registry"},
		{"platform imports ext", "internal/platform/drivers", modulePrefix + "internal/ext/registry"},
		{"ext imports modules", "internal/ext/registry", modulePrefix + "internal/modules/workflows"},
		{"ext bridge imports conversations module", "internal/ext/bridge", modulePrefix + "internal/modules/conversations"},
		{"ext imports compose", "internal/ext/bridge", modulePrefix + "internal/compose"},
		{"extsdk imports internal", "pkg/extsdk", modulePrefix + "internal/ext/manifest"},
		{"module imports sibling module", "internal/modules/projects/service", modulePrefix + "internal/modules/gitkb"},
		{"module cloudassets imports sibling kb", "internal/modules/cloudassets", modulePrefix + "internal/modules/kb"},
		{"module imports compose", "internal/modules/devstudio", modulePrefix + "internal/compose"},
		{"module imports huma", "internal/modules/workflows", "github.com/danielgtaylor/huma/v2"},
		{"cli imports pgx", "cmd/fdbase", "github.com/jackc/pgx/v5/pgxpool"},
		{"cli imports internal/storage", "cmd/fdbase", modulePrefix + "internal/storage"},
		{"conformance imports internal", "cmd/fdbase-conformance", modulePrefix + "internal/ext/registry"},
		{"conformance imports pgx", "cmd/fdbase-conformance", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 8: server imports pgxpool", "internal/server", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 8: server imports modules", "internal/server", modulePrefix + "internal/modules/devstudio"},
		{"Rule 8: compose imports pgxpool", "internal/compose", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 8: compose imports huma", "internal/compose", "github.com/danielgtaylor/huma/v2"},
		{"Rule 8: api imports pgxpool", "internal/api/tables", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 8: api imports server", "internal/api/auth", modulePrefix + "internal/server"},
		{"Rule 8: api/httpx imports modules", "internal/api/httpx", modulePrefix + "internal/modules/tables"},
		{"Rule 8: api/httpx subpackage imports modules", "internal/api/httpx/sub", modulePrefix + "internal/modules/kb"},
		{"Rule 8: api/auth imports modules", "internal/api/auth", modulePrefix + "internal/modules/kb"},
		{"Rule 8: api/approvals imports modules", "internal/api/approvals", modulePrefix + "internal/modules/samples"},
		{"Rule 8: api/ops imports compose", "internal/api/ops", modulePrefix + "internal/compose"},
		{"Rule 8: api/ops imports modules", "internal/api/ops", modulePrefix + "internal/modules/conversations"},
		{"Rule 8: api/spaces imports modules", "internal/api/spaces", modulePrefix + "internal/modules/kb"},
		{"Rule 8: api/gateway imports modules", "internal/api/gateway", modulePrefix + "internal/modules/tables"},
		{"Rule 8: api/extensions imports modules", "internal/api/extensions", modulePrefix + "internal/modules/devstudio"},
		{"Rule 8: api/fabric imports modules", "internal/api/fabric", modulePrefix + "internal/modules/conversations"},
		{"Rule 2: platform imports storage", "internal/platform/db", modulePrefix + "internal/storage"},
		{"Rule 2b: storage imports modules", "internal/storage", modulePrefix + "internal/modules/kb"},
		{"Rule 2b: storage imports core", "internal/storage", modulePrefix + "internal/core/auth"},
		{"Rule 2b: storage imports compose", "internal/storage", modulePrefix + "internal/compose"},
		{"Rule 9: ext/runtime imports core/auth", "internal/ext/runtime", modulePrefix + "internal/core/auth"},
		{"Rule 9: ext/runtime imports core/ops", "internal/ext/runtime", modulePrefix + "internal/core/ops"},
		{"Rule 9: ext/runtime imports modules", "internal/ext/runtime", modulePrefix + "internal/modules/gitkb"},
		{"Rule 9: ext/runtime imports compose", "internal/ext/runtime", modulePrefix + "internal/compose"},
		{"Rule 9: ext/runtime imports api", "internal/ext/runtime", modulePrefix + "internal/api/extensions"},
		{"Rule 9: ext/runtime imports server", "internal/ext/runtime", modulePrefix + "internal/server"},
		{"Rule 9: ext/runtime imports storage", "internal/ext/runtime", modulePrefix + "internal/storage"},
		{"Rule 9: ext/wire imports modules/conversations", "internal/ext/wire", modulePrefix + "internal/modules/conversations"},
		{"Rule 9: ext/wire imports core/auth", "internal/ext/wire", modulePrefix + "internal/core/auth"},
		{"Rule 9: ext/wire imports modules", "internal/ext/wire", modulePrefix + "internal/modules/devstudio"},
		{"Rule 9: ext/wire imports compose", "internal/ext/wire", modulePrefix + "internal/compose"},
		{"Rule 9: ext/wire imports api", "internal/ext/wire", modulePrefix + "internal/api/channels"},
		{"Rule 9: ext/wire imports server", "internal/ext/wire", modulePrefix + "internal/server"},
		{"Rule 9: ext/wire imports chi", "internal/ext/wire", "github.com/go-chi/chi/v5"},
		{"Rule 2: platform imports bootstrap", "internal/platform/db", modulePrefix + "internal/bootstrap"},
		{"Rule 2b: storage imports bootstrap", "internal/storage", modulePrefix + "internal/bootstrap"},
		{"Rule 3: core imports bootstrap", "internal/core/auth", modulePrefix + "internal/bootstrap"},
		{"Rule 4: ext imports bootstrap", "internal/ext/registry", modulePrefix + "internal/bootstrap"},
		{"Rule 5: modules imports bootstrap", "internal/modules/kb", modulePrefix + "internal/bootstrap"},
		{"Rule 8: server imports bootstrap", "internal/server", modulePrefix + "internal/bootstrap"},
		{"Rule 8: compose imports bootstrap", "internal/compose/aiwiring", modulePrefix + "internal/bootstrap"},
		{"Rule 8: api imports bootstrap", "internal/api/auth", modulePrefix + "internal/bootstrap"},
		{"Rule 9: ext/runtime imports bootstrap", "internal/ext/runtime", modulePrefix + "internal/bootstrap"},
		{"Rule 9: ext/wire imports bootstrap", "internal/ext/wire", modulePrefix + "internal/bootstrap"},
	}

	for _, tc := range forbiddenCases {
		if reason := checkImportViolation(tc.srcPkg, tc.imp); reason == "" {
			t.Errorf("%s: expected violation for %s -> %s, got none", tc.name, tc.srcPkg, tc.imp)
		}
	}

	allowedCases := []struct {
		name   string
		srcPkg string
		imp    string
	}{
		{"module imports own subpkg", "internal/modules/gitkb", modulePrefix + "internal/modules/gitkb/sync"},
		{"module imports ext", "internal/modules/gitkb", modulePrefix + "internal/ext/registry"},
		{"module imports extsdk", "internal/modules/gitkb", modulePrefix + "pkg/extsdk"},
		{"ext imports core", "internal/ext/bridge", modulePrefix + "internal/core/auth"},
		{"ext imports platform", "internal/ext/bridge", modulePrefix + "internal/platform/crypto"},
		{"core imports platform", "internal/core/ops", modulePrefix + "internal/platform/drivers"},
		{"compose imports modules tables", "internal/compose", modulePrefix + "internal/modules/tables"},
		{"compose imports modules", "internal/compose", modulePrefix + "internal/modules/projects"},
		{"api imports compose", "internal/api/search", modulePrefix + "internal/compose"},
		{"api imports httpx", "internal/api/tables", modulePrefix + "internal/api/httpx"},
		{"api/httpx imports core auth", "internal/api/httpx", modulePrefix + "internal/core/auth"},
		{"api/tables imports modules tables", "internal/api/tables", modulePrefix + "internal/modules/tables"},
		{"server imports api httpx", "internal/server", modulePrefix + "internal/api/httpx"},
		{"extsdk imports stdlib", "pkg/extsdk", "encoding/json"},
		{"cli imports stdlib", "cmd/fdbase", "net/http"},
		{"conformance imports extsdk", "cmd/fdbase-conformance", modulePrefix + "pkg/extsdk"},
		{"conformance imports config version", "cmd/fdbase-conformance", modulePrefix + "internal/config"},
		{"ext/runtime imports extsdk", "internal/ext/runtime", modulePrefix + "pkg/extsdk"},
		{"ext/runtime imports platform", "internal/ext/runtime", modulePrefix + "internal/platform/jobs"},
		{"ext/wire imports extsdk", "internal/ext/wire", modulePrefix + "pkg/extsdk"},
		{"ext/wire imports websocket", "internal/ext/wire", "github.com/coder/websocket"},
		{"ext/registry imports ext/runtime", "internal/ext/registry", modulePrefix + "internal/ext/runtime"},
	}

	for _, tc := range allowedCases {
		if reason := checkImportViolation(tc.srcPkg, tc.imp); reason != "" {
			t.Errorf("%s: expected allowed import %s -> %s, got violation: %s", tc.name, tc.srcPkg, tc.imp, reason)
		}
	}
}
