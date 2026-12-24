package gateway_test

import (
	"bufio"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

const (
	gatewayL1MaxNonTestLOC          = 11000
	llmProvidersMaxFileNonTestLOC   = 1000
	llmProvidersTranslateMaxFileLOC = 900
	fdbaseServerModulePrefix        = "github.com/realchendahuang/fdbase/server/"
)

func serverInternalRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("failed to resolve caller path")
	}
	// file = <repo>/server/internal/core/gateway/l1_boundary_ratchet_test.go
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
}

func countFileLines(t *testing.T, path string) int {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	lines := 0
	for sc.Scan() {
		lines++
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("scan %s: %v", path, err)
	}
	return lines
}

// TestL2LLMProvidersImportBoundaryRatchet enforces Audit 4.4 / Issue #64:
// server/internal/platform/llmproviders (and all its subpackages) is a pure L2
// protocol adapter package and must NEVER import internal/core/*, internal/modules/*,
// or github.com/jackc/pgx*.
func TestL2LLMProvidersImportBoundaryRatchet(t *testing.T) {
	internalRoot := serverInternalRoot(t)
	lpRoot := filepath.Join(internalRoot, "platform", "llmproviders")

	fset := token.NewFileSet()
	var violations []string
	var scanned int

	err := filepath.WalkDir(lpRoot, func(path string, d fs.DirEntry, walkErr error) error {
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
		scanned++
		f, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(internalRoot, path)
		for _, imp := range f.Imports {
			impPath, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				return err
			}
			relImp := strings.TrimPrefix(impPath, fdbaseServerModulePrefix)
			switch {
			case strings.HasPrefix(impPath, "github.com/jackc/pgx"):
				violations = append(violations, rel+" imports forbidden DB driver "+impPath)
			case strings.HasPrefix(impPath, fdbaseServerModulePrefix) && (relImp == "internal/core" || strings.HasPrefix(relImp, "internal/core/")):
				violations = append(violations, rel+" imports forbidden L1 package "+impPath)
			case strings.HasPrefix(impPath, fdbaseServerModulePrefix) && (relImp == "internal/modules" || strings.HasPrefix(relImp, "internal/modules/")):
				violations = append(violations, rel+" imports forbidden L3 module "+impPath)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", lpRoot, err)
	}
	if scanned == 0 {
		t.Fatalf("expected non-test Go files under %s, found 0", lpRoot)
	}
	if len(violations) > 0 {
		t.Fatalf("L2 platform/llmproviders import boundary violations:\n  - %s", strings.Join(violations, "\n  - "))
	}
}

// TestL1CoreGatewayLOCRatchet enforces Audit 4.4 / Issue #64:
// server/internal/core/gateway must remain a slim L1 microkernel with total
// non-test LOC strictly <= 11,000 (down from ~17.3k LOC).
func TestL1CoreGatewayLOCRatchet(t *testing.T) {
	internalRoot := serverInternalRoot(t)
	gwRoot := filepath.Join(internalRoot, "core", "gateway")

	total := 0
	err := filepath.WalkDir(gwRoot, func(path string, d fs.DirEntry, walkErr error) error {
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
		total += countFileLines(t, path)
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", gwRoot, err)
	}
	if total == 0 {
		t.Fatalf("expected non-test Go files under %s, counted 0 lines", gwRoot)
	}
	if total > gatewayL1MaxNonTestLOC {
		t.Fatalf("core/gateway non-test LOC ratchet exceeded: got %d, max allowed %d", total, gatewayL1MaxNonTestLOC)
	}
	t.Logf("core/gateway non-test LOC = %d (ceiling %d)", total, gatewayL1MaxNonTestLOC)
}

// TestL2LLMProvidersFileSizeRatchet enforces Audit 4.4 / Issue #64:
// no single non-test Go file in server/internal/platform/llmproviders may exceed
// 1,000 LOC (and translate_*.go files must stay <= 900 LOC to prevent monolith re-growth).
func TestL2LLMProvidersFileSizeRatchet(t *testing.T) {
	internalRoot := serverInternalRoot(t)
	lpRoot := filepath.Join(internalRoot, "platform", "llmproviders")

	var violations []string
	var scanned int

	err := filepath.WalkDir(lpRoot, func(path string, d fs.DirEntry, walkErr error) error {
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
		scanned++
		lines := countFileLines(t, path)
		rel, _ := filepath.Rel(internalRoot, path)
		if lines > llmProvidersMaxFileNonTestLOC {
			violations = append(violations, rel+" has "+strconv.Itoa(lines)+" LOC (max "+strconv.Itoa(llmProvidersMaxFileNonTestLOC)+")")
		}
		if strings.HasPrefix(d.Name(), "translate_") && lines > llmProvidersTranslateMaxFileLOC {
			violations = append(violations, rel+" has "+strconv.Itoa(lines)+" LOC (translate_* max "+strconv.Itoa(llmProvidersTranslateMaxFileLOC)+")")
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", lpRoot, err)
	}
	if scanned == 0 {
		t.Fatalf("expected non-test Go files under %s, found 0", lpRoot)
	}
	if len(violations) > 0 {
		t.Fatalf("platform/llmproviders file size ratchet violations:\n  - %s", strings.Join(violations, "\n  - "))
	}
}
