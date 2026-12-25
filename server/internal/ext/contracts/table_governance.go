package contracts

import (
	"context"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// TokenIDTableGovernanceProvider is the canonical Cordis capability token ID for the
// Layer 2 TableGovernanceProvider SPI wired by compose/ontologywire into modules/tables.
const TokenIDTableGovernanceProvider = "mod.svc.ontology.table_governance_provider"

// TableApprovalRule binds a table field mutation or Kinetic ActionType to L1 core/approvals
// HITL gating rules evaluated prior to direct persistence.
type TableApprovalRule struct {
	ActionID            string   `json:"action_id,omitempty"`
	Fields              []string `json:"fields,omitempty"`
	AlwaysRequire       bool     `json:"always_require,omitempty"`
	RequireApprovalWhen string   `json:"require_approval_when,omitempty"`
	ApproverRoles       []string `json:"approver_roles,omitempty"`
}

// TableGovernancePolicy holds the effective Ontology dynamic security (OSP/PSP) and HITL
// approval governance rules bound to a single `(spaceID, tableSlug)`.
//
// Consumed by `internal/modules/tables` together with `pkg/extsdk/policy` so Web UI,
// `/api/v1/tables/*` REST API, MCP Tools, and Ontology OSDK enforce one identical zero-trust
// policy without any cross-module Go imports or cross-table SQL.
type TableGovernancePolicy struct {
	OrgID              string                   `json:"org_id,omitempty"`
	SpaceID            string                   `json:"space_id"`
	TableSlug          string                   `json:"table_slug"`
	OntologyNamespace  string                   `json:"ontology_namespace,omitempty"`
	ObjectTypeID       string                   `json:"object_type_id,omitempty"`
	RowFilter          string                   `json:"row_filter,omitempty"`
	PropertyMasks      []extsdk.PropertyMaskDef `json:"property_masks,omitempty"`
	ApprovalLockFields []string                 `json:"approval_lock_fields,omitempty"`
	ApprovalRules      []TableApprovalRule      `json:"approval_rules,omitempty"`
	PolicyVersion      string                   `json:"policy_version,omitempty"`
	UpdatedAt          time.Time                `json:"updated_at,omitempty"`
}

// IsEmpty reports whether the policy defines no OSP row filter, no PSP property masks,
// and no HITL approval locks or rules.
func (p *TableGovernancePolicy) IsEmpty() bool {
	if p == nil {
		return true
	}
	return strings.TrimSpace(p.RowFilter) == "" &&
		len(p.PropertyMasks) == 0 &&
		len(p.ApprovalLockFields) == 0 &&
		len(p.ApprovalRules) == 0
}

// HasApprovalLock reports whether mutating fieldKey is gated by ApprovalLockFields or any
// ApprovalRule in this governance policy.
func (p *TableGovernancePolicy) HasApprovalLock(fieldKey string) bool {
	if p == nil || strings.TrimSpace(fieldKey) == "" {
		return false
	}
	for _, f := range p.ApprovalLockFields {
		if f == fieldKey {
			return true
		}
	}
	for _, rule := range p.ApprovalRules {
		if len(rule.Fields) == 0 && (rule.AlwaysRequire || strings.TrimSpace(rule.RequireApprovalWhen) != "") {
			return true
		}
		for _, f := range rule.Fields {
			if f == fieldKey {
				return true
			}
		}
	}
	return false
}

// Clone returns an isolated copy of TableGovernancePolicy so callers or in-memory caches
// cannot mutate shared slice backing arrays.
func (p *TableGovernancePolicy) Clone() *TableGovernancePolicy {
	if p == nil {
		return nil
	}
	cp := *p
	if len(p.PropertyMasks) > 0 {
		cp.PropertyMasks = make([]extsdk.PropertyMaskDef, len(p.PropertyMasks))
		copy(cp.PropertyMasks, p.PropertyMasks)
	}
	if len(p.ApprovalLockFields) > 0 {
		cp.ApprovalLockFields = make([]string, len(p.ApprovalLockFields))
		copy(cp.ApprovalLockFields, p.ApprovalLockFields)
	}
	if len(p.ApprovalRules) > 0 {
		cp.ApprovalRules = make([]TableApprovalRule, len(p.ApprovalRules))
		for i, r := range p.ApprovalRules {
			rc := r
			if len(r.Fields) > 0 {
				rc.Fields = make([]string, len(r.Fields))
				copy(rc.Fields, r.Fields)
			}
			if len(r.ApproverRoles) > 0 {
				rc.ApproverRoles = make([]string, len(r.ApproverRoles))
				copy(rc.ApproverRoles, r.ApproverRoles)
			}
			cp.ApprovalRules[i] = rc
		}
	}
	return &cp
}

// TableGovernanceProvider is the narrow Layer 2 SPI contract implemented by `internal/modules/ontology`
// (wired via `internal/compose/ontologywire` over Cordis `Token[T]`) and injected into
// `internal/modules/tables` so `tables` has ZERO direct import of `internal/modules/ontology`
// and ZERO direct SQL against `ontology_*` tables (strictly satisfying Rule 5 & Rule 9b).
//
// When nil (ontology module disabled or unmounted), callers degrade gracefully to Space ACL.
type TableGovernanceProvider interface {
	// GetTableGovernancePolicy resolves the effective OSP/PSP/HITL governance policy bound to
	// `(spaceID, tableSlug)`. Returns `(nil, nil)` when no Ontology policy binds this table.
	GetTableGovernancePolicy(ctx context.Context, spaceID, tableSlug string) (*TableGovernancePolicy, error)
}

// TableGovernanceProviderFunc adapts a plain function to TableGovernanceProvider.
type TableGovernanceProviderFunc func(ctx context.Context, spaceID, tableSlug string) (*TableGovernancePolicy, error)

// GetTableGovernancePolicy implements TableGovernanceProvider.
func (fn TableGovernanceProviderFunc) GetTableGovernancePolicy(ctx context.Context, spaceID, tableSlug string) (*TableGovernancePolicy, error) {
	if fn == nil {
		return nil, nil
	}
	return fn(ctx, spaceID, tableSlug)
}
