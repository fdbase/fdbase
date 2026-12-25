package contracts

import (
	"context"
	"encoding/json"
	"net/http"
)

// AgentKindInternal matches the canonical internal resident agent kind without importing modules/agentrooms.
const AgentKindInternal = "internal"

// KBFileRef describes a Knowledge Base VFS file returned by KBVFSBridge.
type KBFileRef struct {
	ID        string
	RelPath   string
	SHA256    string
	MimeType  string
	SizeBytes int64
}

// KBVFSBridge decouples Layer 3 HTTP API adapters (tables, devstudio, meetings, samples)
// from concrete internal/modules/kb.* types.
type KBVFSBridge interface {
	ReadFile(ctx context.Context, spaceSlug, relPath string) ([]byte, *KBFileRef, error)
	WriteFile(ctx context.Context, spaceSlug, relPath string, content []byte, mimeType, actorID string) (*KBFileRef, error)
	EnsureSpaceRootForMount(mountPath, orgID, spaceID, spaceSlug, name, description string) (string, error)
	CreateFolder(ctx context.Context, spaceSlug, relPath string) error
	ResolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool)
	ServeDownload(w http.ResponseWriter, r *http.Request, spaceSlug, relPath string) error
	BuildFileSourceURI(spaceSlug, fileID string) string
}

// KBSearchBridgeInput specifies a cross-module knowledge base search request.
type KBSearchBridgeInput struct {
	AllowedSpaceIDs []string
	Query           string
	QueryEmbedding  []float32
	EmbeddingModel  string
	EmbeddingDim    int
	TopK            int
}

// KBSearchBridgeHit represents one search hit returned by KBSearchBridge.
type KBSearchBridgeHit struct {
	ChunkID     string
	SourceKind  string
	SourceURI   string
	SourceRev   string
	HeadingPath string
	Snippet     string
	Score       float64
	AnchorMeta  map[string]any
}

// KBSearchBridge decouples Layer 3 HTTP API adapters (tables, projects) from internal/modules/kb.
type KBSearchBridge interface {
	Search(ctx context.Context, in KBSearchBridgeInput) ([]KBSearchBridgeHit, error)
}

// TableBridgeSummary carries table metadata returned by TablesBridge.ListTables.
type TableBridgeSummary struct {
	ID          string
	SpaceID     string
	Slug        string
	Name        string
	Description string
}

// TableBridgeField describes one field column in a table schema.
type TableBridgeField struct {
	FieldKey      string
	Name          string
	Type          string
	AIBlockPreset string
	Sensitive     bool
	Options       map[string]any
}

// TableBridgeWithSchema combines table metadata and its ordered field definitions.
type TableBridgeWithSchema struct {
	Table  TableBridgeSummary
	Fields []TableBridgeField
}

// TableBridgeAddFieldInput defines a column when creating a table via TablesBridge.
type TableBridgeAddFieldInput struct {
	FieldKey      string
	Name          string
	Type          string
	AIBlockPreset string
	Options       map[string]any
	Position      *int
	Sensitive     bool
}

// TableBridgeCreateInput configures table creation via TablesBridge.
type TableBridgeCreateInput struct {
	OrgID              string
	SpaceID            string
	SpaceSlug          string
	Slug               string
	Name               string
	Description        string
	ApprovalLockFields []string
	CreatedBy          string
	Fields             []TableBridgeAddFieldInput
	DefaultViewName    string
}

// TableBridgeCellSource carries provenance metadata for a single upserted table cell.
type TableBridgeCellSource struct {
	URI         string
	SourceURI   string
	FileID      string
	SourceTitle string
	Page        int
	BBox        []float64
	Confidence  float64
	Anchor      string
	Snippet     string
}

// TableBridgeUpsertRecordInput configures a record upsert via TablesBridge.
// TrustedBootstrapSeed is strictly an in-process Go flag (never JSON/HTTP-bindable) reserved for
// initial declarative sample-kit table seeding immediately after table creation.
type TableBridgeUpsertRecordInput struct {
	Data                 map[string]any
	CellSources          map[string]TableBridgeCellSource
	TrustedBootstrapSeed bool `json:"-"`
}

// TableBridgeRecordResult returns the persisted record ID and computed formula values.
type TableBridgeRecordResult struct {
	ID       string
	Computed map[string]any
}

// TablesBridge decouples Layer 3 HTTP API adapters (devstudio, meetings, samples)
// from concrete internal/modules/tables.* types.
type TablesBridge interface {
	ListTables(ctx context.Context, orgID, spaceID string) ([]TableBridgeSummary, error)
	GetTableBySlug(ctx context.Context, spaceKey, slug string) (*TableBridgeWithSchema, error)
	GetTableWithSchema(ctx context.Context, tableID string) (*TableBridgeWithSchema, error)
	CreateTable(ctx context.Context, in TableBridgeCreateInput) (*TableBridgeWithSchema, error)
	UpsertRecord(ctx context.Context, tableID, actorType, actorID string, in TableBridgeUpsertRecordInput) (*TableBridgeRecordResult, error)
	DefaultMinMarginPct() float64
}

// WorkflowExportRecord carries declarative workflow fields for SQPKG space export.
type WorkflowExportRecord struct {
	Name                  string
	Description           string
	RunAsServicePrincipal bool
	TriggerType           string
	TriggerConfig         any
	Steps                 any
	SchemaVersion         int
	Graph                 any
	PublishedAsTool       bool
	ToolSchema            any
	Enabled               bool
	Schedule              any
}

// WorkflowExportBridge decouples internal/api/devstudio from internal/modules/workflows.
type WorkflowExportBridge interface {
	ListSpaceWorkflowsForExport(ctx context.Context, orgID, spaceID string) ([]WorkflowExportRecord, error)
}

// WorkflowGraphValidator optionally validates Workflow v2 DAG JSON payloads across L2 contracts
// without creating a cross-module L3 import from internal/api/devstudio to internal/modules/workflows.
type WorkflowGraphValidator interface {
	ValidateWorkflowGraphJSON(raw json.RawMessage) error
}

// ProjectBridgeSummary carries read-only project identity and space scoping metadata.
type ProjectBridgeSummary struct {
	ID      string
	OrgID   string
	SpaceID string
	Name    string
}

// ProjectBridgeAddLinkInput mounts a cross-resource link onto a project.
type ProjectBridgeAddLinkInput struct {
	ProjectID string
	TargetURI string
	Relation  string
	Note      string
	AddedBy   string
}

// ProjectBridgeLinkResult returns the created project link ID.
type ProjectBridgeLinkResult struct {
	ID string
}

// ProjectsBridge decouples internal/api/meetings from internal/modules/projects.
type ProjectsBridge interface {
	GetProject(ctx context.Context, projectID string) (*ProjectBridgeSummary, error)
	AddLink(ctx context.Context, in ProjectBridgeAddLinkInput) (*ProjectBridgeLinkResult, error)
	CanReadProject(ctx context.Context, userID, userRole, spacePerm, projectID string) (bool, error)
	CanWriteProject(ctx context.Context, userID, userRole, spacePerm, projectID string) (bool, error)
}

// RoomConversationSummary carries conversation ownership metadata for room HTTP guards.
type RoomConversationSummary struct {
	ID      string
	OrgID   string
	SpaceID string
}

// RoomConversationLookupBridge decouples internal/api/agentrooms from internal/modules/conversations.
type RoomConversationLookupBridge interface {
	GetConversation(ctx context.Context, convID string) (*RoomConversationSummary, error)
	ListMessageSeqs(ctx context.Context, convID string, limit int) ([]int64, error)
}

// AgentProfileBridgeSnapshot carries agent profile fields needed by internal/api/conversations
// without importing internal/modules/agentrooms.
type AgentProfileBridgeSnapshot struct {
	ID             string
	OrgID          string
	SpaceID        string
	Slug           string
	Name           string
	Kind           string
	Engine         string
	ModelAlias     string
	BillingMode    string
	AvatarRef      string
	PersonaMD      string
	TargetNodeSlug string
	ToolScope      json.RawMessage
	DefaultPolicy  json.RawMessage
	NodeSelector   json.RawMessage
}

// AgentProfileLookupBridge decouples internal/api/conversations from internal/modules/agentrooms.
type AgentProfileLookupBridge interface {
	GetProfile(ctx context.Context, orgID, profileID string) (*AgentProfileBridgeSnapshot, error)
	ValidateProfileForSpace(prof AgentProfileBridgeSnapshot, spacePolicy string) error
}
