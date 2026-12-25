package ontology

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Sentinel errors returned by the Ontology Core Engine.
var (
	ErrNotFound           = errors.New("ontology: not found")
	ErrForbidden          = errors.New("ontology: forbidden")
	ErrInvalidInput       = errors.New("ontology: invalid input")
	ErrConflict           = errors.New("ontology: conflict")
	ErrValidationFailed   = errors.New("ontology: action validation failed")
	ErrPolicyViolation    = errors.New("ontology: security policy violation")
	ErrDatabaseRequired   = errors.New("ontology: database pool is required")
	ErrBackingUnavailable = errors.New("ontology: backing source unavailable")
	ErrActionFailed       = errors.New("ontology: action execution failed")
)

const (
	// ApprovalKindOntologyAction is the canonical L1 core/approvals kind for Kinetic ActionType HITL gates.
	ApprovalKindOntologyAction = "ontology.action"

	// Status constants for ontology_schemas.
	SchemaStatusActive   = "active"
	SchemaStatusArchived = "archived"
	SchemaStatusDraft    = "draft"

	// Status constants for ontology_action_executions.
	ActionStatusDryRun          = "dry_run"
	ActionStatusStaged          = "staged"
	ActionStatusPendingApproval = "pending_approval"
	ActionStatusExecuting       = "executing"
	ActionStatusSucceeded       = "succeeded"
	ActionStatusRejected        = "rejected"
	ActionStatusFailed          = "failed"
	ActionStatusRolledBack      = "rolled_back"

	// CloudEvents types emitted by modules/ontology.
	EventOntologySchemaDeployed = "ontology.schema.deployed"
	EventOntologyActionExecuted = "ontology.action.executed"
	EventOntologyActionPending  = "ontology.action.pending_approval"
	EventOntologyActionRejected = "ontology.action.rejected"
	EventConnectorWritebackReq  = "ext.connectors.writeback.requested"

	// Resource bounds.
	defaultQueryLimit = 50
	maxQueryLimit     = 500
	maxTraverseDepth  = 5
	maxActionExprAST  = 128
	maxActionVMBudget = 10000
)

// FormatObjectURI formats an Ontology object instance into a canonical `fdb://` ResourceURI:
// `fdb://<spaceSlug>/ontology/<objectType>/<namespace>:<objectID>`.
func FormatObjectURI(spaceSlug, namespace, objectType, objectID string) string {
	spaceSlug = strings.TrimSpace(spaceSlug)
	if spaceSlug == "" {
		spaceSlug = "org-all"
	}
	resID := strings.TrimSpace(namespace) + ":" + strings.TrimSpace(objectID)
	u := extsdk.ResourceURI{
		Space:      spaceSlug,
		Provider:   ModuleSlug,
		Kind:       strings.TrimSpace(objectType),
		ResourceID: resID,
	}
	return u.Format()
}

// ParseObjectResourceID splits `<namespace>:<objectID>` from an ontology ResourceURI's ResourceID.
func ParseObjectResourceID(resourceID string) (namespace, objectID string, err error) {
	idx := strings.IndexByte(resourceID, ':')
	if idx <= 0 || idx >= len(resourceID)-1 {
		return "", "", fmt.Errorf("%w: invalid ontology resource_id %q (expected <namespace>:<id>)", ErrInvalidInput, resourceID)
	}
	ns := resourceID[:idx]
	id := resourceID[idx+1:]
	if !extsdk.IsValidOntologyIdent(ns) {
		return "", "", fmt.Errorf("%w: invalid ontology namespace %q", ErrInvalidInput, ns)
	}
	return ns, id, nil
}

// OntologyRecord represents a persisted space-scoped `fdbase.ontology/v1` schema and its L5 Tenant Overlay.
type OntologyRecord struct {
	ID             string                 `json:"id"`
	OrgID          string                 `json:"org_id"`
	SpaceID        string                 `json:"space_id"`
	SpaceSlug      string                 `json:"space_slug,omitempty"`
	Namespace      string                 `json:"namespace"`
	Version        int                    `json:"version"`
	SchemaVersion  string                 `json:"schema_version"`
	BaseSchema     extsdk.OntologySchema  `json:"base_schema"`
	TenantOverlay  map[string]any         `json:"tenant_overlay,omitempty"`
	Effective      extsdk.OntologySchema  `json:"effective_schema"`
	OverriddenKeys []string               `json:"overridden_keys,omitempty"`
	Status         string                 `json:"status"`
	Checksum       string                 `json:"checksum"`
	CreatedBy      string                 `json:"created_by,omitempty"`
	CreatedAt      time.Time              `json:"created_at"`
	UpdatedAt      time.Time              `json:"updated_at"`
}

// OntologyDeployment records an immutable versioned deployment snapshot of an ontology namespace.
type OntologyDeployment struct {
	ID            string                `json:"id"`
	SchemaID      string                `json:"schema_id"`
	SpaceID       string                `json:"space_id"`
	Namespace     string                `json:"namespace"`
	Version       int                   `json:"version"`
	BaseSchema    extsdk.OntologySchema `json:"base_schema"`
	TenantOverlay map[string]any        `json:"tenant_overlay,omitempty"`
	Effective     extsdk.OntologySchema `json:"effective_schema"`
	DiffSummary   OntologySchemaDiff    `json:"diff_summary"`
	DeployedBy    string                `json:"deployed_by,omitempty"`
	DeployedAt    time.Time             `json:"deployed_at"`
}

// OntologySchemaDiff summarizes structural changes between two ontology schema versions while tracking L5 overrides.
type OntologySchemaDiff struct {
	Namespace                string   `json:"namespace"`
	FromVersion              int      `json:"from_version"`
	ToVersion                int      `json:"to_version"`
	AddedObjects             []string `json:"added_objects,omitempty"`
	UpdatedObjects           []string `json:"updated_objects,omitempty"`
	RemovedObjects           []string `json:"removed_objects,omitempty"`
	AddedLinks               []string `json:"added_links,omitempty"`
	UpdatedLinks             []string `json:"updated_links,omitempty"`
	RemovedLinks             []string `json:"removed_links,omitempty"`
	AddedActions             []string `json:"added_actions,omitempty"`
	UpdatedActions           []string `json:"updated_actions,omitempty"`
	RemovedActions           []string `json:"removed_actions,omitempty"`
	PreservedTenantOverrides []string `json:"preserved_tenant_overrides,omitempty"`
}

// ObjectInstance is one semantic entity materialized from native_table, vfs_asset, or external_projection,
// strictly filtered by OSP and redacted by PSP prior to serialization.
type ObjectInstance struct {
	URI              string                 `json:"uri"`
	OntologyURI      string                 `json:"ontology_uri"`
	Namespace        string                 `json:"namespace"`
	ObjectType       string                 `json:"object_type"`
	ID               string                 `json:"id"`
	Title            string                 `json:"title,omitempty"`
	BackingKind      extsdk.BackingKind     `json:"backing_kind"`
	BackingURI       string                 `json:"backing_uri,omitempty"`
	Properties       map[string]any         `json:"properties"`
	MaskedProperties []string               `json:"-"`
	Lineage          *extsdk.RecordLineage  `json:"lineage,omitempty"`
	UpdatedAt        *time.Time             `json:"updated_at,omitempty"`
}

// FilterClause defines one structured semantic filter predicate.
type FilterClause struct {
	Property string `json:"property"`
	Op       string `json:"op"` // eq, neq, gt, gte, lt, lte, in, contains
	Value    any    `json:"value"`
}

// SortSpec defines result ordering by property.
type SortSpec struct {
	Property string `json:"property"`
	Desc     bool   `json:"desc,omitempty"`
}

// AggregateSpec defines a metric aggregation over OSP-authorized rows.
type AggregateSpec struct {
	Alias    string `json:"alias"`
	Op       string `json:"op"` // count, sum, avg, min, max
	Property string `json:"property,omitempty"`
}

// QueryObjectsInput configures a unified Semantic Query against an ObjectType.
type QueryObjectsInput struct {
	Namespace  string          `json:"namespace"`
	ObjectType string          `json:"object_type"`
	Filters    []FilterClause  `json:"filters,omitempty"`
	Sort       []SortSpec      `json:"sort,omitempty"`
	Aggregates []AggregateSpec `json:"aggregates,omitempty"`
	Limit      int             `json:"limit,omitempty"`
	Offset     int             `json:"offset,omitempty"`
}

// QueryObjectsResult returns OSP-filtered, PSP-masked ObjectInstances and optional aggregations.
type QueryObjectsResult struct {
	OntologyURI  string           `json:"ontology_uri"`
	Namespace    string           `json:"namespace"`
	ObjectType   string           `json:"object_type"`
	BackingKind  string           `json:"backing_kind"`
	Items        []ObjectInstance `json:"items"`
	Total        int              `json:"total"`
	HasMore      bool             `json:"has_more"`
	Aggregations map[string]any   `json:"aggregations,omitempty"`
}

// QueryInterfaceInput configures a polymorphic semantic query across all ObjectTypes
// implementing a declared Ontology Interface (spanning native_table, vfs_asset,
// external_projection, and wire_provider backing sources).
// When Namespace is empty, QueryInterface discovers all active namespaces in the space
// declaring Interface and returns an empty result if none exist.
type QueryInterfaceInput struct {
	Namespace  string          `json:"namespace,omitempty"`
	Interface  string          `json:"interface"`
	Filters    []FilterClause  `json:"filters,omitempty"`
	Sort       []SortSpec      `json:"sort,omitempty"`
	Aggregates []AggregateSpec `json:"aggregates,omitempty"`
	Limit      int             `json:"limit,omitempty"`
	Offset     int             `json:"offset,omitempty"`
}

// QueryInterfaceResult returns polymorphic OSP-filtered, PSP-masked ObjectInstances
// projected onto the Interface's canonical property contract with unified sorting and pagination.
type QueryInterfaceResult struct {
	Namespace     string            `json:"namespace,omitempty"`
	Interface     string            `json:"interface"`
	ObjectTypes   []string          `json:"object_types"`
	Items         []ObjectInstance  `json:"items"`
	Total         int               `json:"total"`
	HasMore       bool              `json:"has_more"`
	Aggregations  map[string]any    `json:"aggregations,omitempty"`
	PartialErrors map[string]string `json:"partial_errors,omitempty"`
}

// TraverseLinksInput configures 1-hop or multi-hop typed LinkType traversal.
type TraverseLinksInput struct {
	Namespace string   `json:"namespace"`
	LinkType  string   `json:"link_type"`
	LinkPath  []string `json:"link_path,omitempty"` // Optional multi-hop chain; when empty uses [LinkType]
	FromIDs   []string `json:"from_ids"`
	Limit     int      `json:"limit,omitempty"`
}

// LinkEdge represents one traversed semantic edge between two canonical fdb:// URIs.
type LinkEdge struct {
	LinkType string `json:"link_type"`
	FromID   string `json:"from_id"`
	FromURI  string `json:"from_uri"`
	ToID     string `json:"to_id"`
	ToURI    string `json:"to_uri"`
}

// TraverseLinksResult returns OSP-filtered, PSP-masked destination objects and traversed edges.
type TraverseLinksResult struct {
	Namespace      string           `json:"namespace"`
	LinkPath       []string         `json:"link_path"`
	FromObjectType string           `json:"from_object_type"`
	ToObjectType   string           `json:"to_object_type"`
	Items          []ObjectInstance `json:"items"`
	Edges          []LinkEdge       `json:"edges"`
}

// OntologyLink represents an explicit link row stored in `ontology_links` for `storage: link_table`.
type OntologyLink struct {
	ID             string         `json:"id"`
	SpaceID        string         `json:"space_id"`
	Namespace      string         `json:"namespace"`
	LinkType       string         `json:"link_type"`
	FromObjectType string         `json:"from_object_type"`
	FromObjectID   string         `json:"from_object_id"`
	ToObjectType   string         `json:"to_object_type"`
	ToObjectID     string         `json:"to_object_id"`
	Metadata       map[string]any `json:"metadata,omitempty"`
	CreatedAt      time.Time      `json:"created_at"`
}

// ActionExecuteInput configures a Kinetic ActionType invocation or dry-run preview.
type ActionExecuteInput struct {
	Namespace     string         `json:"namespace"`
	ActionType    string         `json:"action_type"`
	Parameters    map[string]any `json:"parameters,omitempty"`
	DryRun        bool           `json:"dry_run,omitempty"`
	PreApprovedID string         `json:"-"` // Trusted in-process L1 core/approvals ID already approved (never accepted over JSON).
}

// ValidationFailure describes one failed business precondition invariant.
type ValidationFailure struct {
	Expr    string `json:"expr"`
	Message string `json:"message"`
}

// StagingDiffItem describes one staged or committed effect in a Kinetic ActionType execution.
type StagingDiffItem struct {
	Index        int                     `json:"index"`
	Kind         extsdk.ActionEffectKind `json:"kind"`
	ObjectType   string                  `json:"object_type,omitempty"`
	ObjectID     string                  `json:"object_id,omitempty"`
	ObjectURI    string                  `json:"object_uri,omitempty"`
	Before       map[string]any          `json:"before,omitempty"`
	After        map[string]any          `json:"after,omitempty"`
	Patch        map[string]any          `json:"patch,omitempty"`
	LinkType     string                  `json:"link_type,omitempty"`
	FromID       string                  `json:"from_id,omitempty"`
	ToID         string                  `json:"to_id,omitempty"`
	Connector    string                  `json:"connector,omitempty"`
	Operation    string                  `json:"operation,omitempty"`
	EventType    string                  `json:"event_type,omitempty"`
	PluginSlug   string                  `json:"plugin_slug,omitempty"`
	FunctionName string                  `json:"function_name,omitempty"`
}

// EffectOutcome summarizes the runtime result of one executed effect.
type EffectOutcome struct {
	Index       int                     `json:"index"`
	Kind        extsdk.ActionEffectKind `json:"kind"`
	Status      string                  `json:"status"`
	ObjectURI   string                  `json:"object_uri,omitempty"`
	ExternalRef string                  `json:"external_ref,omitempty"`
	EventID     string                  `json:"event_id,omitempty"`
	Output      map[string]any          `json:"output,omitempty"`
	Message     string                  `json:"message,omitempty"`
}

// ActionExecuteResult is the structured outcome of an ActionType dry-run, HITL pause, rejection, or commit.
type ActionExecuteResult struct {
	ExecutionID      string              `json:"execution_id"`
	ActionURI        string              `json:"action_uri"`
	Namespace        string              `json:"namespace"`
	ActionType       string              `json:"action_type"`
	Status           string              `json:"status"` // dry_run | pending_approval | succeeded | rejected | failed | rolled_back
	RequiresApproval bool                `json:"requires_approval,omitempty"`
	ApprovalID       string              `json:"approval_id,omitempty"`
	ApproverRoles    []string            `json:"approver_roles,omitempty"`
	ExitCodeHint     int                 `json:"exit_code_hint,omitempty"` // 10 for pending_approval
	ValidationErrors []ValidationFailure `json:"validation_errors,omitempty"`
	StagingDiff      []StagingDiffItem   `json:"staging_diff,omitempty"`
	EffectsResult    []EffectOutcome     `json:"effects_result,omitempty"`
	Error            string              `json:"error,omitempty"`
}

// ActionExecutionRecord represents a persisted audit/replay row in `ontology_action_executions`.
type ActionExecutionRecord struct {
	ID             string            `json:"id"`
	OrgID          string            `json:"org_id"`
	SpaceID        string            `json:"space_id"`
	Namespace      string            `json:"namespace"`
	ActionType     string            `json:"action_type"`
	Status         string            `json:"status"`
	ActorID        string            `json:"actor_id"`
	ActorRole      string            `json:"actor_role"`
	Parameters     map[string]any    `json:"parameters,omitempty"`
	StagingDiff    []StagingDiffItem `json:"staging_diff,omitempty"`
	SnapshotBefore []StagingDiffItem `json:"snapshot_before,omitempty"`
	EffectsResult  []EffectOutcome   `json:"effects_result,omitempty"`
	ApprovalID     string            `json:"approval_id,omitempty"`
	ErrorMessage   string            `json:"error_message,omitempty"`
	CreatedAt      time.Time         `json:"created_at"`
	CompletedAt    *time.Time        `json:"completed_at,omitempty"`
}
