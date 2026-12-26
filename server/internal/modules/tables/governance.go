package tables

import (
	"context"
	"fmt"
	"strings"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

// CapTableGovernanceProvider is the typed Cordis DI token for Layer 2 TableGovernanceProvider.
var CapTableGovernanceProvider = extruntime.NewToken[contracts.TableGovernanceProvider](contracts.TokenIDTableGovernanceProvider, "v2")

type (
	principalCtxKey         struct{}
	systemGovBypassCtxKey   struct{}
	approvedExecutionCtxKey struct{}
)

// WithPrincipal attaches an extsdk.Principal to ctx for unified OSP/PSP enforcement across
// Web UI, `/api/v1/tables/*`, MCP Tools, and Ontology OSDK.
func WithPrincipal(ctx context.Context, p extsdk.Principal) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, principalCtxKey{}, p)
}

// PrincipalFromContext resolves the caller's extsdk.Principal from ctx, falling back automatically
// to L1 core/auth.PrincipalFromContext when present.
func PrincipalFromContext(ctx context.Context) (extsdk.Principal, bool) {
	if ctx == nil {
		return extsdk.Principal{}, false
	}
	if p, ok := ctx.Value(principalCtxKey{}).(extsdk.Principal); ok {
		return p, true
	}
	if ap, ok := coreauth.PrincipalFromContext(ctx); ok {
		return extsdk.Principal{
			UserID: ap.User.ID,
			OrgID:  ap.Org.ID,
			Role:   ap.User.Role,
			Scopes: append([]string(nil), ap.Scopes...),
			Attrs:  ap.CloneAttrs(),
		}, true
	}
	return extsdk.Principal{}, false
}

// WithSystemGovernanceBypass marks ctx for trusted internal engine routines (e.g. formula recalc,
// physical promotion, approved batch commit) that must read full internal state without OSP/PSP.
func WithSystemGovernanceBypass(ctx context.Context) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, systemGovBypassCtxKey{}, true)
}

func isSystemGovernanceBypass(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, _ := ctx.Value(systemGovBypassCtxKey{}).(bool)
	return v
}

// WithApprovedExecution attaches a verified L1 core/approvals ApprovalID to ctx so the
// ApprovalHook callback can commit a previously staged locked-field batch atomically.
func WithApprovedExecution(ctx context.Context, approvalID string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, approvedExecutionCtxKey{}, strings.TrimSpace(approvalID))
}

// ApprovedExecutionFromContext returns the verified ApprovalID attached via WithApprovedExecution.
func ApprovedExecutionFromContext(ctx context.Context) (string, bool) {
	if ctx == nil {
		return "", false
	}
	id, ok := ctx.Value(approvedExecutionCtxKey{}).(string)
	if !ok || strings.TrimSpace(id) == "" {
		return "", false
	}
	return id, true
}

func policyFieldTypeForTableField(f Field) string {
	switch NormalizeFieldType(f.Type) {
	case FieldTypeNumber, FieldTypePercent:
		return "number"
	case FieldTypeAutoNumber:
		return "integer"
	case FieldTypeCurrency:
		return "currency"
	case FieldTypeCheckbox:
		return "boolean"
	case FieldTypeDate:
		return "date"
	case FieldTypeDateTime:
		return "datetime"
	case FieldTypeSingleSelect:
		return "single_select"
	case FieldTypeMultiSelect:
		return "multi_select"
	default:
		return "text"
	}
}

func buildOSPCompileOptions(schema TableWithSchema) policy.CompileOptions {
	fieldTypes := make(map[string]string, len(schema.Fields))
	var colMap map[string]string
	dialect := policy.DialectJSONB
	if schema.Table.StorageTier == StorageTierPhysical {
		dialect = policy.DialectPhysical
		colMap = make(map[string]string, len(schema.Fields))
	}
	for _, f := range schema.Fields {
		fieldTypes[f.FieldKey] = policyFieldTypeForTableField(f)
		if dialect == policy.DialectPhysical && isSafePhysicalColName(f.PhysicalCol) {
			colMap[f.FieldKey] = f.PhysicalCol
		}
	}
	return policy.CompileOptions{
		Dialect:           dialect,
		JSONBColumn:       "data",
		FieldTypes:        fieldTypes,
		ColumnMap:         colMap,
		IndexAlignedJSONB: dialect == policy.DialectJSONB,
	}
}

// resolveGovernance loads any Ontology governance policy bound to (spaceID, tableSlug) via the
// injected Layer 2 TableGovernanceProvider. Fails closed on provider errors.
func (s *Store) resolveGovernance(
	ctx context.Context,
	schema TableWithSchema,
) (*contracts.TableGovernancePolicy, extsdk.Principal, error) {
	if s == nil || isSystemGovernanceBypass(ctx) {
		return nil, extsdk.Principal{}, nil
	}
	prov := s.resolveGovernanceProvider()
	if prov == nil {
		return nil, extsdk.Principal{}, nil
	}
	pol, err := prov.GetTableGovernancePolicy(ctx, schema.Table.SpaceID, schema.Table.Slug)
	if err != nil {
		return nil, extsdk.Principal{}, fmt.Errorf("%w: resolve governance policy: %v", ErrForbidden, err)
	}
	if pol == nil || pol.IsEmpty() {
		return nil, extsdk.Principal{}, nil
	}
	principal, _ := PrincipalFromContext(ctx)
	return pol, principal, nil
}

// applyGovernanceOSP compiles the bound OSP rowFilter into a parameterized PG17 WHERE clause
// (supporting both Tier-1 JSONB and Tier-2 physical dialects) and AND-joins it with ExtraWhereSQL.
func (s *Store) applyGovernanceOSP(
	ctx context.Context,
	schema TableWithSchema,
	in QueryRecordsInput,
) (QueryRecordsInput, *contracts.TableGovernancePolicy, extsdk.Principal, error) {
	pol, principal, err := s.resolveGovernance(ctx, schema)
	if err != nil {
		return in, nil, extsdk.Principal{}, err
	}
	if pol == nil {
		return in, nil, principal, nil
	}
	if strings.TrimSpace(pol.RowFilter) != "" {
		opts := buildOSPCompileOptions(schema)
		compiled, cErr := policy.CompileOSPWithOptions(pol.RowFilter, opts, principal)
		if cErr != nil {
			return in, nil, principal, fmt.Errorf("%w: compile OSP rowFilter: %v", ErrForbidden, cErr)
		}
		combinedSQL, combinedArgs := policy.CombineWhereSQL(in.ExtraWhereSQL, in.ExtraWhereArgs, compiled.SQL, compiled.Args)
		in.ExtraWhereSQL = combinedSQL
		in.ExtraWhereArgs = combinedArgs
	}
	return in, pol, principal, nil
}

// applyGovernancePSPToRecord enforces PSP propertyMasks on a single Record's Data, Computed,
// and CellSources maps (never leaking masked values through evidence quotes).
func applyGovernancePSPToRecord(pol *contracts.TableGovernancePolicy, principal extsdk.Principal, rec *Record) {
	if pol == nil || len(pol.PropertyMasks) == 0 || rec == nil {
		return
	}
	merged := make(map[string]any, len(rec.Data)+len(rec.Computed))
	for k, v := range rec.Data {
		merged[k] = v
	}
	for k, v := range rec.Computed {
		if _, exists := merged[k]; !exists {
			merged[k] = v
		}
	}

	actions := policy.EvaluatePSPForObject(pol.PropertyMasks, principal, nil, merged)
	if len(actions) == 0 {
		return
	}
	maskedData, _ := policy.ApplyPSP(pol.PropertyMasks, principal, rec.Data)
	rec.Data = maskedData

	if len(rec.Computed) > 0 {
		compCopy := cloneMap(rec.Computed)
		for prop, act := range actions {
			if !act.Masked {
				continue
			}
			if _, exists := compCopy[prop]; !exists {
				continue
			}
			if act.Strip {
				delete(compCopy, prop)
			} else {
				compCopy[prop] = act.MaskValue
			}
		}
		rec.Computed = compCopy
	}
	if len(rec.CellSources) > 0 {
		srcCopy := cloneCellSources(rec.CellSources)
		for prop, act := range actions {
			if act.Masked {
				delete(srcCopy, prop)
			}
		}
		rec.CellSources = srcCopy
	}
}

func applyGovernancePSPToRecords(pol *contracts.TableGovernancePolicy, principal extsdk.Principal, records []Record) []Record {
	if pol == nil || len(pol.PropertyMasks) == 0 || len(records) == 0 {
		return records
	}
	out := make([]Record, len(records))
	copy(out, records)
	for i := range out {
		applyGovernancePSPToRecord(pol, principal, &out[i])
	}
	return out
}

// filterExportFieldsByPSP removes any column whose PSP mask requires full stripping for principal
// so neither CSV nor XLSX export headers/cells can leak restricted column names or values.
func filterExportFieldsByPSP(pol *contracts.TableGovernancePolicy, principal extsdk.Principal, fields []Field) []Field {
	if pol == nil || len(pol.PropertyMasks) == 0 {
		return fields
	}
	actions := policy.EvaluatePSP(pol.PropertyMasks, principal, nil)
	if len(actions) == 0 {
		return fields
	}
	out := make([]Field, 0, len(fields))
	for _, f := range fields {
		if act, ok := actions[f.FieldKey]; ok && act.Masked && act.Strip {
			continue
		}
		out = append(out, f)
	}
	return out
}
