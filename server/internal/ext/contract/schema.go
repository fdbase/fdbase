package contract

import (
	"encoding/json"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// SchemaVersion identifies the machine-readable three-repo SSOT contract schema format.
	SchemaVersion = "fdbase.contract-schema/v1"
)

// TableFieldTypesContract enumerates the canonical FDBase table field types and
// client/connector compatibility aliases normalized by tables.NormalizeFieldType.
type TableFieldTypesContract struct {
	Canonical []string          `json:"canonical"`
	Aliases   map[string]string `json:"aliases"`
}

// FormulaFunctionContract describes a single whitelisted formula sandbox function,
// including exact argument count bounds (-1 for variadic max_args).
type FormulaFunctionContract struct {
	Name      string `json:"name"`
	MinArgs   int    `json:"min_args"`
	MaxArgs   int    `json:"max_args"`
	Signature string `json:"signature"`
	Category  string `json:"category"`
}

// ContractSchema is the Single Source of Truth (SSOT) exported by the FDBase core repository
// and consumed by fdbase-plugins, fdbase-templates, and fdbase-conformance to eliminate
// cross-repository contract drift.
type ContractSchema struct {
	SchemaVersion    string                    `json:"schema_version"`
	CoreVersion      string                    `json:"core_version"`
	HostSDKVersion   string                    `json:"host_sdk_version"`
	TableFieldTypes  TableFieldTypesContract   `json:"table_field_types"`
	TableViewKinds   []string                  `json:"table_view_kinds"`
	FormulaFunctions []FormulaFunctionContract `json:"formula_functions"`
	WireRPCMethods   []string                  `json:"wire_rpc_methods"`
	Scopes           []string                  `json:"scopes"`
	Events           []string                  `json:"events"`
	TrustedESMSlots  []string                  `json:"trusted_esm_slots"`
	StandardUISlots  []string                  `json:"standard_ui_slots"`
}

// NormalizeCoreVersion strips leading "v" and trailing "-dev" so local dev builds and
// ldflags-injected release builds emit the identical canonical core SemVer.
func NormalizeCoreVersion(raw string) string {
	v := strings.TrimSpace(raw)
	v = strings.TrimPrefix(v, "v")
	v = strings.TrimSuffix(v, "-dev")
	if v == "" {
		return "0.3.0"
	}
	return v
}

// CanonicalTableFieldTypes returns all 20 canonical FDBase table field types.
func CanonicalTableFieldTypes() []string {
	return []string{
		"text",
		"long_text",
		"number",
		"currency",
		"percent",
		"date",
		"datetime",
		"checkbox",
		"single_select",
		"multi_select",
		"url",
		"email",
		"user",
		"attachment",
		"auto_number",
		"link",
		"lookup",
		"rollup",
		"formula",
		"ai",
	}
}

// TableFieldTypeAliases returns the compatibility alias map matching tables.NormalizeFieldType.
func TableFieldTypeAliases() map[string]string {
	return map[string]string{
		"bool":         "checkbox",
		"boolean":      "checkbox",
		"button":       "text",
		"created_by":   "user",
		"created_time": "datetime",
		"float":        "number",
		"int":          "number",
		"integer":      "number",
		"json":         "long_text",
		"object_ref":   "link",
		"phone":        "text",
		"rating":       "number",
		"relation":     "link",
		"select":       "single_select",
		"string":       "text",
		"timestamp":    "datetime",
		"timestamptz":  "datetime",
		"updated_by":   "user",
		"updated_time": "datetime",
		"uri":          "url",
	}
}

// CanonicalTableViewKinds returns the 7 canonical FDBase table view kinds.
func CanonicalTableViewKinds() []string {
	return []string{
		"grid",
		"kanban",
		"calendar",
		"gallery",
		"form",
		"gantt",
		"dashboard",
	}
}

// CanonicalTrustedESMSlots returns the 4 canonical in-table Tier 1.5 Trusted ESM extension slots.
func CanonicalTrustedESMSlots() []string {
	return []string{
		"table.fieldRenderer",
		"table.view",
		"table.recordSidebar",
		"table.dataSource",
	}
}

// CanonicalFormulaFunctions returns all 29 whitelisted formula sandbox functions with exact
// arity constraints (max_args = -1 denotes variadic).
func CanonicalFormulaFunctions() []FormulaFunctionContract {
	return []FormulaFunctionContract{
		{Name: "FX", MinArgs: 3, MaxArgs: 4, Signature: "FX(amount, from, to[, lockDate])", Category: "finance"},
		{Name: "ROUND", MinArgs: 1, MaxArgs: 2, Signature: "ROUND(num[, places])", Category: "math"},
		{Name: "ABS", MinArgs: 1, MaxArgs: 1, Signature: "ABS(num)", Category: "math"},
		{Name: "CEIL", MinArgs: 1, MaxArgs: 1, Signature: "CEIL(num)", Category: "math"},
		{Name: "FLOOR", MinArgs: 1, MaxArgs: 1, Signature: "FLOOR(num)", Category: "math"},
		{Name: "MIN", MinArgs: 1, MaxArgs: -1, Signature: "MIN(a, b, ...)", Category: "math"},
		{Name: "MAX", MinArgs: 1, MaxArgs: -1, Signature: "MAX(a, b, ...)", Category: "math"},
		{Name: "SUM", MinArgs: 1, MaxArgs: -1, Signature: "SUM(a, b, ...)", Category: "math"},
		{Name: "AVG", MinArgs: 1, MaxArgs: -1, Signature: "AVG(a, b, ...)", Category: "math"},
		{Name: "COUNT", MinArgs: 1, MaxArgs: -1, Signature: "COUNT(a, ...)", Category: "logic"},
		{Name: "IF", MinArgs: 3, MaxArgs: 3, Signature: "IF(cond, thenVal, elseVal)", Category: "logic"},
		{Name: "COALESCE", MinArgs: 1, MaxArgs: -1, Signature: "COALESCE(a, b, ...)", Category: "logic"},
		{Name: "EMPTY", MinArgs: 1, MaxArgs: 1, Signature: "EMPTY(val)", Category: "logic"},
		{Name: "CONCAT", MinArgs: 1, MaxArgs: -1, Signature: "CONCAT(a, b, ...)", Category: "text"},
		{Name: "LEN", MinArgs: 1, MaxArgs: 1, Signature: "LEN(val)", Category: "text"},
		{Name: "UPPER", MinArgs: 1, MaxArgs: 1, Signature: "UPPER(str)", Category: "text"},
		{Name: "LOWER", MinArgs: 1, MaxArgs: 1, Signature: "LOWER(str)", Category: "text"},
		{Name: "TRIM", MinArgs: 1, MaxArgs: 1, Signature: "TRIM(str)", Category: "text"},
		{Name: "CONTAINS", MinArgs: 2, MaxArgs: 2, Signature: "CONTAINS(haystack, needle)", Category: "text"},
		{Name: "REPLACE", MinArgs: 3, MaxArgs: 3, Signature: "REPLACE(str, old, new)", Category: "text"},
		{Name: "LEFT", MinArgs: 2, MaxArgs: 2, Signature: "LEFT(str, n)", Category: "text"},
		{Name: "RIGHT", MinArgs: 2, MaxArgs: 2, Signature: "RIGHT(str, n)", Category: "text"},
		{Name: "TODAY", MinArgs: 0, MaxArgs: 0, Signature: "TODAY()", Category: "date"},
		{Name: "NOW", MinArgs: 0, MaxArgs: 0, Signature: "NOW()", Category: "date"},
		{Name: "DATEDIFF", MinArgs: 2, MaxArgs: 3, Signature: "DATEDIFF(start, end[, unit])", Category: "date"},
		{Name: "DATEADD", MinArgs: 2, MaxArgs: 3, Signature: "DATEADD(date, amount[, unit])", Category: "date"},
		{Name: "YEAR", MinArgs: 1, MaxArgs: 1, Signature: "YEAR(date)", Category: "date"},
		{Name: "MONTH", MinArgs: 1, MaxArgs: 1, Signature: "MONTH(date)", Category: "date"},
		{Name: "DAY", MinArgs: 1, MaxArgs: 1, Signature: "DAY(date)", Category: "date"},
	}
}

// CanonicalScopes returns the sorted list of canonical FDBase RBAC/extension scopes.
func CanonicalScopes() []string {
	scopes := []string{
		"approval:create",
		"approval:decide",
		"conv:read",
		"conv:write",
		"events:emit",
		"events:read",
		"ext:manage",
		"kb:read",
		imcard.ScopeKBWriteOwnProvider,
		"org:admin",
		"space:admin",
		"space:delete",
		"space:read",
		"space:write",
		"table:read",
		"table:schema",
		"table:write",
	}
	return dedupeSorted(scopes)
}

// CanonicalEvents returns the sorted union of all standard and synergy CloudEvents v1.0 event types.
func CanonicalEvents() []string {
	all := make([]string, 0, 32)
	all = append(all, extsdk.StandardEventTypes()...)
	all = append(all, extsdk.EventBaseRecordDeleted)
	all = append(all, extsdk.SynergyEventTypes()...)
	return dedupeSorted(all)
}

// Generate dynamically constructs the canonical ContractSchema from live core registries.
func Generate() ContractSchema {
	wireMethods := dedupeSorted(extwire.CanonicalPrimitives())
	return ContractSchema{
		SchemaVersion:  SchemaVersion,
		CoreVersion:    NormalizeCoreVersion(config.Version),
		HostSDKVersion: extmanifest.DefaultHostSDKVersion,
		TableFieldTypes: TableFieldTypesContract{
			Canonical: CanonicalTableFieldTypes(),
			Aliases:   TableFieldTypeAliases(),
		},
		TableViewKinds:   CanonicalTableViewKinds(),
		FormulaFunctions: CanonicalFormulaFunctions(),
		WireRPCMethods:   wireMethods,
		Scopes:           CanonicalScopes(),
		Events:           CanonicalEvents(),
		TrustedESMSlots:  CanonicalTrustedESMSlots(),
		StandardUISlots:  extsdk.StandardUISlots(),
	}
}

// MarshalIndentJSON serializes Generate() into canonical deterministic pretty-printed JSON
// with a trailing newline suitable for committing to docs/contract-schema.json.
func MarshalIndentJSON() ([]byte, error) {
	raw, err := json.MarshalIndent(Generate(), "", "  ")
	if err != nil {
		return nil, err
	}
	return append(raw, '\n'), nil
}

func dedupeSorted(items []string) []string {
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, s := range items {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}
