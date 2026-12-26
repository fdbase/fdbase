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

const modulePrefix = "github.com/fdbase/fdbase/server/"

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

	// Rule 0: No production non-test package outside internal/testkernel may ever import internal/testkernel.
	if srcPkg != "internal/testkernel" && !strings.HasPrefix(srcPkg, "internal/testkernel/") {
		if isInternalModuleImport && (relImport == "internal/testkernel" || strings.HasPrefix(relImport, "internal/testkernel/")) {
			return "Rule 0: production packages must never import internal/testkernel"
		}
	}
	if srcPkg == "internal/testkernel" || strings.HasPrefix(srcPkg, "internal/testkernel/") {
		if isInternalModuleImport {
			for _, forbidden := range []string{"internal/modules", "internal/compose", "internal/bootstrap"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("Rule 0: Layer 1/2 testkernel must not depend on %s/*", forbidden)
				}
			}
		}
	}

	// Rule 0b: Unclassified top-level internal/<dir>, internal/runtime/<dir>, or cmd/<bin> packages fail closed.
	if strings.HasPrefix(srcPkg, "internal/") {
		topDir := firstPathSegment(strings.TrimPrefix(srcPkg, "internal/"))
		if topDir != "" && !knownInternalTopDirs[topDir] {
			return fmt.Sprintf("Rule 0b: unclassified top-level package internal/%s must be registered in knownInternalTopDirs with explicit layer rules", topDir)
		}
		if strings.HasPrefix(srcPkg, "internal/runtime/") {
			rtSub := firstPathSegment(strings.TrimPrefix(srcPkg, "internal/runtime/"))
			if rtSub != "" && !knownRuntimeSubDirs[rtSub] {
				return fmt.Sprintf("Rule 10b: unclassified runtime package internal/runtime/%s must be registered in knownRuntimeSubDirs with explicit isolation rules", rtSub)
			}
		}
	}
	if strings.HasPrefix(srcPkg, "cmd/") {
		cmdName := firstPathSegment(strings.TrimPrefix(srcPkg, "cmd/"))
		if cmdName != "" && !knownCmdBinaries[cmdName] {
			return fmt.Sprintf("Rule 7d: unclassified binary cmd/%s must be registered in knownCmdBinaries with explicit dependency rules", cmdName)
		}
	}

	// Rule 1: pkg/extsdk must NEVER import any internal/* package.
	if srcPkg == "pkg/extsdk" || strings.HasPrefix(srcPkg, "pkg/extsdk/") {
		if isInternalModuleImport && (relImport == "internal" || strings.HasPrefix(relImport, "internal/")) {
			return "pkg/extsdk must never import internal/* packages"
		}
	}

	// Rule 1b: internal/config, internal/evalkit, and internal/osdkgen (imported by pure-stdlib/CLI binaries
	// such as cmd/fdbase-conformance, cmd/fdbase-updater, and cmd/fdbase) must remain pure stdlib + pkg/extsdk
	// and NEVER import other internal/* packages, pgx/database drivers, or HTTP routing frameworks.
	for _, pureStdlibPkg := range []string{"internal/config", "internal/evalkit", "internal/osdkgen"} {
		if srcPkg == pureStdlibPkg || strings.HasPrefix(srcPkg, pureStdlibPkg+"/") {
			if strings.HasPrefix(importPath, "github.com/jackc/pgx") {
				return fmt.Sprintf("Rule 1b: %s must not import pgx/database drivers", pureStdlibPkg)
			}
			if isInternalModuleImport && (relImport == "internal" || strings.HasPrefix(relImport, "internal/")) &&
				relImport != pureStdlibPkg && !strings.HasPrefix(relImport, pureStdlibPkg+"/") {
				return fmt.Sprintf("Rule 1b: %s must remain pure (stdlib + pkg/extsdk only), got %s", pureStdlibPkg, relImport)
			}
			if isHTTPFrameworkImport(importPath) {
				return fmt.Sprintf("Rule 1b: %s must not depend on huma/chi HTTP routing frameworks", pureStdlibPkg)
			}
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

	// Rule 7b: cmd/fdbased (declarative thin CLI shell) must delegate business wiring to internal/bootstrap
	// and must NEVER directly import pgx, internal/modules/*, internal/api/*, internal/compose/*,
	// internal/server/*, or huma/chi.
	if srcPkg == "cmd/fdbased" || strings.HasPrefix(srcPkg, "cmd/fdbased/") {
		if strings.HasPrefix(importPath, "github.com/jackc/pgx") {
			return "Rule 7b: cmd/fdbased thin shell must not import pgx directly (delegate to internal/bootstrap or internal/storage)"
		}
		if isInternalModuleImport {
			for _, forbidden := range []string{"internal/modules", "internal/api", "internal/compose", "internal/server"} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("Rule 7b: cmd/fdbased thin shell must not depend on %s/* (delegate to internal/bootstrap)", forbidden)
				}
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return "Rule 7b: cmd/fdbased thin shell must not depend on huma/chi HTTP routing frameworks"
		}
	}

	// Rule 7c: cmd/fdbase-updater (privileged minimal updater daemon) must ONLY depend on stdlib,
	// internal/platform/updater, and internal/config (ZERO pgx, core, modules, ext, api, server, storage, bootstrap, huma/chi).
	if srcPkg == "cmd/fdbase-updater" || strings.HasPrefix(srcPkg, "cmd/fdbase-updater/") {
		if strings.HasPrefix(importPath, "github.com/jackc/pgx") {
			return "Rule 7c: cmd/fdbase-updater must not import pgx/database drivers"
		}
		if isInternalModuleImport {
			allowed := relImport == "internal/config" ||
				relImport == "internal/platform/updater" ||
				strings.HasPrefix(relImport, "internal/platform/updater/")
			if !allowed && (relImport == "internal" || strings.HasPrefix(relImport, "internal/")) {
				return fmt.Sprintf("Rule 7c: cmd/fdbase-updater may only import internal/platform/updater and internal/config, got %s", relImport)
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return "Rule 7c: cmd/fdbase-updater must not depend on huma/chi HTTP routing frameworks"
		}
	}

	// Rule 7e: cmd/fdbase-wasm-worker (out-of-process Tier 1.8 Wasm worker running under UID 10002)
	// must NEVER import pgx, any internal/* package, or huma/chi HTTP routing frameworks
	// (stdlib, pkg/extsdk/*, and wazero only).
	if srcPkg == "cmd/fdbase-wasm-worker" || strings.HasPrefix(srcPkg, "cmd/fdbase-wasm-worker/") {
		if strings.HasPrefix(importPath, "github.com/jackc/pgx") {
			return "Rule 7e: cmd/fdbase-wasm-worker must not import pgx/database drivers"
		}
		if isInternalModuleImport && (relImport == "internal" || strings.HasPrefix(relImport, "internal/")) {
			return fmt.Sprintf("Rule 7e: cmd/fdbase-wasm-worker must never import internal/* packages, got %s", relImport)
		}
		if isHTTPFrameworkImport(importPath) {
			return "Rule 7e: cmd/fdbase-wasm-worker must not depend on huma/chi HTTP routing frameworks"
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
	// Layer 1/2 core API packages (and any unclassified internal/api/<pkg> by fail-closed default)
	// must NEVER import Layer 3 internal/modules/* or internal/compose/*.
	if strings.HasPrefix(srcPkg, "internal/api/") {
		apiSub := firstPathSegment(strings.TrimPrefix(srcPkg, "internal/api/"))
		if apiSub != "" && (knownCoreAPIPkgs[apiSub] || !knownL3APIPkgs[apiSub]) {
			if isInternalModuleImport {
				for _, forbidden := range []string{"internal/modules", "internal/compose"} {
					if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
						if !knownCoreAPIPkgs[apiSub] {
							return fmt.Sprintf("Rule 8b: unclassified internal/api/%s defaults to Layer 1/2 isolation and must not import %s/*", apiSub, forbidden)
						}
						return fmt.Sprintf("Rule 8: Layer 1/2 internal/api/%s must not import %s/*", apiSub, forbidden)
					}
				}
			}
		}
	}

	// Rule 9: Cordis runtime (internal/ext/runtime/*), unified wire v2 (internal/ext/wire/*),
	// and Rule 9b pure L2 contracts (internal/ext/contracts/*)
	// must NEVER import ANY internal/core/*, internal/modules/*, internal/compose/*,
	// internal/api/*, internal/server/*, internal/storage/*, internal/bootstrap/*, or huma/chi.
	if srcPkg == "internal/ext/runtime" || strings.HasPrefix(srcPkg, "internal/ext/runtime/") ||
		srcPkg == "internal/ext/wire" || strings.HasPrefix(srcPkg, "internal/ext/wire/") ||
		srcPkg == "internal/ext/contracts" || strings.HasPrefix(srcPkg, "internal/ext/contracts/") {
		ruleLabel := "Rule 9"
		if srcPkg == "internal/ext/contracts" || strings.HasPrefix(srcPkg, "internal/ext/contracts/") {
			ruleLabel = "Rule 9b"
		}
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
					return fmt.Sprintf("%s: %s must never depend on %s/*", ruleLabel, srcPkg, forbidden)
				}
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return fmt.Sprintf("%s: %s must not depend on huma/chi HTTP routing frameworks", ruleLabel, srcPkg)
		}
	}

	// Rule 10: Agent execution kernel (internal/runtime/agent/*) must NEVER reverse-import
	// Layer 3 business modules (internal/modules/*), internal/compose/*, internal/api/*,
	// internal/server/*, internal/bootstrap/*, or huma/chi HTTP routing frameworks.
	if srcPkg == "internal/runtime/agent" || strings.HasPrefix(srcPkg, "internal/runtime/agent/") {
		if isInternalModuleImport {
			for _, forbidden := range []string{
				"internal/modules",
				"internal/compose",
				"internal/api",
				"internal/server",
				"internal/bootstrap",
			} {
				if relImport == forbidden || strings.HasPrefix(relImport, forbidden+"/") {
					return fmt.Sprintf("Rule 10: %s must never depend on %s/*", srcPkg, forbidden)
				}
			}
		}
		if isHTTPFrameworkImport(importPath) {
			return fmt.Sprintf("Rule 10: %s must not depend on huma/chi HTTP routing frameworks", srcPkg)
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

var knownCmdBinaries = map[string]bool{
	"fdbase":             true,
	"fdbased":            true,
	"fdbase-conformance": true,
	"fdbase-updater":     true,
	"fdbase-wasm-worker": true,
}

var knownInternalTopDirs = map[string]bool{
	"api":        true,
	"bootstrap":  true,
	"compose":    true,
	"config":     true,
	"core":       true,
	"evalkit":    true,
	"ext":        true,
	"modules":    true,
	"osdkgen":    true,
	"platform":   true,
	"runtime":    true,
	"server":     true,
	"storage":    true,
	"testkernel": true,
}

var knownRuntimeSubDirs = map[string]bool{
	"agent": true,
}

var knownCoreAPIPkgs = map[string]bool{
	"agent":      true,
	"approvals":  true,
	"auth":       true,
	"extensions": true,
	"fabric":     true,
	"gateway":    true,
	"httpx":      true,
	"ops":        true,
	"spaces":     true,
}

var knownL3APIPkgs = map[string]bool{
	"channels":     true,
	"collab":       true,
	"connectors":   true,
	"devstudio":    true,
	"gitkb":        true,
	"kb":           true,
	"kbconnectors": true,
	"mcp":          true,
	"ontology":     true,
	"refinery":     true,
	"search":       true,
	"tables":       true,
	"workflows":    true,
}

// TestTopLevelInternalAndCmdDirectoryAllowlist enforces fail-closed registration for all
// cmd/<bin>, internal/<topDir>, internal/runtime/<subDir>, and internal/api/<subDir> packages
// so newly introduced directories can never silently bypass AST architecture boundary rules.
func TestTopLevelInternalAndCmdDirectoryAllowlist(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}
	checkDir := func(relDir string, allowed func(string) bool) {
		entries, err := os.ReadDir(filepath.Join(serverRoot, filepath.FromSlash(relDir)))
		if err != nil {
			t.Fatalf("read %s: %v", relDir, err)
		}
		var unexpected []string
		for _, entry := range entries {
			if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") || entry.Name() == "testdata" {
				continue
			}
			if !allowed(entry.Name()) {
				unexpected = append(unexpected, entry.Name())
			}
		}
		if len(unexpected) > 0 {
			t.Fatalf("unclassified directories under %s/ (register explicit architecture rules first): %v", relDir, unexpected)
		}
	}
	checkDir("cmd", func(name string) bool { return knownCmdBinaries[name] })
	checkDir("internal", func(name string) bool { return knownInternalTopDirs[name] })
	checkDir("internal/runtime", func(name string) bool { return knownRuntimeSubDirs[name] })
	checkDir("internal/api", func(name string) bool { return knownCoreAPIPkgs[name] || knownL3APIPkgs[name] })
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

// platformDBPureInfraAllowlist permanently locks Layer 0 server/internal/platform/db/
// to pure PostgreSQL connection management & SQL kit infrastructure files.
// All Layer 2/3 domain SPI contracts belong in server/internal/ext/contracts/.
var platformDBPureInfraAllowlist = map[string]bool{
	"manager.go": true,
	"sqlkit.go":  true,
}

// TestPlatformDBPureInfraOnly enforces that server/internal/platform/db contains ONLY
// pure DB infrastructure files and zero business SPI files (*_bridge.go, cloud_vfs_store.go,
// chunk_index.go, dashboard_metrics.go, etc.).
func TestPlatformDBPureInfraOnly(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}
	dbDir := filepath.Join(serverRoot, "internal", "platform", "db")
	entries, err := os.ReadDir(dbDir)
	if err != nil {
		t.Fatalf("read %s: %v", dbDir, err)
	}
	var (
		found      = map[string]bool{}
		unexpected []string
	)
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".go") || strings.HasSuffix(entry.Name(), "_test.go") {
			continue
		}
		if !platformDBPureInfraAllowlist[entry.Name()] {
			unexpected = append(unexpected, entry.Name())
			continue
		}
		found[entry.Name()] = true
	}
	if len(unexpected) > 0 {
		t.Fatalf("forbidden non-infrastructure Go files in internal/platform/db (move SPI contracts to internal/ext/contracts): %v", unexpected)
	}
	for req := range platformDBPureInfraAllowlist {
		if !found[req] {
			t.Fatalf("expected pure DB infra file %q in internal/platform/db", req)
		}
	}
}

// l3APICrossModuleImportAllowlist is a strict shrink-only ratchet of legacy L3 HTTP adapter
// cross-module edges (internal/api/<modA> -> internal/modules/<modB> or internal/api/<modB>
// where modA != modB and modB != "httpx"). All 12 legacy edges have been eliminated via
// Layer 2 contracts (internal/ext/contracts) + internal/compose/apibridge; NEVER add entries.
var l3APICrossModuleImportAllowlist = map[string]bool{}

func checkL3APICrossModuleImport(srcPkg, importPath string) string {
	srcPkg = filepath.ToSlash(strings.Trim(srcPkg, "/"))
	if !strings.HasPrefix(srcPkg, "internal/api/") || !strings.HasPrefix(importPath, modulePrefix) {
		return ""
	}
	srcMod := firstPathSegment(strings.TrimPrefix(srcPkg, "internal/api/"))
	if srcMod == "" {
		return ""
	}
	relImport := strings.TrimPrefix(importPath, modulePrefix)

	var edge string
	switch {
	case strings.HasPrefix(relImport, "internal/modules/"):
		impMod := firstPathSegment(strings.TrimPrefix(relImport, "internal/modules/"))
		if impMod == "" || impMod == srcMod {
			return ""
		}
		edge = fmt.Sprintf("internal/api/%s -> internal/modules/%s", srcMod, impMod)
	case strings.HasPrefix(relImport, "internal/api/"):
		impMod := firstPathSegment(strings.TrimPrefix(relImport, "internal/api/"))
		if impMod == "" || impMod == srcMod || impMod == "httpx" {
			return ""
		}
		edge = fmt.Sprintf("internal/api/%s -> internal/api/%s", srcMod, impMod)
	default:
		return ""
	}

	if l3APICrossModuleImportAllowlist[edge] {
		return ""
	}
	return fmt.Sprintf("Rule 8 ratchet: new cross-module L3 API import %q is forbidden (allowlist is shrink-only; route through internal/ext/contracts or internal/compose)", edge)
}

// TestL3APICrossModuleImportRatchet enforces that L3 HTTP adapters under internal/api/*
// never grow new cross-module imports into sibling internal/modules/<modB> or internal/api/<modB> packages.
func TestL3APICrossModuleImportRatchet(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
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
			if reason := checkL3APICrossModuleImport(relPkg, impPath); reason != "" {
				violations = append(violations, fmt.Sprintf("%s imports %q: %s", filepath.ToSlash(relFile), impPath, reason))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", apiRoot, err)
	}
	if filesScanned == 0 {
		t.Fatalf("expected non-test Go files under %s, scanned 0", apiRoot)
	}
	if len(violations) > 0 {
		t.Fatalf("L3 API cross-module import ratchet violations (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}

	// Negative self-tests: verify any new cross-module L3 API edge is caught immediately.
	forbiddenNewEdges := []struct {
		name   string
		srcPkg string
		imp    string
	}{
		{"new api->module edge (kb -> tables)", "internal/api/kb", modulePrefix + "internal/modules/tables"},
		{"new api->module edge (tables -> projects)", "internal/api/tables", modulePrefix + "internal/modules/projects"},
		{"new api->module subpkg edge (channels -> conversations/sub)", "internal/api/channels", modulePrefix + "internal/modules/conversations/sub"},
		{"new api->api sibling edge (projects -> tables)", "internal/api/projects", modulePrefix + "internal/api/tables"},
		{"new api->api sibling edge (channels -> conversations)", "internal/api/channels", modulePrefix + "internal/api/conversations"},
		{"new api->api edge from httpx (httpx -> projects)", "internal/api/httpx", modulePrefix + "internal/api/projects"},
		{"eliminated legacy edge (meetings -> api/projects)", "internal/api/meetings", modulePrefix + "internal/api/projects"},
		{"eliminated legacy edge (collab -> modules/tables)", "internal/api/collab", modulePrefix + "internal/modules/tables"},
		{"eliminated legacy edge (collab -> modules/conversations)", "internal/api/collab", modulePrefix + "internal/modules/conversations"},
		{"eliminated legacy edge (workflows -> modules/devstudio)", "internal/api/workflows", modulePrefix + "internal/modules/devstudio"},
		{"eliminated Wave 3 edge (agentrooms -> modules/conversations)", "internal/api/agentrooms", modulePrefix + "internal/modules/conversations"},
		{"eliminated Wave 3 edge (conversations -> modules/agentrooms)", "internal/api/conversations", modulePrefix + "internal/modules/agentrooms"},
		{"eliminated Wave 3 edge (devstudio -> modules/kb)", "internal/api/devstudio", modulePrefix + "internal/modules/kb"},
		{"eliminated Wave 3 edge (devstudio -> modules/tables)", "internal/api/devstudio", modulePrefix + "internal/modules/tables"},
		{"eliminated Wave 3 edge (devstudio -> modules/workflows)", "internal/api/devstudio", modulePrefix + "internal/modules/workflows"},
		{"eliminated Wave 3 edge (meetings -> modules/kb)", "internal/api/meetings", modulePrefix + "internal/modules/kb"},
		{"eliminated Wave 3 edge (meetings -> modules/projects)", "internal/api/meetings", modulePrefix + "internal/modules/projects"},
		{"eliminated Wave 3 edge (meetings -> modules/tables)", "internal/api/meetings", modulePrefix + "internal/modules/tables"},
		{"eliminated Wave 3 edge (projects -> modules/kb)", "internal/api/projects", modulePrefix + "internal/modules/kb"},
		{"eliminated Wave 3 edge (tables -> modules/kb)", "internal/api/tables", modulePrefix + "internal/modules/kb"},
	}
	for _, tc := range forbiddenNewEdges {
		if reason := checkL3APICrossModuleImport(tc.srcPkg, tc.imp); reason == "" {
			t.Errorf("%s: expected ratchet violation for %s -> %s, got none", tc.name, tc.srcPkg, tc.imp)
		}
	}

	// Positive self-tests: own module, httpx, and L2 contracts pass.
	allowedEdges := []struct {
		name   string
		srcPkg string
		imp    string
	}{
		{"own module import", "internal/api/kb", modulePrefix + "internal/modules/kb"},
		{"own module subpkg import", "internal/api/gitkb", modulePrefix + "internal/modules/gitkb/sync"},
		{"shared httpx import", "internal/api/kb", modulePrefix + "internal/api/httpx"},
		{"L2 ext/contracts import", "internal/api/kb", modulePrefix + "internal/ext/contracts"},
	}
	for _, tc := range allowedEdges {
		if reason := checkL3APICrossModuleImport(tc.srcPkg, tc.imp); reason != "" {
			t.Errorf("%s: expected allowed edge %s -> %s, got violation: %s", tc.name, tc.srcPkg, tc.imp, reason)
		}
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
		{"Rule 7b: fdbased imports pgx", "cmd/fdbased", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 7b: fdbased imports modules", "cmd/fdbased", modulePrefix + "internal/modules/kb"},
		{"Rule 7b: fdbased imports compose", "cmd/fdbased", modulePrefix + "internal/compose"},
		{"Rule 7b: fdbased imports api", "cmd/fdbased", modulePrefix + "internal/api/auth"},
		{"Rule 7b: fdbased imports server", "cmd/fdbased", modulePrefix + "internal/server"},
		{"Rule 7c: fdbase-updater imports pgx", "cmd/fdbase-updater", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 7c: fdbase-updater imports core", "cmd/fdbase-updater", modulePrefix + "internal/core/auth"},
		{"Rule 7c: fdbase-updater imports modules", "cmd/fdbase-updater", modulePrefix + "internal/modules/devstudio"},
		{"Rule 7c: fdbase-updater imports bootstrap", "cmd/fdbase-updater", modulePrefix + "internal/bootstrap"},
		{"Rule 7e: fdbase-wasm-worker imports pgx", "cmd/fdbase-wasm-worker", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 7e: fdbase-wasm-worker imports internal", "cmd/fdbase-wasm-worker", modulePrefix + "internal/core/auth"},
		{"Rule 8: server imports pgxpool", "internal/server", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 8: server imports modules", "internal/server", modulePrefix + "internal/modules/devstudio"},
		{"Rule 8: compose imports pgxpool", "internal/compose", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 8: compose imports huma", "internal/compose", "github.com/danielgtaylor/huma/v2"},
		{"Rule 8: api imports pgxpool", "internal/api/tables", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 8: api imports server", "internal/api/auth", modulePrefix + "internal/server"},
		{"Rule 8: api/httpx imports modules", "internal/api/httpx", modulePrefix + "internal/modules/tables"},
		{"Rule 8: api/httpx subpackage imports modules", "internal/api/httpx/sub", modulePrefix + "internal/modules/kb"},
		{"Rule 8: api/auth imports modules", "internal/api/auth", modulePrefix + "internal/modules/kb"},
		{"Rule 8: api/approvals imports modules", "internal/api/approvals", modulePrefix + "internal/modules/tables"},
		{"Rule 8: api/ops imports compose", "internal/api/ops", modulePrefix + "internal/compose"},
		{"Rule 8: api/ops imports modules", "internal/api/ops", modulePrefix + "internal/modules/conversations"},
		{"Rule 8: api/agent imports modules", "internal/api/agent", modulePrefix + "internal/modules/conversations"},
		{"Rule 8: api/agent imports compose", "internal/api/agent", modulePrefix + "internal/compose"},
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
		{"Rule 9b: ext/contracts imports core/auth", "internal/ext/contracts", modulePrefix + "internal/core/auth"},
		{"Rule 9b: ext/contracts imports core/ops", "internal/ext/contracts", modulePrefix + "internal/core/ops"},
		{"Rule 9b: ext/contracts imports modules/kb", "internal/ext/contracts", modulePrefix + "internal/modules/kb"},
		{"Rule 9b: ext/contracts imports compose", "internal/ext/contracts", modulePrefix + "internal/compose"},
		{"Rule 9b: ext/contracts imports api", "internal/ext/contracts", modulePrefix + "internal/api/kb"},
		{"Rule 9b: ext/contracts imports server", "internal/ext/contracts", modulePrefix + "internal/server"},
		{"Rule 9b: ext/contracts imports storage", "internal/ext/contracts", modulePrefix + "internal/storage"},
		{"Rule 9b: ext/contracts imports bootstrap", "internal/ext/contracts", modulePrefix + "internal/bootstrap"},
		{"Rule 9b: ext/contracts imports huma", "internal/ext/contracts", "github.com/danielgtaylor/huma/v2"},
		{"Rule 9b: ext/contracts imports chi", "internal/ext/contracts", "github.com/go-chi/chi/v5"},
		{"Rule 4: ext/imcard imports modules", "internal/ext/imcard", modulePrefix + "internal/modules/channels"},
		{"Rule 4: ext/imcard imports compose", "internal/ext/imcard", modulePrefix + "internal/compose"},
		{"Rule 10: runtime/agent imports modules/conversations", "internal/runtime/agent", modulePrefix + "internal/modules/conversations"},
		{"Rule 10: runtime/agent imports modules/kb", "internal/runtime/agent", modulePrefix + "internal/modules/kb"},
		{"Rule 10: runtime/agent imports compose", "internal/runtime/agent", modulePrefix + "internal/compose"},
		{"Rule 10: runtime/agent imports api", "internal/runtime/agent", modulePrefix + "internal/api/conversations"},
		{"Rule 10: runtime/agent imports server", "internal/runtime/agent", modulePrefix + "internal/server"},
		{"Rule 10: runtime/agent imports bootstrap", "internal/runtime/agent", modulePrefix + "internal/bootstrap"},
		{"Rule 10: runtime/agent imports huma", "internal/runtime/agent", "github.com/danielgtaylor/huma/v2"},
		{"Rule 10: runtime/agent imports chi", "internal/runtime/agent", "github.com/go-chi/chi/v5"},
		{"Rule 1b: config imports core", "internal/config", modulePrefix + "internal/core/auth"},
		{"Rule 1b: config imports platform/db", "internal/config", modulePrefix + "internal/platform/db"},
		{"Rule 1b: config imports pgx", "internal/config", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 1b: config imports chi", "internal/config", "github.com/go-chi/chi/v5"},
		{"Rule 1b: evalkit imports modules", "internal/evalkit", modulePrefix + "internal/modules/kb"},
		{"Rule 1b: osdkgen imports pgx", "internal/osdkgen", "github.com/jackc/pgx/v5"},
		{"Rule 0: production imports testkernel", "internal/core/ops", modulePrefix + "internal/testkernel"},
		{"Rule 0: testkernel imports modules", "internal/testkernel", modulePrefix + "internal/modules/kb"},
		{"Rule 0b: unclassified internal top-level dir", "internal/shadowpkg", "context"},
		{"Rule 10b: unclassified internal/runtime subdir", "internal/runtime/shadowrunner", modulePrefix + "internal/modules/kb"},
		{"Rule 7d: unclassified cmd binary", "cmd/fdbase-shadow", "github.com/jackc/pgx/v5/pgxpool"},
		{"Rule 8b: unclassified internal/api pkg imports compose", "internal/api/compute", modulePrefix + "internal/compose"},
		{"Rule 8b: unclassified internal/api pkg imports modules", "internal/api/compute", modulePrefix + "internal/modules/tables"},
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
		{"fdbased imports bootstrap", "cmd/fdbased", modulePrefix + "internal/bootstrap"},
		{"fdbased imports config", "cmd/fdbased", modulePrefix + "internal/config"},
		{"fdbase-updater imports platform/updater", "cmd/fdbase-updater", modulePrefix + "internal/platform/updater"},
		{"fdbase-updater imports config", "cmd/fdbase-updater", modulePrefix + "internal/config"},
		{"fdbase-wasm-worker imports extsdk", "cmd/fdbase-wasm-worker", modulePrefix + "pkg/extsdk"},
		{"ext/runtime imports extsdk", "internal/ext/runtime", modulePrefix + "pkg/extsdk"},
		{"ext/runtime imports platform", "internal/ext/runtime", modulePrefix + "internal/platform/jobs"},
		{"ext/wire imports extsdk", "internal/ext/wire", modulePrefix + "pkg/extsdk"},
		{"ext/wire imports websocket", "internal/ext/wire", "github.com/coder/websocket"},
		{"ext/registry imports ext/runtime", "internal/ext/registry", modulePrefix + "internal/ext/runtime"},
		{"core/ops imports ext/contracts", "internal/core/ops", modulePrefix + "internal/ext/contracts"},
		{"core/approvals imports ext/contracts", "internal/core/approvals", modulePrefix + "internal/ext/contracts"},
		{"modules/projects imports ext/contracts", "internal/modules/projects", modulePrefix + "internal/ext/contracts"},
		{"ext/contracts imports stdlib", "internal/ext/contracts", "context"},
		{"ext/contracts imports pgx", "internal/ext/contracts", "github.com/jackc/pgx/v5"},
		{"ext/imcard imports extsdk", "internal/ext/imcard", modulePrefix + "pkg/extsdk"},
		{"ext/imcard imports platform/crypto", "internal/ext/imcard", modulePrefix + "internal/platform/crypto"},
		{"ext/contracts imports platform/drivers", "internal/ext/contracts", modulePrefix + "internal/platform/drivers"},
		{"runtime/agent imports ext/contracts", "internal/runtime/agent", modulePrefix + "internal/ext/contracts"},
		{"runtime/agent imports core/gateway", "internal/runtime/agent", modulePrefix + "internal/core/gateway"},
		{"runtime/agent imports platform/drivers", "internal/runtime/agent", modulePrefix + "internal/platform/drivers"},
		{"runtime/agent imports platform/textutil", "internal/runtime/agent", modulePrefix + "internal/platform/textutil"},
	}

	for _, tc := range allowedCases {
		if reason := checkImportViolation(tc.srcPkg, tc.imp); reason != "" {
			t.Errorf("%s: expected allowed import %s -> %s, got violation: %s", tc.name, tc.srcPkg, tc.imp, reason)
		}
	}
}

// conversationsExternalImportAllowlist is PERMANENTLY LOCKED AT ZERO after Stage 3 physical excision.
// No Go file anywhere under server/ may import internal/modules/conversations.
var conversationsExternalImportAllowlist = map[string]bool{}

func checkConversationsExternalImport(relFile, importPath string) string {
	relFile = filepath.ToSlash(strings.Trim(relFile, "/"))
	if !strings.HasPrefix(importPath, modulePrefix) {
		return ""
	}
	relImport := strings.TrimPrefix(importPath, modulePrefix)
	if relImport != "internal/modules/conversations" && !strings.HasPrefix(relImport, "internal/modules/conversations/") {
		return ""
	}
	if conversationsExternalImportAllowlist[relFile] {
		return ""
	}
	return fmt.Sprintf("ADR-0006 Stage 3 ratchet: %s must not import excised %s (use internal/ext/contracts or internal/runtime/agent)", relFile, relImport)
}

// TestConversationsModuleExternalImportRatchet locks the ADR-0006 P1 surgical split so no external
// package outside the explicit shrink-only transition allowlist may import internal/modules/conversations.
func TestConversationsModuleExternalImportRatchet(t *testing.T) {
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
			relSlash := filepath.ToSlash(relFile)
			f, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
			if err != nil {
				return fmt.Errorf("parse %s: %w", relSlash, err)
			}
			filesScanned++
			for _, imp := range f.Imports {
				impPath, err := strconv.Unquote(imp.Path.Value)
				if err != nil {
					return fmt.Errorf("unquote import in %s: %w", relSlash, err)
				}
				if reason := checkConversationsExternalImport(relSlash, impPath); reason != "" {
					violations = append(violations, reason)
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
		t.Fatalf("conversations external import ratchet violations (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}

	// Negative self-tests: decoupled packages must NEVER re-import internal/modules/conversations.
	convImp := modulePrefix + "internal/modules/conversations"
	forbiddenFiles := []string{
		"internal/compose/aiwiring/ai_wiring.go",
		"internal/compose/aiwiring/rooms_runner.go",
		"internal/compose/aiwiring/context_pack.go",
		"internal/compose/aiwiring/hitl_waiter.go",
		"internal/compose/aiwiring/skills_loader.go",
		"internal/compose/apibridge/apibridge.go",
		"internal/compose/providers/conversations.go",
		"internal/compose/providers/register.go",
		"internal/compose/search_resolve.go",
		"internal/compose/workflowexec/executor.go",
		"internal/compose/toolproviders/kb.go",
		"internal/compose/toolproviders/conversations.go",
		"internal/compose/toolproviders/resolve.go",
		"internal/compose/toolproviders/shared.go",
		"internal/compose/tools.go",
		"internal/compose/mcp.go",
		"internal/compose/clusterbridge/bridge.go",
		"internal/compose/providers/mcp_builtin.go",
		"internal/bootstrap/daemon.go",
		"internal/bootstrap/runtime_helpers.go",
		"internal/bootstrap/slices_foundation.go",
		"internal/api/agent/routes.go",
		"internal/api/fabric/routes.go",
		"internal/runtime/agent/runner.go",
	}
	for _, f := range forbiddenFiles {
		if reason := checkConversationsExternalImport(f, convImp); reason == "" {
			t.Errorf("expected ratchet violation for %s importing %s, got none", f, convImp)
		}
	}

	// Negative self-test: even formerly allowlisted files must now fail the Stage 3 zero-allowlist ratchet.
	for _, f := range []string{"internal/bootstrap/daemon.go", "internal/api/conversations/routes.go"} {
		if reason := checkConversationsExternalImport(f, convImp); reason == "" {
			t.Errorf("expected Stage 3 ratchet violation for %s importing %s, got none", f, convImp)
		}
	}
}
