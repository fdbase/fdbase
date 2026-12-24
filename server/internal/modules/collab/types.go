package collab

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Domain event types emitted by mod-collab.
const (
	EventBacklinkCreated = "ext.collab.backlink.created"
	EventCommentCreated  = "ext.collab.comment.created"
	EventCommentUpdated  = "ext.collab.comment.updated"
	EventCommentDeleted  = "ext.collab.comment.deleted"
	EventCommentResolved = "ext.collab.comment.resolved"

	DefaultBacklinkRelation = "references"
	AutoBacklinkRelation    = "mentions"
)

// Sentinel errors returned by mod-collab.
var (
	ErrInvalidInput     = errors.New("collab: invalid input")
	ErrNotFound         = errors.New("collab: not found")
	ErrConflict         = errors.New("collab: conflict")
	ErrForbidden        = errors.New("collab: forbidden")
	ErrDatabaseRequired = errors.New("collab: database pool is required")
)

// Backlink represents a directed fdb:// resource link stored in space_file_links.
type Backlink struct {
	ID        string    `json:"id"`
	SpaceID   string    `json:"space_id"`
	FromURI   string    `json:"from_uri"`
	ToURI     string    `json:"to_uri"`
	FromTitle string    `json:"from_title,omitempty"`
	ToTitle   string    `json:"to_title,omitempty"`
	FromKind  string    `json:"from_kind,omitempty"`
	ToKind    string    `json:"to_kind,omitempty"`
	Relation  string    `json:"relation"`
	Weight    float32   `json:"weight"`
	CreatedAt time.Time `json:"created_at"`
}

// GraphNode is a lightweight vertex in a bidirectional backlink graph.
type GraphNode struct {
	URI        string `json:"uri"`
	Title      string `json:"title,omitempty"`
	Space      string `json:"space"`
	Provider   string `json:"provider"`
	Kind       string `json:"kind"`
	ResourceID string `json:"resource_id"`
	InDegree   int    `json:"in_degree"`
	OutDegree  int    `json:"out_degree"`
}

// GraphEdge is a lightweight directed edge in a bidirectional backlink graph.
type GraphEdge struct {
	ID       string  `json:"id"`
	FromURI  string  `json:"from_uri"`
	ToURI    string  `json:"to_uri"`
	Relation string  `json:"relation"`
	Weight   float32 `json:"weight"`
}

// BacklinkGraph returns inbound links, outbound links, and a lightweight node/edge graph.
type BacklinkGraph struct {
	TargetURI string      `json:"target_uri"`
	Inbound   []Backlink  `json:"inbound"`
	Outbound  []Backlink  `json:"outbound"`
	Nodes     []GraphNode `json:"nodes"`
	Edges     []GraphEdge `json:"edges"`
}

// AddBacklinkInput creates or updates a directed fdb:// backlink in a space.
type AddBacklinkInput struct {
	SpaceID  string   `json:"space_id"`
	FromURI  string   `json:"from_uri"`
	ToURI    string   `json:"to_uri"`
	Relation string   `json:"relation,omitempty"`
	Weight   *float32 `json:"weight,omitempty"`
}

// MentionUser holds safe display metadata for a user referenced in a comment @mention.
type MentionUser struct {
	ID          string `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
}

// Comment represents an anchored @mention discussion item bound to an fdb:// URI.
type Comment struct {
	ID             string         `json:"id"`
	OrgID          string         `json:"org_id"`
	SpaceID        string         `json:"space_id"`
	SpaceSlug      string         `json:"space_slug,omitempty"`
	TargetURI      string         `json:"target_uri"`
	ParentID       string         `json:"parent_id,omitempty"`
	AnchorJSON     map[string]any `json:"anchor_json"`
	AuthorID       string         `json:"author_id,omitempty"`
	AuthorName     string         `json:"author_name,omitempty"`
	AuthorUsername string         `json:"author_username,omitempty"`
	Body           string         `json:"body"`
	Mentions       []string       `json:"mentions"`
	MentionUsers   []MentionUser  `json:"mention_users,omitempty"`
	ReplyCount     int            `json:"reply_count,omitempty"`
	ResolvedAt     *time.Time     `json:"resolved_at,omitempty"`
	CreatedAt      time.Time      `json:"created_at"`
	UpdatedAt      *time.Time     `json:"updated_at,omitempty"`
}

// CreateCommentInput creates an anchored comment targeting a validated fdb:// URI.
type CreateCommentInput struct {
	OrgID      string         `json:"org_id,omitempty"`
	SpaceID    string         `json:"space_id"`
	TargetURI  string         `json:"target_uri"`
	ParentID   string         `json:"parent_id,omitempty"`
	AnchorJSON map[string]any `json:"anchor_json,omitempty"`
	AuthorID   string         `json:"author_id,omitempty"`
	Body       string         `json:"body"`
	Mentions   []string       `json:"mentions,omitempty"`
}

// UpdateCommentInput edits an existing comment's body and/or resolved state.
type UpdateCommentInput struct {
	Body     *string `json:"body,omitempty"`
	Resolved *bool   `json:"resolved,omitempty"`
}

// ListCommentsFilter filters comments listed by ListCommentsFiltered.
type ListCommentsFilter struct {
	SpaceID   string
	TargetURI string
	Resolved  *bool // nil = all, true = resolved only, false = unresolved only
}

// DashboardWidget represents a user-customizable home dashboard widget card.
type DashboardWidget struct {
	ID         string         `json:"id"`
	OrgID      string         `json:"org_id"`
	UserID     string         `json:"user_id"`
	Kind       string         `json:"kind"`
	LayoutJSON map[string]any `json:"layout_json"`
	ConfigJSON map[string]any `json:"config_json"`
	Position   int            `json:"position"`
	CreatedAt  time.Time      `json:"created_at"`
	UpdatedAt  time.Time      `json:"updated_at"`
}

// UpsertWidgetInput creates or updates a user's dashboard widget.
type UpsertWidgetInput struct {
	ID         string         `json:"id,omitempty"`
	OrgID      string         `json:"org_id"`
	UserID     string         `json:"user_id"`
	Kind       string         `json:"kind"`
	LayoutJSON map[string]any `json:"layout_json,omitempty"`
	ConfigJSON map[string]any `json:"config_json,omitempty"`
	Position   int            `json:"position"`
}

// ValidateFDBURI strictly validates that raw is a canonical fdb:// resource URI.
func ValidateFDBURI(raw string) (extsdk.ResourceURI, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return extsdk.ResourceURI{}, fmt.Errorf("%w: fdb:// URI is required", ErrInvalidInput)
	}
	if trimmed != raw {
		return extsdk.ResourceURI{}, fmt.Errorf("%w: fdb:// URI must not have leading or trailing whitespace", ErrInvalidInput)
	}
	parsed, err := extsdk.ParseURI(trimmed)
	if err != nil {
		return extsdk.ResourceURI{}, fmt.Errorf("%w: invalid fdb:// URI: %v", ErrInvalidInput, err)
	}
	return parsed, nil
}

func validateUUID(field, value string, required bool) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		if required {
			return "", fmt.Errorf("%w: %s is required", ErrInvalidInput, field)
		}
		return "", nil
	}
	parsed, err := uuid.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: %s must be a valid UUID", ErrInvalidInput, field)
	}
	return parsed.String(), nil
}
