package devstudio

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/manifest"
)

const (
	// App kinds stored in apps.kind.
	AppKindFirstParty     = "first_party"
	AppKindContainer      = "container"
	AppKindStaticMicroapp = "static_microapp"
	AppKindViewApp        = "view_app"

	// App PostgreSQL isolation modes stored in apps.isolation_mode.
	IsolationModeNone           = "none"
	IsolationModeIsolatedSchema = "isolated_schema"
	IsolationModeSeparateDB     = "separate_db"

	// DevWork kinds stored in dev_works.kind.
	DevWorkKindViewApp        = "view_app"
	DevWorkKindStaticMicroapp = "static_microapp"
	DevWorkKindContainerApp   = "container_app"
	DevWorkKindWidget         = "widget"

	// DevWork lifecycle statuses stored in dev_works.status.
	DevWorkStatusDraft         = "draft"
	DevWorkStatusTesting       = "testing"
	DevWorkStatusPendingReview = "pending_review"
	DevWorkStatusPublished     = "published"
	DevWorkStatusArchived      = "archived"

	// MCP transport & exposure policies.
	MCPTransportStreamableHTTP = "streamable_http"
	MCPTransportStdio          = "stdio"
	MCPExposureDeferred        = "deferred"
	MCPExposureEager           = "eager"

	// DefaultAppPGConnLimit and DefaultAppPGStmtTimeoutSec are safe defaults for isolated PG roles.
	DefaultAppPGConnLimit      = 10
	DefaultAppPGStmtTimeoutSec = 30
)

// Sentinel errors returned by mod-dev-studio.
var (
	ErrNotFound          = errors.New("devstudio: not found")
	ErrInvalidInput      = errors.New("devstudio: invalid input")
	ErrConflict          = errors.New("devstudio: conflict")
	ErrDatabaseRequired  = errors.New("devstudio: postgresql pool is required")
	ErrVaultRequired     = errors.New("devstudio: crypto vault is required for encrypted secrets")
	ErrInvalidToneBlocks = errors.New("devstudio: invalid Tone Blocks IR")
	ErrReleaseExists     = errors.New("devstudio: release version already exists and is immutable")
	ErrReleaseNotFound   = errors.New("devstudio: release version not found")
	ErrMaliciousSkill    = errors.New("devstudio: skill failed static security scan")
	ErrPermissionDenied  = errors.New("devstudio: permission denied")
)

// MaliciousSkillError wraps ErrMaliciousSkill with the detailed static scan report.
type MaliciousSkillError struct {
	Report manifest.ScanReport
}

func (e *MaliciousSkillError) Error() string {
	if len(e.Report.Findings) == 0 {
		return ErrMaliciousSkill.Error()
	}
	first := e.Report.Findings[0]
	return fmt.Sprintf("%s: %d finding(s), first=%s at line %d (%s)",
		ErrMaliciousSkill.Error(), len(e.Report.Findings), first.RuleID, first.Line, first.Description)
}

func (e *MaliciousSkillError) Unwrap() error {
	return ErrMaliciousSkill
}

// AppRelease represents an immutable published release snapshot of an application.
type AppRelease struct {
	Version         string         `json:"version"`
	Digest          string         `json:"digest"`
	PreviousVersion string         `json:"previous_version,omitempty"`
	ArtifactPayload map[string]any `json:"artifact_payload,omitempty"`
	PublishedAt     time.Time      `json:"published_at"`
}

// App represents a hosted L1/L2/L3 application in the `apps` table.
type App struct {
	ID                   string         `json:"id"`
	OrgID                string         `json:"org_id"`
	SpaceID              string         `json:"space_id,omitempty"`
	Slug                 string         `json:"slug"`
	Name                 string         `json:"name"`
	Kind                 string         `json:"kind"`
	IsolationMode        string         `json:"isolation_mode"`
	PGRoleName           string         `json:"pg_role_name,omitempty"`
	PGSchemaName         string         `json:"pg_schema_name,omitempty"`
	ActiveReleaseVersion string         `json:"active_release_version,omitempty"`
	Releases             []AppRelease   `json:"releases"`
	Manifest             map[string]any `json:"manifest"`
	HasHMACSecret        bool           `json:"has_hmac_secret"`
	UpstreamURL          string         `json:"upstream_url,omitempty"`
	Enabled              bool           `json:"enabled"`
	CreatedAt            time.Time      `json:"created_at"`
	UpdatedAt            time.Time      `json:"updated_at"`
}

// DevWork represents a Dev Studio project artifact in `dev_works`.
type DevWork struct {
	ID           string         `json:"id"`
	OrgID        string         `json:"org_id"`
	SpaceID      string         `json:"space_id,omitempty"`
	OwnerID      string         `json:"owner_id,omitempty"`
	Slug         string         `json:"slug"`
	Name         string         `json:"name"`
	Kind         string         `json:"kind"`
	Status       string         `json:"status"`
	Manifest     map[string]any `json:"manifest"`
	Version      string         `json:"version"`
	ArtifactPath string         `json:"artifact_path,omitempty"`
	CreatedAt    time.Time      `json:"created_at"`
	UpdatedAt    time.Time      `json:"updated_at"`
}

// Skill represents a vetted SKILL.md document in `skills`.
type Skill struct {
	ID          string              `json:"id"`
	OrgID       string              `json:"org_id"`
	SpaceID     string              `json:"space_id,omitempty"`
	Slug        string              `json:"slug"`
	Name        string              `json:"name"`
	Description string              `json:"description,omitempty"`
	Version     string              `json:"version"`
	SourcePath  string              `json:"source_path,omitempty"`
	ContentMD   string              `json:"content_md"`
	ScanReport  manifest.ScanReport `json:"scan_report"`
	Enabled     bool                `json:"enabled"`
	CreatedAt   time.Time           `json:"created_at"`
	UpdatedAt   time.Time           `json:"updated_at"`
}

// MCPServer represents a registered external MCP server in `mcp_servers`.
type MCPServer struct {
	ID            string    `json:"id"`
	OrgID         string    `json:"org_id"`
	SpaceID       string    `json:"space_id,omitempty"`
	Slug          string    `json:"slug"`
	Name          string    `json:"name"`
	Transport     string    `json:"transport"`
	EndpointURL   string    `json:"endpoint_url"`
	HasAuthConfig bool      `json:"has_auth_config"`
	Exposure      string    `json:"exposure"`
	Enabled       bool      `json:"enabled"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

// MCPToolSummary describes a single tool discovered from an MCP server via JSON-RPC `tools/list`.
type MCPToolSummary struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	InputSchema map[string]any `json:"input_schema,omitempty"`
}

// MCPProbeResult carries the live JSON-RPC `initialize` + `tools/list` probe outcome for an MCP server.
type MCPProbeResult struct {
	ServerID        string           `json:"server_id"`
	Slug            string           `json:"slug"`
	Transport       string           `json:"transport"`
	OK              bool             `json:"ok"`
	ProtocolVersion string           `json:"protocol_version,omitempty"`
	ServerName      string           `json:"server_name,omitempty"`
	ServerVersion   string           `json:"server_version,omitempty"`
	Tools           []MCPToolSummary `json:"tools"`
	LatencyMS       int64            `json:"latency_ms"`
	Message         string           `json:"message,omitempty"`
	CheckedAt       time.Time        `json:"checked_at"`
}

// IsValidAppKind checks whether kind is a supported apps.kind value.
func IsValidAppKind(kind string) bool {
	switch kind {
	case AppKindFirstParty, AppKindContainer, AppKindStaticMicroapp, AppKindViewApp:
		return true
	default:
		return false
	}
}

// IsValidIsolationMode checks whether mode is a supported apps.isolation_mode value.
func IsValidIsolationMode(mode string) bool {
	switch mode {
	case IsolationModeNone, IsolationModeIsolatedSchema, IsolationModeSeparateDB:
		return true
	default:
		return false
	}
}

// IsValidDevWorkKind checks whether kind is a supported dev_works.kind value.
func IsValidDevWorkKind(kind string) bool {
	switch kind {
	case DevWorkKindViewApp, DevWorkKindStaticMicroapp, DevWorkKindContainerApp, DevWorkKindWidget:
		return true
	default:
		return false
	}
}

// IsValidDevWorkStatus checks whether status is a supported dev_works.status value.
func IsValidDevWorkStatus(status string) bool {
	switch status {
	case DevWorkStatusDraft, DevWorkStatusTesting, DevWorkStatusPendingReview, DevWorkStatusPublished, DevWorkStatusArchived:
		return true
	default:
		return false
	}
}

var reResourceSlug = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,62}[a-z0-9]$|^[a-z]$`)

func validateResourceSlug(slug string) error {
	if !reResourceSlug.MatchString(slug) || strings.Contains(slug, "--") || strings.Contains(slug, "__") {
		return fmt.Errorf("invalid slug %q: must be lowercase alphanumeric with single '-' or '_'", slug)
	}
	return nil
}
