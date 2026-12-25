package extsdk

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"strconv"
	"strings"
	"time"
)

const (
	// SchemaVersionV2 is the canonical schemaVersion for fdbase-extension.json v2.0.
	SchemaVersionV2 = "fdbase.ext/v2"
)

// Standard v2 resource lifecycle & downstream projection CloudEvents types.
const (
	EventResourceUpserted      = "resource.upserted"
	EventResourceMoved         = "resource.moved"
	EventResourceDeleted       = "resource.deleted"
	EventRefineryArtifactReady = "refinery.artifact.ready"
)

// Standard UI slot names (exact 12 canonical slots) consumed by the thin UI Shell
// (GET /api/v1/extensions/ui-manifest) and web/src/shell/plugin-registry.ts.
const (
	UISlotNavWorkspace       = "nav.workspace"
	UISlotNavOperations      = "nav.operations"
	UISlotViewRoute          = "view.route"
	UISlotSpaceRightPanel    = "space.rightPanel"
	UISlotSpacePreviewTab    = "space.previewTab"
	UISlotSpaceFileBadge     = "space.fileBadge"
	UISlotSpaceFileAction    = "space.fileAction"
	UISlotResourceDrawer     = "resource.drawer"
	UISlotHubToolRenderer    = "hub.toolRenderer"
	UISlotHubContextProvider = "hub.contextProvider"
	UISlotCommandProvider    = "command.provider"
	UISlotSettingsOpsSection = "settings.opsSection"
)

var standard12UISlots = [...]string{
	UISlotNavWorkspace,
	UISlotNavOperations,
	UISlotViewRoute,
	UISlotSpaceRightPanel,
	UISlotSpacePreviewTab,
	UISlotSpaceFileBadge,
	UISlotSpaceFileAction,
	UISlotResourceDrawer,
	UISlotHubToolRenderer,
	UISlotHubContextProvider,
	UISlotCommandProvider,
	UISlotSettingsOpsSection,
}

// StandardUISlots returns a fresh copy of the exact 12 canonical UI Shell slot identifiers.
func StandardUISlots() []string {
	out := make([]string, len(standard12UISlots))
	copy(out, standard12UISlots[:])
	return out
}

// IsStandardUISlot reports whether slot is one of the exact 12 canonical UI Shell slots.
func IsStandardUISlot(slot string) bool {
	switch slot {
	case UISlotNavWorkspace,
		UISlotNavOperations,
		UISlotViewRoute,
		UISlotSpaceRightPanel,
		UISlotSpacePreviewTab,
		UISlotSpaceFileBadge,
		UISlotSpaceFileAction,
		UISlotResourceDrawer,
		UISlotHubToolRenderer,
		UISlotHubContextProvider,
		UISlotCommandProvider,
		UISlotSettingsOpsSection:
		return true
	default:
		return false
	}
}

// ResolveUISlot maps a slot identifier to one of the 12 canonical UI Shell slots.
// When strict is false, deprecated legacy alias "sidebar.nav" is canonicalized to "nav.workspace".
func ResolveUISlot(slot string, strict bool) (string, bool) {
	if IsStandardUISlot(slot) {
		return slot, true
	}
	if !strict && slot == "sidebar.nav" {
		return UISlotNavWorkspace, true
	}
	return "", false
}

// ScopeLevel distinguishes Cordis runtime scope lifetimes.
type ScopeLevel string

const (
	ScopeLevelHost    ScopeLevel = "host"
	ScopeLevelSpace   ScopeLevel = "space"
	ScopeLevelSession ScopeLevel = "session"
)

// Disposer undoes a registration made against a runtime Scope.
// Calling a Disposer multiple times is safe and idempotent.
type Disposer func()

// EventHandlerFunc handles an immutable CloudEvents v1.0 DomainEvent.
type EventHandlerFunc func(ctx context.Context, evt *DomainEvent) error

// JobMessage carries a single namespaced background job payload.
type JobMessage struct {
	ID          string          `json:"id"`
	Queue       string          `json:"queue"`
	Kind        string          `json:"kind"`
	Payload     json.RawMessage `json:"payload,omitempty"`
	Attempt     int             `json:"attempt,omitempty"`
	MaxAttempts int             `json:"max_attempts,omitempty"`
}

// JobHandler executes a single namespaced background job.
type JobHandler func(ctx context.Context, job JobMessage) error

// Principal captures the authenticated actor and effective permission envelope.
type Principal struct {
	UserID     string            `json:"user_id"`
	OrgID      string            `json:"org_id,omitempty"`
	Role       string            `json:"role,omitempty"`
	SpaceSlug  string            `json:"space_slug,omitempty"`
	Scopes     []string          `json:"scopes,omitempty"`
	SpaceRoles map[string]string `json:"space_roles,omitempty"`
	Attrs      map[string]any    `json:"attrs,omitempty"`
}

type principalContextKey struct{}

// WithPrincipal attaches an authenticated extsdk.Principal to ctx.
func WithPrincipal(ctx context.Context, p Principal) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, principalContextKey{}, p)
}

// PrincipalFromContext retrieves the authenticated extsdk.Principal attached to ctx, if present.
func PrincipalFromContext(ctx context.Context) (Principal, bool) {
	if ctx == nil {
		return Principal{}, false
	}
	p, ok := ctx.Value(principalContextKey{}).(Principal)
	return p, ok
}

// Attr returns the named ABAC attribute from the principal's attribute envelope.
func (p Principal) Attr(key string) (any, bool) {
	if len(p.Attrs) == 0 {
		return nil, false
	}
	v, ok := p.Attrs[key]
	return v, ok
}

// CloneAttrs returns a deep copy of the principal's ABAC attributes so downstream
// callers cannot mutate the principal envelope in place.
func (p Principal) CloneAttrs() map[string]any {
	if len(p.Attrs) == 0 {
		return nil
	}
	return cloneSDKAttrMap(p.Attrs, 0)
}

func cloneSDKAttrMap(src map[string]any, depth int) map[string]any {
	if src == nil || depth > 8 {
		return nil
	}
	out := make(map[string]any, len(src))
	for k, v := range src {
		out[k] = cloneSDKAttrValue(v, depth+1)
	}
	return out
}

func cloneSDKAttrValue(v any, depth int) any {
	switch x := v.(type) {
	case map[string]any:
		if depth > 8 {
			return nil
		}
		return cloneSDKAttrMap(x, depth)
	case []string:
		if x == nil || depth > 8 {
			return nil
		}
		cp := make([]string, len(x))
		copy(cp, x)
		return cp
	case []any:
		if x == nil || depth > 8 {
			return nil
		}
		cp := make([]any, len(x))
		for i, item := range x {
			cp[i] = cloneSDKAttrValue(item, depth+1)
		}
		return cp
	default:
		return v
	}
}

// IsPublicChannelVisibility reports whether visibility denotes a space-wide public #channel
// ("space") subject to DECISIONS #20 minimal public visibility downgrade.
func IsPublicChannelVisibility(visibility string) bool {
	return strings.EqualFold(strings.TrimSpace(visibility), "space")
}

// IsPublicChannelPrincipal reports whether this principal has been downgraded to the
// synthetic channel_public least-privilege execution identity.
func (p Principal) IsPublicChannelPrincipal() bool {
	return strings.EqualFold(strings.TrimSpace(p.Role), RoleChannelPublic)
}

// DerivePublicChannelPrincipal derives a least-privilege extsdk.Principal for tool and
// ontology executions triggered inside a space-wide public #channel (visibility="space",
// DECISIONS #20 / L2-06).
//
// Invariants enforced:
//   - Role is unconditionally downgraded to RoleChannelPublic ("channel_public"), never admin/owner.
//   - UserID is replaced by the synthetic space subject "space:<spaceID>" (or "" if spaceID is empty)
//     so caller-owned private records cannot leak via `object.owner_id == principal.user_id`.
//   - All private Attrs from base (e.g. department, department_id, clearance, regions) are stripped.
//   - Only optional caller-supplied space-public scope attributes (deep-copied) plus canonical
//     public-channel markers ("visibility", "public_space_id", "caller_principals") are retained.
//   - Scopes are narrowed to read-only ["read"] and SpaceRoles is restricted to {spaceID: "read"}.
func DerivePublicChannelPrincipal(base Principal, spaceID string, publicScopeAttrs map[string]any) Principal {
	sid := strings.TrimSpace(spaceID)
	orgID := strings.TrimSpace(base.OrgID)
	spaceSlug := strings.TrimSpace(base.SpaceSlug)

	var attrs map[string]any
	if len(publicScopeAttrs) > 0 {
		attrs = cloneSDKAttrMap(publicScopeAttrs, 0)
	}
	if attrs == nil {
		attrs = make(map[string]any, 3)
	}
	attrs["visibility"] = "space"

	var (
		userID     string
		spaceRoles map[string]string
	)
	if sid != "" {
		userID = "space:" + sid
		attrs["public_space_id"] = sid
		attrs["caller_principals"] = []string{userID}
		spaceRoles = map[string]string{sid: "read"}
	} else {
		delete(attrs, "public_space_id")
		delete(attrs, "caller_principals")
	}

	return Principal{
		UserID:     userID,
		OrgID:      orgID,
		Role:       RoleChannelPublic,
		SpaceSlug:  spaceSlug,
		Scopes:     []string{"read"},
		SpaceRoles: spaceRoles,
		Attrs:      attrs,
	}
}

// roleRank returns a monotonic authority rank matching FDBase RBAC hierarchy.
func roleRank(role string) int {
	r := strings.TrimSpace(role)
	switch {
	case strings.EqualFold(r, RoleOwner):
		return 5
	case strings.EqualFold(r, RoleAdmin):
		return 4
	case strings.EqualFold(r, RoleFDE):
		return 3
	case strings.EqualFold(r, RoleMember):
		return 2
	case strings.EqualFold(r, RoleViewer):
		return 1
	default:
		return 0
	}
}

// HasMinRole reports whether the principal meets or exceeds minRole.
// An empty minRole always returns true.
func (p Principal) HasMinRole(minRole string) bool {
	if isBlank(minRole) {
		return true
	}
	return roleRank(p.Role) >= roleRank(minRole)
}

// HasScope reports whether the principal holds the requested scope (exact match or wildcard "*").
func (p Principal) HasScope(scope string) bool {
	if scope == "" {
		return true
	}
	for _, s := range p.Scopes {
		if s == "*" || s == scope {
			return true
		}
		if strings.HasSuffix(s, ":*") {
			prefix := s[:len(s)-1]
			if strings.HasPrefix(scope, prefix) {
				return true
			}
		}
	}
	return false
}

// HasAllScopes reports whether the principal holds every required scope.
func (p Principal) HasAllScopes(required []string) bool {
	for _, req := range required {
		if !p.HasScope(req) {
			return false
		}
	}
	return true
}

// --- Security Microkernel Primitives (exposed to plugins via KernelFacade) ---

// SecretVault provides scoped access to encrypted plugin secrets (x-secret fields).
// Plaintext secrets are never exposed to frontends or other plugins.
type SecretVault interface {
	GetSecret(ctx context.Context, key string) (string, error)
	SetSecret(ctx context.Context, key, value string) error
	DeleteSecret(ctx context.Context, key string) error
}

// AuditEntry represents an append-only security audit record.
type AuditEntry struct {
	Action     string         `json:"action"`
	PluginSlug string         `json:"plugin_slug,omitempty"`
	ActorID    string         `json:"actor_id,omitempty"`
	SpaceID    string         `json:"space_id,omitempty"`
	SubjectURI string         `json:"subject_uri,omitempty"`
	Outcome    string         `json:"outcome"`
	Metadata   map[string]any `json:"metadata,omitempty"`
	OccurredAt time.Time      `json:"occurred_at"`
}

// AuditRecorder records immutable audit events. Plugins may only append, never mutate or delete.
type AuditRecorder interface {
	Record(ctx context.Context, entry AuditEntry) error
}

// ApprovalRequest submits a HITL approval gate request under a `<plugin>:<kind>` namespace.
type ApprovalRequest struct {
	Kind       string          `json:"kind"`
	SpaceID    string          `json:"space_id,omitempty"`
	SubjectURI string          `json:"subject_uri,omitempty"`
	ActorID    string          `json:"actor_id,omitempty"`
	Summary    string          `json:"summary"`
	Payload    json.RawMessage `json:"payload,omitempty"`
}

// ApprovalDecision is returned after creating or querying an approval gate item.
type ApprovalDecision struct {
	ApprovalID string    `json:"approval_id"`
	Status     string    `json:"status"` // "pending", "approved", "rejected", "expired"
	DecidedBy  string    `json:"decided_by,omitempty"`
	DecidedAt  time.Time `json:"decided_at,omitempty"`
}

// ApprovalGate provides microkernel-enforced HITL approval creation and status lookup.
type ApprovalGate interface {
	CreateApproval(ctx context.Context, req ApprovalRequest) (*ApprovalDecision, error)
	GetApproval(ctx context.Context, approvalID string) (*ApprovalDecision, error)
}

// SafeFS represents a path-traversal-proof root filesystem (backed by Go os.Root).
type SafeFS interface {
	Open(name string) (fs.File, error)
	Stat(name string) (fs.FileInfo, error)
}

// --- ManifestV2 (schemaVersion: "fdbase.ext/v2") ---

// isValidCapToken matches ^[a-z][a-z0-9._:-]{1,127}(?:/[a-z0-9][a-z0-9._-]*)?$ (total length 2..128)
// with zero allocations, supporting versioned capability tokens such as "cap.kb.connector/v1".
func isValidCapToken(s string) bool {
	n := len(s)
	if n < 2 || n > 128 || !isLowerAlpha(s[0]) {
		return false
	}
	slashIdx := -1
	for i := 1; i < n; i++ {
		c := s[i]
		if c == '/' {
			if slashIdx >= 0 || i == n-1 || !isLowerAlnum(s[i+1]) {
				return false
			}
			slashIdx = i
			continue
		}
		if slashIdx >= 0 {
			if !isLowerAlnum(c) && c != '.' && c != '_' && c != '-' {
				return false
			}
			if c == '.' && s[i-1] == '.' {
				return false
			}
			continue
		}
		if !isLowerAlnum(c) && c != '.' && c != '_' && c != ':' && c != '-' {
			return false
		}
	}
	return true
}

// isValidPGCapability matches ^pg\.[a-z][a-z0-9_]*:[a-z0-9_.-]+$ with zero allocations.
func isValidPGCapability(s string) bool {
	n := len(s)
	if n < 6 || s[0] != 'p' || s[1] != 'g' || s[2] != '.' || !isLowerAlpha(s[3]) {
		return false
	}
	i := 4
	for i < n && s[i] != ':' {
		c := s[i]
		if !isLowerAlnum(c) && c != '_' {
			return false
		}
		i++
	}
	if i >= n-1 || s[i] != ':' {
		return false
	}
	for i++; i < n; i++ {
		c := s[i]
		if !isLowerAlnum(c) && c != '_' && c != '.' && c != '-' {
			return false
		}
	}
	return true
}

// UIRenderMode defines the rendering isolation tier of a plugin UI contribution.
// Tier 1 (tone_ir) and Tier 2 (sandboxed_iframe) are open to all plugins.
// Tier 1.5 (trusted_esm) is strictly restricted to official first-party plugins
// verified against the compiled-in FDBase Ed25519 root public key.
type UIRenderMode string

const (
	RenderModeBuiltin         UIRenderMode = "builtin"
	RenderModeToneIR          UIRenderMode = "tone_ir"
	RenderModeSandboxedIframe UIRenderMode = "sandboxed_iframe"
	RenderModeTrustedESM      UIRenderMode = "trusted_esm"
)

// IsValidUIRenderMode reports whether mode is empty or a recognized UIRenderMode.
func IsValidUIRenderMode(mode UIRenderMode) bool {
	switch mode {
	case "", RenderModeBuiltin, RenderModeToneIR, RenderModeSandboxedIframe, RenderModeTrustedESM:
		return true
	default:
		return false
	}
}

// ErrIncompatibleHostSDK is returned when a plugin's HostSDKRange does not match the running host SDK version.
var ErrIncompatibleHostSDK = errors.New("extsdk: incompatible host SDK version")

// HostSDKIncompatibleError provides structured version incompatibility details for callers and UI fallback logic.
type HostSDKIncompatibleError struct {
	HostVersion string
	RangeExpr   string
	Reason      string
}

func (e *HostSDKIncompatibleError) Error() string {
	if e == nil {
		return ErrIncompatibleHostSDK.Error()
	}
	if e.Reason != "" {
		return fmt.Sprintf("%s: host %q does not satisfy %q (%s)", ErrIncompatibleHostSDK.Error(), e.HostVersion, e.RangeExpr, e.Reason)
	}
	return fmt.Sprintf("%s: host %q does not satisfy %q", ErrIncompatibleHostSDK.Error(), e.HostVersion, e.RangeExpr)
}

func (e *HostSDKIncompatibleError) Unwrap() error {
	return ErrIncompatibleHostSDK
}

// ManifestUISpec configures top-level UI rendering mode and host SDK compatibility for a v2 extension.
type ManifestUISpec struct {
	RenderMode     UIRenderMode `json:"renderMode,omitempty" yaml:"renderMode,omitempty"`
	HostSDKRange   string       `json:"hostSdkRange,omitempty" yaml:"hostSdkRange,omitempty"`
	Entry          string       `json:"entry,omitempty" yaml:"entry,omitempty"`
	Platforms      []string     `json:"platforms,omitempty" yaml:"platforms,omitempty"`
	MobileFallback string       `json:"mobileFallback,omitempty" yaml:"mobileFallback,omitempty"`
}

// ManifestV2 models fdbase-extension.json v2 with capability-based DAG declarations,
// plugin-declared authorization scopes, and explicit PostgreSQL capability requirements.
type ManifestV2 struct {
	SchemaVersion    string               `json:"schemaVersion" yaml:"schemaVersion"`
	ID               string               `json:"id" yaml:"id"`
	Slug             string               `json:"slug" yaml:"slug"`
	Version          string               `json:"version" yaml:"version"`
	Name             map[string]string    `json:"name" yaml:"name"`
	Description      map[string]string    `json:"description,omitempty" yaml:"description,omitempty"`
	License          string               `json:"license" yaml:"license"`
	Runtime          RuntimeSpec          `json:"runtime" yaml:"runtime"`
	UI               *ManifestUISpec      `json:"ui,omitempty" yaml:"ui,omitempty"`
	HostSDKRange     string               `json:"hostSdkRange,omitempty" yaml:"hostSdkRange,omitempty"`
	ConfigSchema     map[string]any       `json:"configSchema,omitempty" yaml:"configSchema,omitempty"`
	Storage          *StorageSpec         `json:"storage,omitempty" yaml:"storage,omitempty"`
	MigrationsFS     fs.FS                `json:"-" yaml:"-"`
	Provides         []string             `json:"provides,omitempty" yaml:"provides,omitempty"`
	Requires         []string             `json:"requires,omitempty" yaml:"requires,omitempty"`
	OptionalRequires []string             `json:"optionalRequires,omitempty" yaml:"optionalRequires,omitempty"`
	DeclaredScopes   []string             `json:"declaredScopes,omitempty" yaml:"declaredScopes,omitempty"`
	PGCapabilities   []string             `json:"pgCapabilities,omitempty" yaml:"pgCapabilities,omitempty"`
	Events           *EventHooks          `json:"events,omitempty" yaml:"events,omitempty"`
	Permissions      Permissions          `json:"permissions,omitempty" yaml:"permissions,omitempty"`
	UISlots          []UISlotContribution `json:"uiSlots,omitempty" yaml:"uiSlots,omitempty"`
}

// ParseManifestV2 unmarshals JSON bytes into a ManifestV2 and validates it.
func ParseManifestV2(data []byte) (*ManifestV2, error) {
	if len(data) == 0 {
		return nil, errors.New("manifest v2 payload is empty")
	}
	var m ManifestV2
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("parse manifest v2 json: %w", err)
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

// Validate enforces strict schema, capability, security, and PG requirement invariants on ManifestV2.
func (m *ManifestV2) Validate() error {
	if m == nil {
		return errors.New("manifest v2 is nil")
	}
	if m.SchemaVersion != SchemaVersionV2 {
		return fmt.Errorf("unsupported schemaVersion %q: expected %q", m.SchemaVersion, SchemaVersionV2)
	}
	if !isValidExtID(m.ID) {
		return fmt.Errorf("invalid extension id %q", m.ID)
	}
	if !isValidExtSlug(m.Slug) || strings.Contains(m.Slug, "--") {
		return fmt.Errorf("invalid extension slug %q: must be lowercase alphanumeric with single hyphens", m.Slug)
	}
	if !isValidSemVer(m.Version) {
		return fmt.Errorf("invalid semver version %q", m.Version)
	}
	if err := validateI18nMap("name", m.Name); err != nil {
		return err
	}
	if isBlank(m.License) {
		return errors.New("license is required")
	}

	if err := validateRuntimeSpec(m.License, &m.Runtime); err != nil {
		return err
	}
	if err := validateStorageSpec(m.Storage); err != nil {
		return err
	}
	if err := validateEventHooks(m.Events); err != nil {
		return err
	}
	if err := validatePermissionsSpec(&m.Permissions); err != nil {
		return err
	}
	if m.HostSDKRange != "" {
		if err := ValidateSemVerRangeSyntax(m.HostSDKRange); err != nil {
			return fmt.Errorf("hostSdkRange: %w", err)
		}
	}
	if m.UI != nil {
		if err := validateManifestUISpec(m.UI, m.HostSDKRange); err != nil {
			return err
		}
	}

	// Zero-allocation fast path for typical small Provides slices (<= 8 entries).
	var seenProvides map[string]struct{}
	if len(m.Provides) > 8 {
		seenProvides = make(map[string]struct{}, len(m.Provides))
	}
	for i, capID := range m.Provides {
		if !isValidCapToken(capID) {
			return fmt.Errorf("provides[%d] %q is invalid capability token", i, capID)
		}
		if seenProvides != nil {
			if _, dup := seenProvides[capID]; dup {
				return fmt.Errorf("provides[%d] duplicates capability %q", i, capID)
			}
			seenProvides[capID] = struct{}{}
		} else {
			for j := 0; j < i; j++ {
				if m.Provides[j] == capID {
					return fmt.Errorf("provides[%d] duplicates capability %q", i, capID)
				}
			}
		}
	}
	var seenRequires map[string]struct{}
	if len(m.Requires) > 8 {
		seenRequires = make(map[string]struct{}, len(m.Requires))
	}
	for i, req := range m.Requires {
		if !isValidCapToken(req) {
			return fmt.Errorf("requires[%d] %q is invalid capability token", i, req)
		}
		if req == m.Slug {
			return fmt.Errorf("requires[%d] %q creates immediate self-dependency on own slug", i, req)
		}
		if seenProvides != nil {
			if _, self := seenProvides[req]; self {
				return fmt.Errorf("requires[%d] %q creates immediate self-dependency", i, req)
			}
		} else {
			for _, prov := range m.Provides {
				if prov == req {
					return fmt.Errorf("requires[%d] %q creates immediate self-dependency", i, req)
				}
			}
		}
		if seenRequires != nil {
			if _, dup := seenRequires[req]; dup {
				return fmt.Errorf("requires[%d] duplicates capability %q", i, req)
			}
			seenRequires[req] = struct{}{}
		} else {
			for j := 0; j < i; j++ {
				if m.Requires[j] == req {
					return fmt.Errorf("requires[%d] duplicates capability %q", i, req)
				}
			}
		}
	}
	for i, opt := range m.OptionalRequires {
		if !isValidCapToken(opt) {
			return fmt.Errorf("optionalRequires[%d] %q is invalid capability token", i, opt)
		}
		if opt == m.Slug {
			return fmt.Errorf("optionalRequires[%d] %q creates immediate self-dependency on own slug", i, opt)
		}
		for j := 0; j < i; j++ {
			if m.OptionalRequires[j] == opt {
				return fmt.Errorf("optionalRequires[%d] duplicates capability %q", i, opt)
			}
		}
	}
	var seenScopes map[string]struct{}
	if len(m.DeclaredScopes) > 8 {
		seenScopes = make(map[string]struct{}, len(m.DeclaredScopes))
	}
	for i, scope := range m.DeclaredScopes {
		if !isValidScopeName(scope) {
			return fmt.Errorf("declaredScopes[%d] %q is invalid scope", i, scope)
		}
		if seenScopes != nil {
			if _, dup := seenScopes[scope]; dup {
				return fmt.Errorf("declaredScopes[%d] duplicates scope %q", i, scope)
			}
			seenScopes[scope] = struct{}{}
		} else {
			for j := 0; j < i; j++ {
				if m.DeclaredScopes[j] == scope {
					return fmt.Errorf("declaredScopes[%d] duplicates scope %q", i, scope)
				}
			}
		}
	}
	var seenPGCaps map[string]struct{}
	if len(m.PGCapabilities) > 8 {
		seenPGCaps = make(map[string]struct{}, len(m.PGCapabilities))
	}
	for i, pgCap := range m.PGCapabilities {
		if !isValidPGCapability(pgCap) {
			return fmt.Errorf("pgCapabilities[%d] %q must match 'pg.<kind>:<name>' (e.g. 'pg.extension:vector')", i, pgCap)
		}
		if seenPGCaps != nil {
			if _, dup := seenPGCaps[pgCap]; dup {
				return fmt.Errorf("pgCapabilities[%d] duplicates capability %q", i, pgCap)
			}
			seenPGCaps[pgCap] = struct{}{}
		} else {
			for j := 0; j < i; j++ {
				if m.PGCapabilities[j] == pgCap {
					return fmt.Errorf("pgCapabilities[%d] duplicates capability %q", i, pgCap)
				}
			}
		}
	}
	for i := range m.UISlots {
		if !IsStandardUISlot(m.UISlots[i].Slot) {
			return fmt.Errorf("uiSlots[%d]: non-standard ui slot %q (must be one of the 12 canonical UI Shell slots)", i, m.UISlots[i].Slot)
		}
		if err := m.UISlots[i].Validate(); err != nil {
			return fmt.Errorf("uiSlots[%d]: %w", i, err)
		}
		if m.UISlots[i].RenderMode == RenderModeTrustedESM && isBlank(m.UISlots[i].HostSDKRange) && isBlank(m.EffectiveHostSDKRange()) {
			return fmt.Errorf("uiSlots[%d]: trusted_esm renderMode requires hostSdkRange", i)
		}
	}
	return nil
}

// UsesTrustedESM reports whether the manifest declares Tier 1.5 trusted_esm rendering at the top-level UI spec or any UI slot.
func (m *ManifestV2) UsesTrustedESM() bool {
	if m == nil {
		return false
	}
	if m.UI != nil && m.UI.RenderMode == RenderModeTrustedESM {
		return true
	}
	for i := range m.UISlots {
		if m.UISlots[i].RenderMode == RenderModeTrustedESM {
			return true
		}
	}
	return false
}

// EffectiveHostSDKRange returns the declared hostSdkRange from ui.hostSdkRange, top-level hostSdkRange, or first UI slot.
func (m *ManifestV2) EffectiveHostSDKRange() string {
	if m == nil {
		return ""
	}
	if m.UI != nil && !isBlank(m.UI.HostSDKRange) {
		return strings.TrimSpace(m.UI.HostSDKRange)
	}
	if !isBlank(m.HostSDKRange) {
		return strings.TrimSpace(m.HostSDKRange)
	}
	for i := range m.UISlots {
		if !isBlank(m.UISlots[i].HostSDKRange) {
			return strings.TrimSpace(m.UISlots[i].HostSDKRange)
		}
	}
	return ""
}

func validateManifestUISpec(ui *ManifestUISpec, topRange string) error {
	if ui == nil {
		return nil
	}
	if !IsValidUIRenderMode(ui.RenderMode) {
		return fmt.Errorf("ui.renderMode %q is invalid", ui.RenderMode)
	}
	if ui.HostSDKRange != "" {
		if err := ValidateSemVerRangeSyntax(ui.HostSDKRange); err != nil {
			return fmt.Errorf("ui.hostSdkRange: %w", err)
		}
	}
	if strings.Contains(ui.Entry, "..") {
		return fmt.Errorf("ui.entry %q must not contain path traversal", ui.Entry)
	}
	if ui.RenderMode == RenderModeTrustedESM {
		if isBlank(ui.HostSDKRange) && isBlank(topRange) {
			return errors.New("ui.hostSdkRange is required when ui.renderMode is \"trusted_esm\"")
		}
		if ui.Entry != "" && !isSafeTrustedESMEntry(ui.Entry) {
			return fmt.Errorf("ui.entry %q must be a safe relative or same-origin /api/v1/ext/trusted-esm/ path", ui.Entry)
		}
	}
	return nil
}

func isSafeTrustedESMEntry(entry string) bool {
	e := strings.TrimSpace(entry)
	if e == "" || strings.Contains(e, "..") || strings.Contains(e, "\\") || strings.ContainsAny(e, "\r\n\x00") {
		return false
	}
	lower := strings.ToLower(e)
	if strings.Contains(lower, "://") || strings.HasPrefix(e, "//") || strings.HasPrefix(lower, "javascript:") || strings.HasPrefix(lower, "data:") || strings.HasPrefix(lower, "blob:") {
		return false
	}
	if strings.HasPrefix(e, "/") {
		return strings.HasPrefix(e, "/api/v1/ext/trusted-esm/")
	}
	return true
}

type parsedSemVer struct {
	major int
	minor int
	patch int
	pre   string
}

func parseSemVerCore(raw string) (parsedSemVer, bool) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	if !isValidSemVer(s) {
		return parsedSemVer{}, false
	}
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	var pre string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return parsedSemVer{}, false
	}
	maj, err1 := strconv.Atoi(parts[0])
	min, err2 := strconv.Atoi(parts[1])
	pat, err3 := strconv.Atoi(parts[2])
	if err1 != nil || err2 != nil || err3 != nil {
		return parsedSemVer{}, false
	}
	return parsedSemVer{major: maj, minor: min, patch: pat, pre: pre}, true
}

func compareSemVer(a, b parsedSemVer) int {
	if a.major != b.major {
		if a.major < b.major {
			return -1
		}
		return 1
	}
	if a.minor != b.minor {
		if a.minor < b.minor {
			return -1
		}
		return 1
	}
	if a.patch != b.patch {
		if a.patch < b.patch {
			return -1
		}
		return 1
	}
	if a.pre == b.pre {
		return 0
	}
	if a.pre == "" {
		return 1
	}
	if b.pre == "" {
		return -1
	}
	if a.pre < b.pre {
		return -1
	}
	return 1
}

type semVerComparator struct {
	op  string
	ver parsedSemVer
}

func parseSemVerRangeGroups(rangeExpr string) ([][]semVerComparator, error) {
	trimmed := strings.TrimSpace(rangeExpr)
	if trimmed == "" {
		return nil, errors.New("semver range expression is empty")
	}
	orParts := strings.Split(trimmed, "||")
	groups := make([][]semVerComparator, 0, len(orParts))
	for _, rawGroup := range orParts {
		g := strings.TrimSpace(rawGroup)
		if g == "" {
			return nil, fmt.Errorf("invalid empty clause in semver range %q", rangeExpr)
		}
		tokens := strings.Fields(strings.ReplaceAll(g, ",", " "))
		if len(tokens) == 0 {
			return nil, fmt.Errorf("invalid empty clause in semver range %q", rangeExpr)
		}
		comps := make([]semVerComparator, 0, len(tokens))
		for _, tok := range tokens {
			op := "="
			verStr := tok
			switch {
			case strings.HasPrefix(tok, ">="):
				op, verStr = ">=", tok[2:]
			case strings.HasPrefix(tok, "<="):
				op, verStr = "<=", tok[2:]
			case strings.HasPrefix(tok, ">"):
				op, verStr = ">", tok[1:]
			case strings.HasPrefix(tok, "<"):
				op, verStr = "<", tok[1:]
			case strings.HasPrefix(tok, "="):
				op, verStr = "=", tok[1:]
			case strings.HasPrefix(tok, "^"):
				op, verStr = "^", tok[1:]
			case strings.HasPrefix(tok, "~"):
				op, verStr = "~", tok[1:]
			}
			v, ok := parseSemVerCore(verStr)
			if !ok {
				return nil, fmt.Errorf("invalid semver comparator %q in range %q", tok, rangeExpr)
			}
			comps = append(comps, semVerComparator{op: op, ver: v})
		}
		groups = append(groups, comps)
	}
	return groups, nil
}

func matchComparator(host parsedSemVer, c semVerComparator) bool {
	cmp := compareSemVer(host, c.ver)
	switch c.op {
	case "=":
		return cmp == 0
	case ">=":
		return cmp >= 0
	case "<=":
		return cmp <= 0
	case ">":
		return cmp > 0
	case "<":
		return cmp < 0
	case "^":
		if cmp < 0 {
			return false
		}
		var upper parsedSemVer
		switch {
		case c.ver.major > 0:
			upper = parsedSemVer{major: c.ver.major + 1}
		case c.ver.minor > 0:
			upper = parsedSemVer{major: 0, minor: c.ver.minor + 1}
		default:
			upper = parsedSemVer{major: 0, minor: 0, patch: c.ver.patch + 1}
		}
		return compareSemVer(host, upper) < 0
	case "~":
		if cmp < 0 {
			return false
		}
		upper := parsedSemVer{major: c.ver.major, minor: c.ver.minor + 1}
		return compareSemVer(host, upper) < 0
	default:
		return false
	}
}

// ValidateSemVerRangeSyntax checks that rangeExpr is a well-formed SemVer range expression
// (e.g. ">=1.0.0 <2.0.0", "^1.2.0", "~1.0.0", "1.0.0 || >=2.0.0 <3.0.0").
func ValidateSemVerRangeSyntax(rangeExpr string) error {
	_, err := parseSemVerRangeGroups(rangeExpr)
	return err
}

// ValidateHostSDKRange verifies that hostVer satisfies rangeExpr and returns a structured
// *HostSDKIncompatibleError (wrapping ErrIncompatibleHostSDK) whenever incompatible.
func ValidateHostSDKRange(hostVer, rangeExpr string) error {
	host, ok := parseSemVerCore(hostVer)
	if !ok {
		return &HostSDKIncompatibleError{
			HostVersion: hostVer,
			RangeExpr:   rangeExpr,
			Reason:      "invalid host semver",
		}
	}
	groups, err := parseSemVerRangeGroups(rangeExpr)
	if err != nil {
		return &HostSDKIncompatibleError{
			HostVersion: hostVer,
			RangeExpr:   rangeExpr,
			Reason:      err.Error(),
		}
	}
	for _, group := range groups {
		matchedAll := true
		for _, comp := range group {
			if !matchComparator(host, comp) {
				matchedAll = false
				break
			}
		}
		if matchedAll {
			return nil
		}
	}
	return &HostSDKIncompatibleError{
		HostVersion: hostVer,
		RangeExpr:   rangeExpr,
		Reason:      "version outside required range",
	}
}

// RequiresPGCapability reports whether this manifest declares the given PG capability (e.g. "pg.extension:vector").
func (m *ManifestV2) RequiresPGCapability(capName string) bool {
	if m == nil {
		return false
	}
	for _, c := range m.PGCapabilities {
		if c == capName {
			return true
		}
	}
	return false
}

// FromManifestV1 upgrades a v1 Manifest into a compatible ManifestV2.
func FromManifestV1(m *Manifest) *ManifestV2 {
	if m == nil {
		return nil
	}
	var provides []string
	for _, slot := range m.ContributedSlots() {
		provides = append(provides, "fdb.v1."+string(slot))
	}
	v2 := &ManifestV2{
		SchemaVersion:  SchemaVersionV2,
		ID:             m.ID,
		Slug:           m.Slug,
		Version:        m.Version,
		Name:           m.Name,
		Description:    m.Description,
		License:        m.License,
		Runtime:        m.Runtime,
		ConfigSchema:   m.ConfigSchema,
		Storage:        m.Storage,
		Provides:       provides,
		DeclaredScopes: append([]string(nil), m.Permissions.Scopes...),
		Events:         m.Events,
		Permissions:    m.Permissions,
	}
	return v2
}

// ToManifestV1 projects a ManifestV2 into a v1 Manifest for legacy registry/catalog APIs.
func (m *ManifestV2) ToManifestV1() *Manifest {
	if m == nil {
		return nil
	}
	return &Manifest{
		SchemaVersion: SchemaVersionV1,
		ID:            m.ID,
		Slug:          m.Slug,
		Version:       m.Version,
		Name:          m.Name,
		Description:   m.Description,
		License:       m.License,
		Runtime:       m.Runtime,
		ConfigSchema:  m.ConfigSchema,
		Storage:       m.Storage,
		Events:        m.Events,
		Permissions:   m.Permissions,
	}
}

// --- First-Class v2 Capability Interfaces ---

// ResolvedResource is the canonical preview/metadata projection returned by a ResourceResolver.
type ResolvedResource struct {
	URI       string         `json:"uri"`
	Title     string         `json:"title"`
	Kind      string         `json:"kind"`
	Provider  string         `json:"provider"`
	SpaceSlug string         `json:"space_slug"`
	MimeType  string         `json:"mime_type,omitempty"`
	Summary   string         `json:"summary,omitempty"`
	UpdatedAt time.Time      `json:"updated_at,omitempty"`
	Metadata  map[string]any `json:"metadata,omitempty"`
}

// ResourceResolver resolves fdb:// URIs owned by a plugin into metadata/preview cards.
type ResourceResolver interface {
	CanResolve(uri ResourceURI) bool
	ResolveResource(ctx context.Context, principal Principal, uri ResourceURI) (*ResolvedResource, error)
}

// SearchQuery configures a federated native search request dispatched to SearchProviders.
type SearchQuery struct {
	Query      string         `json:"query"`
	SpaceSlugs []string       `json:"space_slugs,omitempty"`
	Kinds      []string       `json:"kinds,omitempty"`
	Limit      int            `json:"limit,omitempty"`
	Cursor     string         `json:"cursor,omitempty"`
	Filters    map[string]any `json:"filters,omitempty"`
}

// SearchHit represents a single native or semantic search match.
type SearchHit struct {
	URI       string         `json:"uri"`
	Title     string         `json:"title"`
	Snippet   string         `json:"snippet,omitempty"`
	Kind      string         `json:"kind"`
	Provider  string         `json:"provider"`
	SpaceSlug string         `json:"space_slug"`
	Score     float64        `json:"score"`
	Anchor    string         `json:"anchor,omitempty"`
	UpdatedAt time.Time      `json:"updated_at,omitempty"`
	Metadata  map[string]any `json:"metadata,omitempty"`
}

// SearchResponse carries hits returned by a SearchProvider.
type SearchResponse struct {
	Hits       []SearchHit `json:"hits"`
	NextCursor string      `json:"next_cursor,omitempty"`
	TotalHint  int         `json:"total_hint,omitempty"`
}

// SearchProvider executes native push-down search (SQL/FTS/rg/git grep or optional vector search).
type SearchProvider interface {
	SearchProviderName() string
	Search(ctx context.Context, principal Principal, q SearchQuery) (*SearchResponse, error)
}

// Canonical ToolSpec.Ecosystem identifiers for the UnifiedNodeCatalog.
const (
	EcosystemNative       = "native"
	EcosystemOntology     = "ontology"
	EcosystemMCP          = "mcp"
	EcosystemOpenAPI      = "openapi"
	EcosystemDify         = "dify"
	EcosystemActivepieces = "activepieces"
	EcosystemN8N          = "n8n"
	EcosystemN8NCommunity = "n8n_community"
)

// IsValidToolEcosystem reports whether eco is empty or a supported ToolSpec.Ecosystem value.
func IsValidToolEcosystem(eco string) bool {
	switch strings.TrimSpace(eco) {
	case "", EcosystemNative, EcosystemOntology, EcosystemMCP, EcosystemOpenAPI,
		EcosystemDify, EcosystemActivepieces, EcosystemN8N, EcosystemN8NCommunity:
		return true
	default:
		return false
	}
}

// ToolSpec defines a unified Agent + MCP callable tool specification.
type ToolSpec struct {
	Name             string         `json:"name"`
	Title            string         `json:"title,omitempty"`
	Description      string         `json:"description"`
	PluginSlug       string         `json:"plugin_slug,omitempty"`
	RiskLevel        RiskLevel      `json:"risk_level,omitempty"`
	ReadOnly         bool           `json:"read_only,omitempty"`
	RequiredScopes   []string       `json:"required_scopes,omitempty"`
	InputSchema      map[string]any `json:"input_schema,omitempty"`
	OutputSchema     map[string]any `json:"output_schema,omitempty"`
	Ecosystem        string         `json:"ecosystem,omitempty"`
	CredentialSchema map[string]any `json:"credential_schema,omitempty"`
	DynamicOptions   []string       `json:"dynamic_options,omitempty"`
	Category         string         `json:"category,omitempty"`
}

// Validate checks ToolSpec required fields and optional ecosystem metadata.
func (s ToolSpec) Validate() error {
	if isBlank(s.Name) {
		return errors.New("tool spec name is required")
	}
	if s.RiskLevel != "" {
		switch s.RiskLevel {
		case RiskL0, RiskL1, RiskL2, RiskL3:
		default:
			return fmt.Errorf("invalid tool risk_level %q", s.RiskLevel)
		}
	}
	if !IsValidToolEcosystem(s.Ecosystem) {
		return fmt.Errorf("invalid tool ecosystem %q", s.Ecosystem)
	}
	for i, opt := range s.DynamicOptions {
		if isBlank(opt) {
			return fmt.Errorf("tool dynamic_options[%d] must not be blank", i)
		}
	}
	return nil
}

// ToolInvocation carries a single zero-copy tool call invocation.
type ToolInvocation struct {
	ToolName               string          `json:"tool_name"`
	Arguments              json.RawMessage `json:"arguments,omitempty"`
	Principal              Principal       `json:"principal,omitempty"`
	SpaceSlug              string          `json:"space_slug,omitempty"`
	ConversationVisibility string          `json:"conversation_visibility,omitempty"`
	TraceID                string          `json:"trace_id,omitempty"`
}

// ToolResult carries the structured output of a tool execution.
type ToolResult struct {
	Content    string          `json:"content,omitempty"`
	Data       json.RawMessage `json:"data,omitempty"`
	IsError    bool            `json:"is_error,omitempty"`
	NeedsHITL  bool            `json:"needs_hitl,omitempty"`
	ApprovalID string          `json:"approval_id,omitempty"`
}

// ToolHandler executes a single tool invocation.
type ToolHandler func(ctx context.Context, req ToolInvocation) (*ToolResult, error)

// ToolProvider contributes a set of unified Agent + MCP tools.
type ToolProvider interface {
	Tools() []ToolSpec
	ExecuteTool(ctx context.Context, req ToolInvocation) (*ToolResult, error)
}

// ContextRequest asks a ContextProvider to contribute deterministic context blocks within a token budget.
type ContextRequest struct {
	SpaceSlug   string    `json:"space_slug"`
	Query       string    `json:"query,omitempty"`
	URIs        []string  `json:"uris,omitempty"`
	TokenBudget int       `json:"token_budget,omitempty"`
	Principal   Principal `json:"principal,omitempty"`
}

// ContextItem is a deterministic context fragment injected into Agent prompts.
type ContextItem struct {
	URI        string         `json:"uri"`
	Title      string         `json:"title,omitempty"`
	Content    string         `json:"content"`
	TokenCount int            `json:"token_count,omitempty"`
	Priority   int            `json:"priority,omitempty"`
	Metadata   map[string]any `json:"metadata,omitempty"`
}

// ContextProvider supplies domain context packs (e.g., project memory, active workspace state).
type ContextProvider interface {
	ContextProviderName() string
	BuildContext(ctx context.Context, req ContextRequest) ([]ContextItem, error)
}

// ApprovalEvent notifies an ApprovalHook of an approval state transition.
type ApprovalEvent struct {
	ApprovalID string          `json:"approval_id"`
	Kind       string          `json:"kind"`
	SpaceID    string          `json:"space_id,omitempty"`
	SubjectURI string          `json:"subject_uri,omitempty"`
	Status     string          `json:"status"`
	ActorID    string          `json:"actor_id,omitempty"`
	Payload    json.RawMessage `json:"payload,omitempty"`
	DecidedAt  time.Time       `json:"decided_at"`
}

// ApprovalHook reacts when a microkernel HITL approval of its namespace is decided.
type ApprovalHook interface {
	HandlesApprovalKind(kind string) bool
	OnApprovalDecided(ctx context.Context, evt ApprovalEvent) error
}

// SpaceDeleteHook reacts before a Space is deleted so plugins can clean up
// space-scoped state or veto deletion by returning a non-nil error.
type SpaceDeleteHook interface {
	SpaceDeleteHookName() string
	OnSpaceDelete(ctx context.Context, spaceID, orgID string) error
}

// SpaceDeleteHookFunc adapts a plain function into a SpaceDeleteHook.
type SpaceDeleteHookFunc struct {
	Name string
	Fn   func(ctx context.Context, spaceID, orgID string) error
}

// SpaceDeleteHookName returns the registered hook name.
func (f SpaceDeleteHookFunc) SpaceDeleteHookName() string { return f.Name }

// OnSpaceDelete invokes Fn if non-nil.
func (f SpaceDeleteHookFunc) OnSpaceDelete(ctx context.Context, spaceID, orgID string) error {
	if f.Fn == nil {
		return nil
	}
	return f.Fn(ctx, spaceID, orgID)
}

// ChannelDriver delivers interactive cards over an external IM/notification channel.
type ChannelDriver interface {
	DriverName() string
	SendCard(ctx context.Context, threadKey string, card *AbstractCardIR) (externalMsgID string, err error)
	UpdateCard(ctx context.Context, threadKey, externalMsgID string, card *AbstractCardIR) error
}

// TextProjectionMeta describes a projected plain-text / markdown stream exported for optional downstream indexers.
type TextProjectionMeta struct {
	URI        string         `json:"uri"`
	Rev        string         `json:"rev,omitempty"`
	MimeType   string         `json:"mime_type,omitempty"`
	Language   string         `json:"language,omitempty"`
	ByteLength int64          `json:"byte_length,omitempty"`
	Sections   []string       `json:"sections,omitempty"`
	Metadata   map[string]any `json:"metadata,omitempty"`
}

// TextProjector exposes a raw/structured text stream for optional downstream consumers
// (such as ext-refinery or ext-rag-pgvector) without coupling upstream producers to chunking.
type TextProjector interface {
	CanProject(uri ResourceURI) bool
	ProjectText(ctx context.Context, uri ResourceURI) (io.ReadCloser, TextProjectionMeta, error)
}

// Standard UI slot metadata constants for generic file preview / slot rendering (L2 protocol, zero domain hardcoding).
const (
	PreviewRenderModeStreamPDF = "stream_pdf"
	PreviewRenderModeIframe    = "iframe"

	PreviewModeView = "view"
	PreviewModeEdit = "edit"

	PlatformWeb     = "web"
	PlatformDesktop = "desktop"
	PlatformMobile  = "mobile"
)

// SlotFileMatch describes generic file matching criteria carried in space.previewTab slot Props/meta.
type SlotFileMatch struct {
	Extensions []string `json:"extensions,omitempty" yaml:"extensions,omitempty"`
	MimeTypes  []string `json:"mime_types,omitempty" yaml:"mime_types,omitempty"`
	MaxBytes   int64    `json:"max_bytes,omitempty" yaml:"max_bytes,omitempty"`
}

// SlotMobileFallback describes graceful native fallback presentation on mobile clients.
type SlotMobileFallback struct {
	Mode          string `json:"mode,omitempty" yaml:"mode,omitempty"`
	TitleZH       string `json:"title_zh,omitempty" yaml:"title_zh,omitempty"`
	TitleEN       string `json:"title_en,omitempty" yaml:"title_en,omitempty"`
	HintZH        string `json:"hint_zh,omitempty" yaml:"hint_zh,omitempty"`
	HintEN        string `json:"hint_en,omitempty" yaml:"hint_en,omitempty"`
	ActionLabelZH string `json:"action_label_zh,omitempty" yaml:"action_label_zh,omitempty"`
	ActionLabelEN string `json:"action_label_en,omitempty" yaml:"action_label_en,omitempty"`
}

// ValidateUISlotSessionEndpoint validates a same-origin relative session_endpoint path declared
// in UI slot Props/meta (must start with "/", disallow protocol-relative "//", traversal, controls,
// backslashes, and percent-encoded traversal).
func ValidateUISlotSessionEndpoint(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > 512 || s[0] != '/' {
		return "", false
	}
	if len(s) >= 2 && s[1] == '/' {
		return "", false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c >= 0x7f || c == '\\' {
			return "", false
		}
		if c == '%' && i+2 < len(s) {
			b1 := s[i+1] | 0x20
			b2 := s[i+2] | 0x20
			if (b1 == '2' && b2 == 'e') || (b1 == '5' && b2 == 'c') || (s[i+1] == '0' && s[i+2] == '0') {
				return "", false
			}
		}
	}
	pathPart := s
	if q := strings.IndexAny(s, "?#"); q >= 0 {
		pathPart = s[:q]
	}
	if hasDotPathSegment(pathPart) {
		return "", false
	}
	return s, true
}

func validatePreviewSlotProps(props map[string]any) error {
	if len(props) == 0 {
		return nil
	}
	if rawRM, ok := props["render_mode"]; ok && rawRM != nil {
		rm, ok := rawRM.(string)
		if !ok {
			return errors.New("ui slot props.render_mode must be a string")
		}
		rm = strings.TrimSpace(rm)
		if rm != "" && rm != PreviewRenderModeStreamPDF && rm != PreviewRenderModeIframe {
			return fmt.Errorf("ui slot props.render_mode %q must be %q or %q", rm, PreviewRenderModeStreamPDF, PreviewRenderModeIframe)
		}
	}
	if rawSE, ok := props["session_endpoint"]; ok && rawSE != nil {
		se, ok := rawSE.(string)
		if !ok {
			return errors.New("ui slot props.session_endpoint must be a string")
		}
		if strings.TrimSpace(se) != "" {
			if _, valid := ValidateUISlotSessionEndpoint(se); !valid {
				return fmt.Errorf("ui slot props.session_endpoint %q must be a safe same-origin relative path", se)
			}
		}
	}
	if rawModes, ok := props["modes"]; ok && rawModes != nil {
		modes, ok := toStringSlice(rawModes)
		if !ok {
			return errors.New("ui slot props.modes must be a string array")
		}
		for _, m := range modes {
			if m != PreviewModeView && m != PreviewModeEdit {
				return fmt.Errorf("ui slot props.modes contains invalid mode %q (expected view or edit)", m)
			}
		}
	}
	if rawPlatforms, ok := props["platforms"]; ok && rawPlatforms != nil {
		platforms, ok := toStringSlice(rawPlatforms)
		if !ok {
			return errors.New("ui slot props.platforms must be a string array")
		}
		for _, p := range platforms {
			if p != PlatformWeb && p != PlatformDesktop && p != PlatformMobile {
				return fmt.Errorf("ui slot props.platforms contains invalid platform %q (expected web, desktop, or mobile)", p)
			}
		}
	}
	if rawFM, ok := props["file_match"]; ok && rawFM != nil {
		switch fm := rawFM.(type) {
		case map[string]any:
			if exts, exists := fm["extensions"]; exists && exts != nil {
				if _, ok := toStringSlice(exts); !ok {
					return errors.New("ui slot props.file_match.extensions must be a string array")
				}
			}
			if mimes, exists := fm["mime_types"]; exists && mimes != nil {
				if _, ok := toStringSlice(mimes); !ok {
					return errors.New("ui slot props.file_match.mime_types must be a string array")
				}
			}
			if mb, exists := fm["max_bytes"]; exists && mb != nil {
				switch n := mb.(type) {
				case int:
					if n < 0 {
						return errors.New("ui slot props.file_match.max_bytes must be >= 0")
					}
				case int64:
					if n < 0 {
						return errors.New("ui slot props.file_match.max_bytes must be >= 0")
					}
				case float64:
					if n < 0 {
						return errors.New("ui slot props.file_match.max_bytes must be >= 0")
					}
				default:
					return errors.New("ui slot props.file_match.max_bytes must be a number")
				}
			}
		case SlotFileMatch:
			if fm.MaxBytes < 0 {
				return errors.New("ui slot props.file_match.max_bytes must be >= 0")
			}
		case *SlotFileMatch:
			if fm != nil && fm.MaxBytes < 0 {
				return errors.New("ui slot props.file_match.max_bytes must be >= 0")
			}
		default:
			return errors.New("ui slot props.file_match must be an object")
		}
	}
	return nil
}

func toStringSlice(v any) ([]string, bool) {
	switch x := v.(type) {
	case []string:
		return x, true
	case []any:
		out := make([]string, len(x))
		for i, item := range x {
			s, ok := item.(string)
			if !ok {
				return nil, false
			}
			out[i] = s
		}
		return out, true
	default:
		return nil, false
	}
}
