package ontology

import (
	"context"
	"encoding/json"
	"time"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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

// TableQueryRequest carries optional OSP-compiled parameterized SQL pushdown predicates
// to a NativeTableBackend implementation.
type TableQueryRequest struct {
	SpaceSlug    string
	OSPWhereSQL  string
	OSPWhereArgs []any
	Limit        int
	Offset       int
}

// NativeTableBackend abstracts `native_table` reads and mutations without importing `modules/tables`.
type NativeTableBackend interface {
	QueryTableRows(ctx context.Context, spaceID, tableSlug string, req TableQueryRequest) ([]BackingRecord, error)
	GetTableRow(ctx context.Context, spaceID, tableSlug, recordID string) (*BackingRecord, error)
	UpsertTableRow(ctx context.Context, spaceID, tableSlug string, actor extsdk.Principal, recordID string, patch map[string]any) (*BackingRecord, error)
	DeleteTableRow(ctx context.Context, spaceID, tableSlug, recordID string, actor extsdk.Principal) error
}

// VFSAssetBackend abstracts `vfs_asset` discovery and lookup without importing `modules/kb`.
type VFSAssetBackend interface {
	ListAssets(ctx context.Context, spaceID, spaceSlug, pathGlob string) ([]BackingRecord, error)
	GetAsset(ctx context.Context, spaceID, spaceSlug, assetIDOrPath string) (*BackingRecord, error)
}

// ProjectionQueryRequest carries optional OSP-compiled SQL pushdown predicates for external projections.
type ProjectionQueryRequest struct {
	OSPWhereSQL  string
	OSPWhereArgs []any
	Limit        int
	Offset       int
}

// ExternalProjectionBackend abstracts `external_projection` materialized reads and
// approval-gated writeback outbox dispatch without importing `modules/connectors`.
type ExternalProjectionBackend interface {
	QueryProjections(ctx context.Context, spaceID, connectorSlug, sourceTable string, req ProjectionQueryRequest) ([]BackingRecord, error)
	GetProjection(ctx context.Context, spaceID, connectorSlug, sourceTable, sourcePK string) (*BackingRecord, error)
	EnqueueWriteback(ctx context.Context, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error)
}

// CollabLinkBackend optionally mirrors `link_table` edges into the workspace backlink graph
// without importing `modules/collab`.
type CollabLinkBackend interface {
	AddBacklink(ctx context.Context, spaceID, fromURI, toURI, relation, actorID string) error
	DeleteBacklinkByURIs(ctx context.Context, spaceID, fromURI, toURI, relation string) error
	ListLinkedURIs(ctx context.Context, spaceID, fromURI, relation string) ([]string, error)
}

// WireActionExecutor invokes Function-Backed Kinetic ActionTypes over `ext/wire` v2 (`action.execute`)
// and optionally dispatches sidecar writebacks (`connector.writeback`).
type WireActionExecutor interface {
	ExecuteAction(ctx context.Context, slug string, req extsdk.ActionExecuteRequest) (*extsdk.ActionExecuteResponse, error)
	ExecuteConnectorWriteback(ctx context.Context, slug string, principal extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error)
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
