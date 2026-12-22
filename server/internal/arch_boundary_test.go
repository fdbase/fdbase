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
// defined in EXTENSION_ARCHITECTURE.md §6 using Go AST (go/parser) scanning.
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

	// Rule 2: internal/platform/* must NEVER import internal/core/*, internal/ext/*, internal/modules/*, or internal/server/*.
	if srcPkg == "internal/platform" || strings.HasPrefix(srcPkg, "internal/platform/") {
		if isInternalModuleImport {
			for _, forbidden := range []string{"internal/core", "internal/ext", "internal/modules", "internal/server"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("internal/platform/* must not depend on %s/*", forbidden)
				}
			}
		}
		// Keep lazy netmesh free of heavyweight tailscale.com Go SDK imports.
		if (srcPkg == "internal/platform/netmesh" || strings.HasPrefix(srcPkg, "internal/platform/netmesh/")) &&
			(importPath == "tailscale.com" || strings.HasPrefix(importPath, "tailscale.com/")) {
			return "internal/platform/netmesh must stay stdlib-only and must not import tailscale.com/*"
		}
	}

	// Rule 3: internal/core/* must NEVER import internal/modules/* or internal/server/*.
	if srcPkg == "internal/core" || strings.HasPrefix(srcPkg, "internal/core/") {
		if isInternalModuleImport {
			for _, forbidden := range []string{"internal/modules", "internal/server"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("internal/core/* must not depend on %s/*", forbidden)
				}
			}
		}
	}

	// Rule 4: internal/ext/* must NEVER import internal/modules/*.
	if srcPkg == "internal/ext" || strings.HasPrefix(srcPkg, "internal/ext/") {
		if isInternalModuleImport && (relImport == "internal/modules" || strings.HasPrefix(relImport, "internal/modules/")) {
			return "internal/ext/* must not depend on internal/modules/*"
		}
	}

	// Rule 5: internal/modules/<modA>/* must NEVER directly import internal/modules/<modB>/* (modA != modB).
	if strings.HasPrefix(srcPkg, "internal/modules/") && isInternalModuleImport && strings.HasPrefix(relImport, "internal/modules/") {
		srcMod := firstPathSegment(strings.TrimPrefix(srcPkg, "internal/modules/"))
		impMod := firstPathSegment(strings.TrimPrefix(relImport, "internal/modules/"))
		if srcMod != "" && impMod != "" && srcMod != impMod {
			return fmt.Sprintf("cross-module direct import forbidden: module %q cannot import module %q (use internal/ext events or contracts)", srcMod, impMod)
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

	// Rule 7: cmd/fdbase-conformance must NEVER import internal/* or pgx (stdlib + pkg/extsdk only).
	if srcPkg == "cmd/fdbase-conformance" || strings.HasPrefix(srcPkg, "cmd/fdbase-conformance/") {
		if strings.HasPrefix(importPath, "github.com/jackc/pgx") ||
			(isInternalModuleImport && (relImport == "internal" || strings.HasPrefix(relImport, "internal/"))) {
			return "cmd/fdbase-conformance must depend only on Go stdlib and pkg/extsdk (zero internal/* or DB dependencies)"
		}
	}

	return ""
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
		{"platform imports modules", "internal/platform/db", modulePrefix + "internal/modules/projects"},
		{"platform imports core", "internal/platform/crypto", modulePrefix + "internal/core/auth"},
		{"platform ha imports core", "internal/platform/ha", modulePrefix + "internal/core/conversations"},
		{"platform ha imports server", "internal/platform/ha", modulePrefix + "internal/server"},
		{"platform jobs imports core", "internal/platform/jobs", modulePrefix + "internal/core/approvals"},
		{"platform jobs imports modules", "internal/platform/jobs", modulePrefix + "internal/modules/workflows"},
		{"platform jobs imports server", "internal/platform/jobs", modulePrefix + "internal/server"},
		{"platform jobs imports ext", "internal/platform/jobs", modulePrefix + "internal/ext/registry"},
		{"platform netmesh imports core", "internal/platform/netmesh", modulePrefix + "internal/core/auth"},
		{"platform netmesh imports modules", "internal/platform/netmesh", modulePrefix + "internal/modules/devstudio"},
		{"platform netmesh imports ext", "internal/platform/netmesh", modulePrefix + "internal/ext/registry"},
		{"platform netmesh imports server", "internal/platform/netmesh", modulePrefix + "internal/server"},
		{"platform netmesh imports tailscale sdk", "internal/platform/netmesh", "tailscale.com/tsnet"},
		{"platform imports ext", "internal/platform/drivers", modulePrefix + "internal/ext/registry"},
		{"ext imports modules", "internal/ext/registry", modulePrefix + "internal/modules/workflows"},
		{"extsdk imports internal", "pkg/extsdk", modulePrefix + "internal/ext/manifest"},
		{"module imports sibling module", "internal/modules/projects/service", modulePrefix + "internal/modules/gitkb"},
		{"cli imports pgx", "cmd/fdbase", "github.com/jackc/pgx/v5/pgxpool"},
		{"cli imports internal/storage", "cmd/fdbase", modulePrefix + "internal/storage"},
		{"conformance imports internal", "cmd/fdbase-conformance", modulePrefix + "internal/ext/registry"},
		{"conformance imports pgx", "cmd/fdbase-conformance", "github.com/jackc/pgx/v5/pgxpool"},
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
		{"ext imports core", "internal/ext/policy", modulePrefix + "internal/core/auth"},
		{"ext imports platform", "internal/ext/bridge", modulePrefix + "internal/platform/crypto"},
		{"core imports platform", "internal/core/spaces", modulePrefix + "internal/platform/drivers"},
		{"server imports platform jobs", "internal/server", modulePrefix + "internal/platform/jobs"},
		{"server imports platform netmesh", "internal/server", modulePrefix + "internal/platform/netmesh"},
		{"platform netmesh imports stdlib", "internal/platform/netmesh", "net/url"},
		{"extsdk imports stdlib", "pkg/extsdk", "encoding/json"},
		{"cli imports stdlib", "cmd/fdbase", "net/http"},
		{"conformance imports extsdk", "cmd/fdbase-conformance", modulePrefix + "pkg/extsdk"},
	}

	for _, tc := range allowedCases {
		if reason := checkImportViolation(tc.srcPkg, tc.imp); reason != "" {
			t.Errorf("%s: expected allowed import %s -> %s, got violation: %s", tc.name, tc.srcPkg, tc.imp, reason)
		}
	}
}
