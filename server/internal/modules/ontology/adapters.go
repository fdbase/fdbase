package ontology

import (
	"context"
	"encoding/json"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Typed Cordis capability tokens decoupling modules/ontology from all sibling L3 bricks.
// Zero direct imports of internal/modules/{tables,kb,collab,connectors} exist anywhere in this package.
var (
	CapService                   = extruntime.NewToken[*Service]("mod.svc.ontology", "v2")
	CapNativeTableBackend        = extruntime.NewToken[NativeTableBackend]("mod.bridge.ontology_native_table", "v2")
	CapVFSAssetBackend           = extruntime.NewToken[VFSAssetBackend]("mod.bridge.ontology_vfs_asset", "v2")
	CapExternalProjectionBackend = extruntime.NewToken[ExternalProjectionBackend]("mod.bridge.ontology_external_projection", "v2")
	CapCollabLinkBackend         = extruntime.NewToken[CollabLinkBackend]("mod.bridge.ontology_collab_link", "v2")
	CapWireActionExecutor        = extruntime.NewToken[WireActionExecutor]("mod.bridge.ontology_wire_action", "v2")
	CapWireObjectBackend         = extruntime.NewToken[WireObjectBackend]("mod.bridge.ontology_wire_object", "v2")
)

// BackingRecord is the normalized row returned by any backing source adapter
// (native_table, vfs_asset, or external_projection) before OSP/PSP enforcement.
type BackingRecord struct {
	ID         string                `json:"id"`
	BackingURI string                `json:"backing_uri,omitempty"`
	Properties map[string]any        `json:"properties"`
	Lineage    *extsdk.RecordLineage `json:"lineage,omitempty"`
	UpdatedAt  *time.Time            `json:"updated_at,omitempty"`
}

// TableQueryRequest carries optional OSP/filter parameterized SQL pushdown predicates,
// sort clauses, and pagination bounds to a NativeTableBackend implementation.
type TableQueryRequest struct {
	SpaceSlug       string
	OSPWhereSQL     string
	OSPWhereArgs    []any
	Filters         []FilterClause
	FilterWhereSQL  string
	FilterWhereArgs []any
	Sort            []SortSpec
	Limit           int
	Offset          int
	SkipTotal       bool
}

// BackingQueryPage carries one SQL-pushed page of backing records along with the exact
// pre-pagination total row count.
type BackingQueryPage struct {
	Records []BackingRecord
	Total   int
	Pushed  bool
}

// NativeTableBackend abstracts `native_table` reads and mutations without importing `modules/tables`.
type NativeTableBackend interface {
	QueryTableRows(ctx context.Context, spaceID, tableSlug string, req TableQueryRequest) ([]BackingRecord, error)
	GetTableRow(ctx context.Context, spaceID, tableSlug, recordID string) (*BackingRecord, error)
	UpsertTableRow(ctx context.Context, spaceID, tableSlug string, actor extsdk.Principal, recordID string, patch map[string]any) (*BackingRecord, error)
	DeleteTableRow(ctx context.Context, spaceID, tableSlug, recordID string, actor extsdk.Principal) error
}

// PagedNativeTableBackend is an optional extension of NativeTableBackend supporting
// single-query SQL pushdown of Filter/Sort/Limit/Offset with exact total counts.
type PagedNativeTableBackend interface {
	QueryTablePage(ctx context.Context, spaceID, tableSlug string, req TableQueryRequest) (*BackingQueryPage, error)
}

// VFSAssetBackend abstracts `vfs_asset` discovery and lookup without importing `modules/kb`.
type VFSAssetBackend interface {
	ListAssets(ctx context.Context, spaceID, spaceSlug, pathGlob string) ([]BackingRecord, error)
	GetAsset(ctx context.Context, spaceID, spaceSlug, assetIDOrPath string) (*BackingRecord, error)
}

// ProjectionQueryRequest carries optional OSP/filter SQL pushdown predicates, sort specs,
// and pagination bounds for external projections.
type ProjectionQueryRequest struct {
	OSPWhereSQL     string
	OSPWhereArgs    []any
	Filters         []FilterClause
	FilterWhereSQL  string
	FilterWhereArgs []any
	Sort            []SortSpec
	NumericProps    map[string]bool
	Limit           int
	Offset          int
}

// ExternalProjectionBackend abstracts `external_projection` materialized reads and
// approval-gated writeback outbox dispatch without importing `modules/connectors`.
type ExternalProjectionBackend interface {
	QueryProjections(ctx context.Context, spaceID, connectorSlug, sourceTable string, req ProjectionQueryRequest) ([]BackingRecord, error)
	GetProjection(ctx context.Context, spaceID, connectorSlug, sourceTable, sourcePK string) (*BackingRecord, error)
	EnqueueWriteback(ctx context.Context, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error)
}

// PagedExternalProjectionBackend is an optional extension of ExternalProjectionBackend supporting
// single-query SQL pushdown of OSP/Filter/Sort/Limit/Offset with exact total counts.
type PagedExternalProjectionBackend interface {
	QueryProjectionsPage(ctx context.Context, spaceID, connectorSlug, sourceTable string, req ProjectionQueryRequest) (*BackingQueryPage, error)
}

// KeyLookupExternalProjectionBackend is an optional extension of ExternalProjectionBackend supporting
// indexed semi-join `WHERE key = ANY($1)` lookups while preserving full RecordLineage provenance.
type KeyLookupExternalProjectionBackend interface {
	QueryProjectionsByKeys(ctx context.Context, spaceID, connectorSlug, sourceTable string, req contracts.PushdownKeysRequest) ([]BackingRecord, error)
}

type writebackTenantKey struct{}

type writebackTenantScope struct {
	OrgID   string
	SpaceID string
}

// WithWritebackTenant attaches the authoritative tenant (orgID, spaceID) to ctx
// for ExternalProjectionBackend.EnqueueWriteback adapters so they never scan spaces across orgs.
func WithWritebackTenant(ctx context.Context, orgID, spaceID string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, writebackTenantKey{}, writebackTenantScope{
		OrgID:   orgID,
		SpaceID: spaceID,
	})
}

// WritebackTenantFromContext extracts the authoritative tenant (orgID, spaceID) attached via WithWritebackTenant.
func WritebackTenantFromContext(ctx context.Context) (orgID, spaceID string, ok bool) {
	if ctx == nil {
		return "", "", false
	}
	sc, ok := ctx.Value(writebackTenantKey{}).(writebackTenantScope)
	if !ok {
		return "", "", false
	}
	return sc.OrgID, sc.SpaceID, sc.OrgID != "" || sc.SpaceID != ""
}

// CollabLinkBackend optionally mirrors `link_table` edges into the workspace backlink graph
// without importing `modules/collab`.
type CollabLinkBackend interface {
	AddBacklink(ctx context.Context, spaceID, fromURI, toURI, relation, actorID string) error
	DeleteBacklinkByURIs(ctx context.Context, spaceID, fromURI, toURI, relation string) error
	ListLinkedURIs(ctx context.Context, spaceID, fromURI, relation string) ([]string, error)
}

// BatchCollabLinkBackend is an optional extension of CollabLinkBackend that fetches outbound
// links for many source URIs in a single batch query to eliminate N+1 link traversal queries.
type BatchCollabLinkBackend interface {
	ListLinkedURIsBatch(ctx context.Context, spaceID string, fromURIs []string, relation string) (map[string][]string, error)
}

// WireActionExecutor invokes Function-Backed Kinetic ActionTypes over `ext/wire` v2 (`action.execute`)
// and optionally dispatches sidecar writebacks (`connector.writeback`).
type WireActionExecutor interface {
	ExecuteAction(ctx context.Context, slug string, req extsdk.ActionExecuteRequest) (*extsdk.ActionExecuteResponse, error)
	ExecuteConnectorWriteback(ctx context.Context, slug string, principal extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error)
}

// WireObjectBackend abstracts `wire_provider` out-of-process plugin reads and mutations
// over `ext/wire` v2 (`ontology.query`, `ontology.get`, `ontology.mutate`) without importing `internal/ext/wire`.
// Host-side modules/ontology ALWAYS enforces in-memory OSP row filtering and deterministic PSP field masking
// on every record returned by a WireObjectBackend implementation.
type WireObjectBackend interface {
	QueryWireObjects(ctx context.Context, pluginSlug string, req extsdk.OntologyQueryRequest) (*extsdk.OntologyQueryResponse, error)
	GetWireObject(ctx context.Context, pluginSlug string, req extsdk.OntologyGetRequest) (*extsdk.OntologyGetResponse, error)
	MutateWireObject(ctx context.Context, pluginSlug string, req extsdk.OntologyMutateRequest) (*extsdk.OntologyMutateResponse, error)
}

// ApprovalCreateParams describes a HITL approval gate request routed to L1 `core/approvals`.
type ApprovalCreateParams struct {
	OrgID          string
	SpaceID        string
	SpaceSlug      string
	Kind           string
	ActorID        string
	ContextSummary json.RawMessage
	Payload        json.RawMessage
}

// ApprovalBridge abstracts L1 `core/approvals` without coupling to internal/api.
type ApprovalBridge interface {
	CreateApproval(ctx context.Context, params ApprovalCreateParams) (approvalID string, status string, err error)
}

// PreApprovalVerifyParams carries parameters to verify an upstream L1 `core/approvals` grant
// before permitting HITL bypass via ActionExecuteInput.PreApprovedID.
type PreApprovalVerifyParams struct {
	ApprovalID string
	OrgID      string
	SpaceID    string
	ActionURI  string
}

// PreApprovalVerifier is an optional extension on ApprovalBridge that live-verifies
// an upstream L1 `core/approvals` record (approved status, org/space isolation, non-empty
// human decider, and action binding) before honoring PreApprovedID.
type PreApprovalVerifier interface {
	VerifyPreApproval(ctx context.Context, params PreApprovalVerifyParams) (decidedBy string, err error)
}

// AuditRecordParams describes an immutable L1 `audit_logs` entry.
type AuditRecordParams struct {
	OrgID      string
	SpaceID    string
	ActorType  string
	ActorID    string
	Action     string
	TargetType string
	TargetID   string
	Detail     map[string]any
}

// AuditBridge appends immutable audit entries into L1 `audit_logs`.
type AuditBridge interface {
	RecordAudit(ctx context.Context, params AuditRecordParams) error
}

// SpaceResolver maps spaceID <-> spaceSlug & orgID and enforces Space ACL using L1 auth/storage.
type SpaceResolver interface {
	ResolveSpaceSlug(ctx context.Context, spaceID string) (spaceSlug string, orgID string, err error)
	ResolveSpaceBySlug(ctx context.Context, orgID, spaceSlug string) (spaceID string, err error)
	CheckSpacePermission(ctx context.Context, principal extsdk.Principal, spaceID, perm string) error
}
