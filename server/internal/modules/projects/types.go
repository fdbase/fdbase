package projects

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Domain constants for mod-projects.
const (
	// Project statuses.
	StatusActive   = "active"
	StatusPaused   = "paused"
	StatusArchived = "archived"

	// Project visibilities.
	VisibilitySpace   = "space"
	VisibilityPrivate = "private"

	// Project member roles.
	MemberRoleOwner  = "owner"
	MemberRoleEditor = "editor"
	MemberRoleViewer = "viewer"

	// Project link relations.
	RelationSource      = "source"
	RelationDeliverable = "deliverable"
	RelationDecision    = "decision"
	RelationReference   = "reference"
	RelationTask        = "task"
	RelationStakeholder = "stakeholder"

	// Project memory kinds.
	MemoryKindDecision     = "decision"
	MemoryKindConstraint   = "constraint"
	MemoryKindFact         = "fact"
	MemoryKindGlossary     = "glossary"
	MemoryKindStakeholder  = "stakeholder"
	MemoryKindLesson       = "lesson"
	MemoryKindOpenQuestion = "open_question"

	// Project memory statuses.
	MemoryStatusProposed   = "proposed"
	MemoryStatusActive     = "active"
	MemoryStatusSuperseded = "superseded"
	MemoryStatusRejected   = "rejected"
	MemoryStatusArchived   = "archived"

	// Memory authority levels.
	AuthorityHuman    = "human"
	AuthorityAgent    = "agent"
	AuthorityInferred = "inferred"

	// Context Pack item freshness states.
	FreshnessFresh   = "fresh"
	FreshnessStale   = "stale"
	FreshnessUnknown = "unknown"

	// Context Pack 7 canonical section keys.
	SectionBrief       = "brief"
	SectionDecisions   = "decisions"
	SectionConstraints = "constraints"
	SectionGlossary    = "glossary"
	SectionSources     = "sources"
	SectionSessions    = "sessions"
	SectionTasks       = "tasks"

	// DefaultBudgetTokens is the default Context Pack token budget (32k).
	DefaultBudgetTokens = 32000
	// DefaultRecencyDays is the default lookback window for project sessions/evidence.
	DefaultRecencyDays = 90
)

// Sentinel errors returned by mod-projects services.
var (
	ErrNotFound     = errors.New("projects: not found")
	ErrInvalidInput = errors.New("projects: invalid input")
	ErrConflict     = errors.New("projects: conflict")
	ErrForbidden    = errors.New("projects: forbidden")
	ErrInvalidState = errors.New("projects: invalid state transition")
)

var (
	reProjectSlug = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

	// OrderedContextSections defines the canonical order of the 7 Context Pack IR sections.
	OrderedContextSections = []string{
		SectionBrief,
		SectionDecisions,
		SectionConstraints,
		SectionGlossary,
		SectionSources,
		SectionSessions,
		SectionTasks,
	}
)

// DefaultContextPolicy returns the canonical default Context Pack budget and 7-section weights.
func DefaultContextPolicy() ContextPolicy {
	return ContextPolicy{
		BudgetTokens: DefaultBudgetTokens,
		RecencyDays:  DefaultRecencyDays,
		Sections: map[string]float64{
			SectionBrief:       0.08,
			SectionDecisions:   0.18,
			SectionConstraints: 0.10,
			SectionGlossary:    0.05,
			SectionSources:     0.34,
			SectionSessions:    0.15,
			SectionTasks:       0.10,
		},
	}
}

// ContextPolicy controls Context Pack token budgeting and section weight distribution.
type ContextPolicy struct {
	BudgetTokens int                `json:"budget_tokens"`
	RecencyDays  int                `json:"recency_days"`
	Sections     map[string]float64 `json:"sections"`
}

// Normalize fills missing defaults on ContextPolicy and validates weights.
func (p ContextPolicy) Normalize() ContextPolicy {
	def := DefaultContextPolicy()
	out := ContextPolicy{
		BudgetTokens: p.BudgetTokens,
		RecencyDays:  p.RecencyDays,
		Sections:     make(map[string]float64, len(OrderedContextSections)),
	}
	if out.BudgetTokens <= 0 {
		out.BudgetTokens = def.BudgetTokens
	}
	if out.RecencyDays <= 0 {
		out.RecencyDays = def.RecencyDays
	}
	for _, key := range OrderedContextSections {
		if w, ok := p.Sections[key]; ok && w > 0 {
			out.Sections[key] = w
		} else {
			out.Sections[key] = def.Sections[key]
		}
	}
	return out
}

// Project represents a first-class project context boundary scoped to a Space.
type Project struct {
	ID            string        `json:"id"`
	OrgID         string        `json:"org_id"`
	SpaceID       string        `json:"space_id"`
	SpaceSlug     string        `json:"space_slug,omitempty"`
	Slug          string        `json:"slug"`
	Name          string        `json:"name"`
	BriefMD       string        `json:"brief_md"`
	Status        string        `json:"status"`
	Visibility    string        `json:"visibility"`
	OwnerID       string        `json:"owner_id,omitempty"`
	ContextPolicy ContextPolicy `json:"context_policy"`
	MemoryVersion int           `json:"memory_version"`
	CreatedAt     time.Time     `json:"created_at"`
	UpdatedAt     time.Time     `json:"updated_at"`
}

// ProjectMember grants project-level membership intersected with space_grants for private projects.
type ProjectMember struct {
	ProjectID   string    `json:"project_id"`
	UserID      string    `json:"user_id"`
	Role        string    `json:"role"`
	DisplayName string    `json:"display_name,omitempty"`
	Username    string    `json:"username,omitempty"`
	Email       string    `json:"email,omitempty"`
	AddedBy     string    `json:"added_by,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// ProjectLink mounts an fdb:// or https:// resource into a project's Context Pack.
type ProjectLink struct {
	ID            string    `json:"id"`
	OrgID         string    `json:"org_id"`
	SpaceID       string    `json:"space_id"`
	ProjectID     string    `json:"project_id"`
	TargetURI     string    `json:"target_uri"`
	Relation      string    `json:"relation"`
	Pinned        bool      `json:"pinned"`
	Weight        float32   `json:"weight"`
	Note          string    `json:"note"`
	ResolvedTitle string    `json:"resolved_title,omitempty"`
	AddedBy       string    `json:"added_by,omitempty"`
	CreatedAt     time.Time `json:"created_at"`
}

// ProjectMemory is a governed structured memory entry (propose -> approve -> supersede).
type ProjectMemory struct {
	ID           string     `json:"id"`
	OrgID        string     `json:"org_id"`
	ProjectID    string     `json:"project_id"`
	Kind         string     `json:"kind"`
	Title        string     `json:"title"`
	ContentMD    string     `json:"content_md"`
	Status       string     `json:"status"`
	Authority    string     `json:"authority"`
	Confidence   float32    `json:"confidence"`
	SourceLinks  []string   `json:"source_links"`
	SupersedesID string     `json:"supersedes_id,omitempty"`
	Version      int        `json:"version"`
	Stale        bool       `json:"stale"`
	StaleReason  string     `json:"stale_reason"`
	ProposedBy   string     `json:"proposed_by,omitempty"`
	ApprovedBy   string     `json:"approved_by,omitempty"`
	ApprovedAt   *time.Time `json:"approved_at,omitempty"`
	ExpiresAt    *time.Time `json:"expires_at,omitempty"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
}

// CreateProjectInput specifies parameters for creating a project.
type CreateProjectInput struct {
	OrgID         string         `json:"org_id,omitempty"`
	SpaceID       string         `json:"space_id,omitempty"`
	SpaceSlug     string         `json:"space_slug,omitempty"`
	Slug          string         `json:"slug,omitempty"`
	Name          string         `json:"name"`
	BriefMD       string         `json:"brief_md,omitempty"`
	Visibility    string         `json:"visibility,omitempty"` // space (default) | private
	OwnerID       string         `json:"owner_id,omitempty"`
	ContextPolicy *ContextPolicy `json:"context_policy,omitempty"`
}

// ListProjectsFilter filters projects returned by ListProjects.
type ListProjectsFilter struct {
	OrgID      string
	SpaceID    string
	SpaceSlug  string
	Status     string
	Visibility string
	Query      string
	// Optional caller context to automatically enforce space_grants ∩ project_members visibility.
	UserID    string
	UserRole  string
	SpacePerm string
}

// UpdateProjectInput patches mutable fields on an existing project.
type UpdateProjectInput struct {
	Name          *string        `json:"name,omitempty"`
	BriefMD       *string        `json:"brief_md,omitempty"`
	Status        *string        `json:"status,omitempty"`
	Visibility    *string        `json:"visibility,omitempty"`
	ContextPolicy *ContextPolicy `json:"context_policy,omitempty"`
	ActorID       string         `json:"-"`
}

// UpsertMemberInput adds or updates a project member.
type UpsertMemberInput struct {
	ProjectID string `json:"project_id"`
	UserID    string `json:"user_id"`
	Role      string `json:"role"` // owner | editor | viewer
	AddedBy   string `json:"added_by,omitempty"`
}

// AddLinkInput mounts an fdb:// or https:// resource onto a project.
type AddLinkInput struct {
	ProjectID string   `json:"project_id"`
	TargetURI string   `json:"target_uri"`
	Relation  string   `json:"relation,omitempty"` // default: source
	Pinned    bool     `json:"pinned,omitempty"`
	Weight    *float32 `json:"weight,omitempty"` // default: 1.0
	Note      string   `json:"note,omitempty"`
	AddedBy   string   `json:"added_by,omitempty"`
}

// UpdateLinkInput patches mutable attributes on a mounted project link.
type UpdateLinkInput struct {
	ProjectID string   `json:"project_id"`
	LinkID    string   `json:"link_id"`
	Relation  *string  `json:"relation,omitempty"`
	Pinned    *bool    `json:"pinned,omitempty"`
	Weight    *float32 `json:"weight,omitempty"`
	Note      *string  `json:"note,omitempty"`
}

// ProposeMemoryInput proposes a new memory entry (always created with status='proposed').
type ProposeMemoryInput struct {
	ProjectID    string     `json:"project_id"`
	Kind         string     `json:"kind"`
	Title        string     `json:"title"`
	ContentMD    string     `json:"content_md"`
	Authority    string     `json:"authority,omitempty"`  // default: agent
	Confidence   *float32   `json:"confidence,omitempty"` // default: 0.5
	SourceLinks  []string   `json:"source_links,omitempty"`
	SupersedesID string     `json:"supersedes_id,omitempty"`
	ProposedBy   string     `json:"proposed_by,omitempty"`
	ExpiresAt    *time.Time `json:"expires_at,omitempty"`
}

// ListMemoriesFilter filters project memories returned by ListMemories.
type ListMemoriesFilter struct {
	ProjectID string
	Status    string
	Kind      string
	StaleOnly bool
	Query     string
}

// Validation helpers.

func IsValidStatus(s string) bool {
	return s == StatusActive || s == StatusPaused || s == StatusArchived
}

func IsValidVisibility(v string) bool {
	return v == VisibilitySpace || v == VisibilityPrivate
}

func IsValidMemberRole(r string) bool {
	return r == MemberRoleOwner || r == MemberRoleEditor || r == MemberRoleViewer
}

func IsValidLinkRelation(r string) bool {
	switch r {
	case RelationSource, RelationDeliverable, RelationDecision, RelationReference, RelationTask, RelationStakeholder:
		return true
	default:
		return false
	}
}

func IsValidMemoryKind(k string) bool {
	switch k {
	case MemoryKindDecision, MemoryKindConstraint, MemoryKindFact, MemoryKindGlossary,
		MemoryKindStakeholder, MemoryKindLesson, MemoryKindOpenQuestion:
		return true
	default:
		return false
	}
}

func IsValidMemoryStatus(s string) bool {
	switch s {
	case MemoryStatusProposed, MemoryStatusActive, MemoryStatusSuperseded, MemoryStatusRejected, MemoryStatusArchived:
		return true
	default:
		return false
	}
}

func IsValidAuthority(a string) bool {
	return a == AuthorityHuman || a == AuthorityAgent || a == AuthorityInferred
}

// ValidateTargetURI strictly validates that raw is either a canonical fdb:// ResourceURI
// (validated via extsdk.ParseURI) or a safe https:// URL.
func ValidateTargetURI(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fmt.Errorf("%w: target_uri is required", ErrInvalidInput)
	}
	if trimmed != raw {
		return fmt.Errorf("%w: target_uri must not have leading or trailing whitespace", ErrInvalidInput)
	}
	if len(trimmed) > 2048 {
		return fmt.Errorf("%w: target_uri exceeds 2048 bytes", ErrInvalidInput)
	}

	if strings.HasPrefix(trimmed, extsdk.URIScheme) {
		if _, err := extsdk.ParseURI(trimmed); err != nil {
			return fmt.Errorf("%w: invalid fdb:// URI: %v", ErrInvalidInput, err)
		}
		return nil
	}

	if strings.HasPrefix(trimmed, "https://") {
		for i := 0; i < len(trimmed); i++ {
			c := trimmed[i]
			if c <= 0x20 || c == 0x7f {
				return fmt.Errorf("%w: target_uri contains control or whitespace character", ErrInvalidInput)
			}
		}
		u, err := url.Parse(trimmed)
		if err != nil {
			return fmt.Errorf("%w: invalid https:// URL: %v", ErrInvalidInput, err)
		}
		if u.Scheme != "https" || strings.TrimSpace(u.Host) == "" {
			return fmt.Errorf("%w: https:// URL requires a valid host", ErrInvalidInput)
		}
		if u.User != nil {
			return fmt.Errorf("%w: https:// URL must not embed credentials", ErrInvalidInput)
		}
		return nil
	}

	return fmt.Errorf("%w: target_uri must start with fdb:// or https://", ErrInvalidInput)
}

func stripURIAnchor(uri string) string {
	if idx := strings.IndexByte(uri, '#'); idx >= 0 {
		return uri[:idx]
	}
	return uri
}

func slugifyProjectName(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	var b strings.Builder
	lastDash := false
	for _, r := range lower {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastDash = false
		} else if r == '-' || r == '_' || r == ' ' || r == '/' || r == '.' {
			if b.Len() > 0 && !lastDash {
				b.WriteByte('-')
				lastDash = true
			}
		}
		if b.Len() >= 48 {
			break
		}
	}
	out := strings.Trim(b.String(), "-_")
	if out == "" {
		return "project"
	}
	return out
}
