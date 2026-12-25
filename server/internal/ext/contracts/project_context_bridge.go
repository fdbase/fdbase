package contracts

import (
	"context"
	"encoding/json"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ProjectSessionSummary holds a minimal read-only conversation summary entry
// injected into Section 6 ("sessions") of a Project Context Pack without executing
// cross-module SQL against `conversations` inside `internal/modules/projects`.
type ProjectSessionSummary struct {
	ID            string
	Title         string
	SummaryText   string
	MemoryVersion int
}

// ProjectPendingApproval holds a minimal read-only pending approval entry
// injected into Section 7 ("tasks") of a Project Context Pack without executing
// cross-package SQL against `approval_requests` or `conversations` inside `internal/modules/projects`.
type ProjectPendingApproval struct {
	ID             string
	Kind           string
	Status         string
	ContextSummary json.RawMessage
}

// ProjectVFSBridge is the narrow Layer 2 SPI contract implemented by Layer 3 `internal/modules/kb`
// (ext-vfs) and injected into `internal/modules/projects` so `projects` has ZERO direct SQL
// against `space_files` and ZERO Go import of `internal/modules/kb`.
// When nil (ext-vfs disabled or unmounted), callers degrade gracefully.
type ProjectVFSBridge interface {
	// ResolveVFSFileIDsByRelPaths maps active (non-deleted) relative VFS paths inside spaceID
	// to their canonical file UUIDs (`rel_path -> file_id`).
	ResolveVFSFileIDsByRelPaths(ctx context.Context, spaceID string, relPaths []string) (map[string]string, error)

	// LookupVFSFileRelPathByID resolves `(rel_path, space_slug)` for a VFS file UUID so
	// UUID-only CloudEvents can mark path-cited project memories stale.
	LookupVFSFileRelPathByID(ctx context.Context, fileID string) (relPath string, spaceSlug string, found bool, err error)
}

// ProjectConversationBridge is the narrow Layer 2 SPI contract implemented by Layer 3
// `internal/modules/conversations` and injected into `internal/modules/projects` so `projects`
// has ZERO direct SQL against `conversations` and ZERO Go import of `internal/modules/conversations`.
// When nil (conversations disabled or unmounted), callers degrade gracefully.
type ProjectConversationBridge interface {
	// ListProjectSessionSummaries returns up to `limit` non-archived conversation summaries
	// bound to `(projectID, spaceID)` updated within the last `recencyDays` days.
	ListProjectSessionSummaries(ctx context.Context, projectID, spaceID string, recencyDays, limit int) ([]ProjectSessionSummary, error)

	// ListProjectConversationIDs returns all conversation UUIDs bound to `(projectID, spaceID)`
	// so pending conversation-scoped approvals can be correlated without a cross-module SQL JOIN.
	ListProjectConversationIDs(ctx context.Context, projectID, spaceID string) ([]string, error)
}

// ProjectApprovalBridge is the narrow Layer 2 SPI contract implemented by Layer 1
// `internal/core/approvals` and injected into `internal/modules/projects` so `projects`
// has ZERO direct SQL against `approval_requests`.
// When nil, callers degrade gracefully.
type ProjectApprovalBridge interface {
	// ListPendingProjectApprovals returns up to `limit` pending approval requests in `spaceID`
	// matching either `payload->>'project_id' = projectID` or `conversation_id IN (conversationIDs)`.
	ListPendingProjectApprovals(ctx context.Context, spaceID, projectID string, conversationIDs []string, limit int) ([]ProjectPendingApproval, error)
}

// OntologyInterfaceFilter is a single industry-neutral filter clause for polymorphic Interface queries.
type OntologyInterfaceFilter struct {
	Property string
	Op       string
	Value    any
}

// OntologyInterfaceQuery configures a polymorphic query over an Ontology Interface.
// When Namespace is empty, the host discovers all active namespaces in the space declaring Interface.
type OntologyInterfaceQuery struct {
	Namespace string
	Interface string
	Filters   []OntologyInterfaceFilter
	Limit     int
}

// OntologyInterfaceItem is one OSP-filtered, PSP-masked entity projected onto an Ontology Interface.
type OntologyInterfaceItem struct {
	URI         string
	OntologyURI string
	Namespace   string
	ObjectType  string
	ID          string
	Title       string
	BackingKind string
	Properties  map[string]any
	UpdatedAt   *time.Time
}

// OntologyInterfaceQuerier is the industry-neutral Layer 2 SPI contract allowing L3 modules
// (such as mod-projects Context Pack assembly) to polymorphically query Ontology Interfaces
// without importing `internal/modules/ontology` or hardcoding any external plugin/domain.
type OntologyInterfaceQuerier interface {
	QueryInterface(ctx context.Context, spaceID, spaceSlug string, principal extsdk.Principal, query OntologyInterfaceQuery) ([]OntologyInterfaceItem, error)
}
