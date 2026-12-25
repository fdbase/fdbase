package contract_test

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/contract"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	// server/internal/ext/contract -> repo root is 4 levels up
	return filepath.Clean(filepath.Join(wd, "..", "..", "..", ".."))
}

func TestContractSchemaParityWithRuntimeRegistries(t *testing.T) {
	schema := contract.Generate()

	// 1. Core version must match repo root VERSION file.
	verRaw, err := os.ReadFile(filepath.Join(repoRoot(t), "VERSION"))
	if err != nil {
		t.Fatalf("read VERSION: %v", err)
	}
	wantVer := strings.TrimSpace(string(verRaw))
	if schema.CoreVersion != wantVer {
		t.Fatalf("core_version = %q, want %q (from VERSION file)", schema.CoreVersion, wantVer)
	}

	// 2. Every canonical table field type and alias must match tables.NormalizeFieldType / tables.IsValidFieldType.
	if len(schema.TableFieldTypes.Canonical) != 20 {
		t.Fatalf("expected 20 canonical table field types, got %d", len(schema.TableFieldTypes.Canonical))
	}
	for _, ft := range schema.TableFieldTypes.Canonical {
		if !tables.IsValidFieldType(ft) {
			t.Errorf("canonical field type %q rejected by tables.IsValidFieldType", ft)
		}
		if got := tables.NormalizeFieldType(ft); got != ft {
			t.Errorf("tables.NormalizeFieldType(%q) = %q, want self", ft, got)
		}
	}
	for alias, target := range schema.TableFieldTypes.Aliases {
		if got := tables.NormalizeFieldType(alias); got != target {
			t.Errorf("alias %q: tables.NormalizeFieldType = %q, want %q", alias, got, target)
		}
	}

	// 3. All 7 view kinds must match tables.IsValidViewKind.
	if len(schema.TableViewKinds) != 7 {
		t.Fatalf("expected 7 table view kinds, got %d", len(schema.TableViewKinds))
	}
	for _, vk := range schema.TableViewKinds {
		if !tables.IsValidViewKind(vk) {
			t.Errorf("view kind %q rejected by tables.IsValidViewKind", vk)
		}
	}

	// 4. Formula functions must match tables.FormulaFunctionsCatalog() 1:1 (including FX 3..4 args).
	liveCatalog := tables.FormulaFunctionsCatalog()
	if len(schema.FormulaFunctions) != len(liveCatalog) {
		t.Fatalf("formula_functions count = %d, live tables.FormulaFunctionsCatalog = %d", len(schema.FormulaFunctions), len(liveCatalog))
	}
	byName := make(map[string]contract.FormulaFunctionContract, len(schema.FormulaFunctions))
	for _, fn := range schema.FormulaFunctions {
		byName[fn.Name] = fn
	}
	for _, live := range liveCatalog {
		got, ok := byName[live.Name]
		if !ok {
			t.Errorf("formula function %q present in tables.FormulaFunctionsCatalog but missing from contract-schema", live.Name)
			continue
		}
		if got.Signature != live.Signature || got.Category != live.Category {
			t.Errorf("formula function %q drifted: schema=(%q,%q) live=(%q,%q)", live.Name, got.Signature, got.Category, live.Signature, live.Category)
		}
	}
	fx, ok := byName["FX"]
	if !ok || fx.MinArgs != 3 || fx.MaxArgs != 4 {
		t.Fatalf("FX formula contract = %+v, want MinArgs=3 MaxArgs=4", fx)
	}

	// 5. Wire RPC methods must match extwire.CanonicalPrimitives() and contain connector methods.
	for _, reqMethod := range []string{extwire.MethodConnectorDiscoverSchema, extwire.MethodConnectorIngestWebhook} {
		if !slices.Contains(schema.WireRPCMethods, reqMethod) {
			t.Errorf("wire_rpc_methods missing required %q", reqMethod)
		}
	}
	for _, liveMethod := range extwire.CanonicalPrimitives() {
		if !slices.Contains(schema.WireRPCMethods, liveMethod) {
			t.Errorf("wire_rpc_methods missing live primitive %q", liveMethod)
		}
	}

	// 6. Scopes, Events, and Trusted ESM 4 slots.
	if !slices.Contains(schema.Scopes, "table:write") {
		t.Errorf("scopes missing required table:write")
	}
	if !slices.Contains(schema.Events, extsdk.EventBaseFieldSchemaChanged) {
		t.Errorf("events missing required %q", extsdk.EventBaseFieldSchemaChanged)
	}
	wantSlots := []string{"table.fieldRenderer", "table.view", "table.recordSidebar", "table.dataSource"}
	if !slices.Equal(schema.TrustedESMSlots, wantSlots) {
		t.Fatalf("trusted_esm_slots = %v, want %v", schema.TrustedESMSlots, wantSlots)
	}
}

// TestContractSchemaDrift verifies docs/contract-schema.json on disk is byte-for-byte
// identical to contract.MarshalIndentJSON(). Run `make contract-schema-update` when
// intentionally changing any core contract registry.
func TestContractSchemaDrift(t *testing.T) {
	want, err := contract.MarshalIndentJSON()
	if err != nil {
		t.Fatalf("MarshalIndentJSON: %v", err)
	}
	target := filepath.Join(repoRoot(t), "docs", "contract-schema.json")
	if os.Getenv("UPDATE_CONTRACT_SCHEMA") == "1" {
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			t.Fatalf("mkdir docs: %v", err)
		}
		if err := os.WriteFile(target, want, 0o644); err != nil {
			t.Fatalf("write %s: %v", target, err)
		}
		return
	}
	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read %s: %v (run `make contract-schema-update` to generate)", target, err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("docs/contract-schema.json has drifted from core registries!\nRun `make contract-schema-update` to regenerate docs/contract-schema.json.")
	}
}
