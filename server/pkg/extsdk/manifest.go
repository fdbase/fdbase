package extsdk

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

const (
	// SchemaVersionV1 is the canonical schemaVersion for fdbase-extension.json v1.0.
	SchemaVersionV1 = "fdbase.ext/v1"

	// MaxCallbackTokenBytes enforces the FDBase Channel Plugin Protocol v1.0 hard limit.
	MaxCallbackTokenBytes = 32
)

// RuntimeTier represents the 4 progressive execution tiers of an FDBase extension.
type RuntimeTier string

const (
	TierDeclarative RuntimeTier = "declarative"
	TierInProcess   RuntimeTier = "in_process"
	TierSidecar     RuntimeTier = "sidecar"
	TierContainer   RuntimeTier = "container"
)

// TransportType defines how the microkernel communicates with an extension.
type TransportType string

const (
	TransportNone           TransportType = "none"
	TransportBuiltin        TransportType = "builtin"
	TransportReverseWS      TransportType = "reverse_ws"
	TransportHTTPWebhook    TransportType = "http_webhook"
	TransportStreamableHTTP TransportType = "streamable_http"
	TransportUnixSocket     TransportType = "unix_socket"
	TransportContainer      TransportType = "container"
)

// PGIsolationMode defines the PostgreSQL isolation level for an extension.
type PGIsolationMode string

const (
	IsolationNone            PGIsolationMode = "none"
	IsolationModuleNamespace PGIsolationMode = "module_namespace"
	IsolationAppSchema       PGIsolationMode = "app_schema"
	IsolationSeparateDB      PGIsolationMode = "separate_db"
)

// RiskLevel classifies tool execution risk (L0 read -> L3 mandatory HITL).
type RiskLevel string

const (
	RiskL0 RiskLevel = "L0"
	RiskL1 RiskLevel = "L1"
	RiskL2 RiskLevel = "L2"
	RiskL3 RiskLevel = "L3"
)

// SlotType identifies one of the 8 orthogonal FDBase extension contribution points.
//
// Deprecated: Use capability tokens (ManifestV2.Provides / Requires) in v2.
type SlotType string

const (
	SlotStorage  SlotType = "storage"
	SlotSource   SlotType = "source"
	SlotOperator SlotType = "operator"
	SlotChannel  SlotType = "channel"
	SlotHarness  SlotType = "harness"
	SlotTool     SlotType = "tool"
	SlotUI       SlotType = "ui"
	SlotApp      SlotType = "app"
)

// AllSlots enumerates all 8 orthogonal contribution points in canonical order.
var AllSlots = []SlotType{
	SlotStorage,
	SlotSource,
	SlotOperator,
	SlotChannel,
	SlotHarness,
	SlotTool,
	SlotUI,
	SlotApp,
}

// Role constants matching FDBase RBAC hierarchy.
const (
	RoleOwner  = "owner"
	RoleAdmin  = "admin"
	RoleFDE    = "fde"
	RoleMember = "member"
	RoleViewer = "viewer"
)

// Manifest models fdbase-extension.json (schemaVersion: "fdbase.ext/v1").
//
// Deprecated: Use ManifestV2 (schemaVersion: "fdbase.ext/v2") for new plugins.
// Retained for v1 manifest parsing and conformance backward compatibility.
type Manifest struct {
	SchemaVersion string            `json:"schemaVersion"`
	ID            string            `json:"id"`
	Slug          string            `json:"slug"`
	Version       string            `json:"version"`
	Name          map[string]string `json:"name"`
	Description   map[string]string `json:"description,omitempty"`
	License       string            `json:"license"`
	Runtime       RuntimeSpec       `json:"runtime"`
	ConfigSchema  map[string]any    `json:"configSchema,omitempty"`
	Storage       *StorageSpec      `json:"storage,omitempty"`
	Contributes   Contributes       `json:"contributes,omitempty"`
	Events        *EventHooks       `json:"events,omitempty"`
	Permissions   Permissions       `json:"permissions,omitempty"`
}

// RuntimeSpec describes how the extension runs and communicates with the microkernel.
type RuntimeSpec struct {
	Tier        RuntimeTier   `json:"tier"`
	Transport   TransportType `json:"transport,omitempty"`
	Endpoint    string        `json:"endpoint,omitempty"`
	Healthcheck string        `json:"healthcheck,omitempty"`
}

// StorageSpec configures PostgreSQL storage isolation for stateful extensions/apps.
type StorageSpec struct {
	PGIsolation   PGIsolationMode `json:"pgIsolation"`
	SchemaName    string          `json:"schemaName,omitempty"`
	MigrationsDir string          `json:"migrationsDir,omitempty"`
}

// Contributes holds declarations across the 8 orthogonal capability slots.
type Contributes struct {
	Storages  []StorageContribution  `json:"storages,omitempty"`
	Sources   []SourceContribution   `json:"sources,omitempty"`
	Operators []OperatorContribution `json:"operators,omitempty"`
	Channels  []ChannelContribution  `json:"channels,omitempty"`
	Harnesses []HarnessContribution  `json:"harnesses,omitempty"`
	Tools     []ToolContribution     `json:"tools,omitempty"`
	UI        *UIContributions       `json:"ui,omitempty"`
	App       *AppContribution       `json:"app,omitempty"`
}

// StorageContribution declares a virtual filesystem / asset storage backend.
type StorageContribution struct {
	Provider      string   `json:"provider"`
	Capabilities  []string `json:"capabilities,omitempty"`
	SupportsDelta bool     `json:"supportsDelta,omitempty"`
}

// SourceContribution declares a read-only knowledge source and incremental indexer.
type SourceContribution struct {
	Provider            string   `json:"provider"`
	Kinds               []string `json:"kinds"`
	SupportsIncremental bool     `json:"supportsIncremental,omitempty"`
}

// OperatorContribution declares a stateless processing or ingestion operator.
type OperatorContribution struct {
	ID          string   `json:"id"`
	InputKinds  []string `json:"inputKinds,omitempty"`
	OutputKinds []string `json:"outputKinds,omitempty"`
	Async       bool     `json:"async,omitempty"`
}

// ChannelContribution declares a bidirectional IM / email / approval channel.
type ChannelContribution struct {
	Driver                string `json:"driver"`
	SupportsCards         bool   `json:"supportsCards,omitempty"`
	SupportsButtons       bool   `json:"supportsButtons,omitempty"`
	MaxCallbackTokenBytes int    `json:"maxCallbackTokenBytes,omitempty"`
	Unofficial            bool   `json:"unofficial,omitempty"`
}

// HarnessContribution declares an Agent execution engine or compute node provider.
type HarnessContribution struct {
	Engine            string   `json:"engine"`
	Capabilities      []string `json:"capabilities,omitempty"`
	SupportsStreaming bool     `json:"supportsStreaming,omitempty"`
}

// ToolContribution declares an MCP server, SKILL.md, or CLI tool capability.
type ToolContribution struct {
	Protocol         string    `json:"protocol"` // e.g. "mcp_streamable_http", "skill_md", "cli"
	Path             string    `json:"path,omitempty"`
	SkillFile        string    `json:"skillFile,omitempty"`
	DefaultRiskLevel RiskLevel `json:"defaultRiskLevel,omitempty"`
}

// UIContributions declares Tone UI mount points across the 7 UI sub-slots.
type UIContributions struct {
	Nav     []UINavContribution    `json:"nav,omitempty"`
	Blocks  []UIBlockContribution  `json:"blocks,omitempty"`
	Panels  []UIPanelContribution  `json:"panels,omitempty"`
	Views   []UIViewContribution   `json:"views,omitempty"`
	Widgets []UIWidgetContribution `json:"widgets,omitempty"`
	Actions []UIActionContribution `json:"actions,omitempty"`
	Themes  []UIThemeContribution  `json:"themes,omitempty"`
}

// UINavContribution registers a sidebar navigation entry (ui.nav).
type UINavContribution struct {
	ID    string            `json:"id"`
	Path  string            `json:"path"`
	Label map[string]string `json:"label"`
	Icon  string            `json:"icon,omitempty"`
	Order int               `json:"order,omitempty"`
}

// UIBlockContribution registers a declarative Tone Blocks IR component (ui.block).
type UIBlockContribution struct {
	ID     string         `json:"id"`
	Kind   string         `json:"kind"`
	Entry  string         `json:"entry,omitempty"`
	Schema map[string]any `json:"schema,omitempty"`
}

// UIPanelContribution registers a right-hand resource preview panel routed by fdb:// URI pattern (ui.panel).
type UIPanelContribution struct {
	ID         string            `json:"id"`
	URIPattern string            `json:"uriPattern"`
	Entry      string            `json:"entry"`
	Title      map[string]string `json:"title,omitempty"`
}

// UIViewContribution registers a multi-dimensional table view renderer (ui.view).
type UIViewContribution struct {
	ID    string            `json:"id"`
	Kind  string            `json:"kind"`
	Entry string            `json:"entry"`
	Label map[string]string `json:"label,omitempty"`
}

// UIWidgetContribution registers a dashboard home widget card (ui.widget).
type UIWidgetContribution struct {
	ID            string            `json:"id"`
	Entry         string            `json:"entry"`
	Title         map[string]string `json:"title,omitempty"`
	DefaultWidth  int               `json:"defaultWidth,omitempty"`
	DefaultHeight int               `json:"defaultHeight,omitempty"`
}

// UIActionContribution registers a contextual action button targeting an fdb:// URI pattern (ui.action).
type UIActionContribution struct {
	ID     string            `json:"id"`
	Target string            `json:"target"`
	Label  map[string]string `json:"label"`
	Icon   string            `json:"icon,omitempty"`
}

// UIThemeContribution registers a white-label brand.json or locale pack (ui.theme).
type UIThemeContribution struct {
	ID        string   `json:"id"`
	BrandFile string   `json:"brandFile,omitempty"`
	Locales   []string `json:"locales,omitempty"`
}

// AppContribution registers a stateful L1-L3 full-stack application (app slot).
type AppContribution struct {
	BasePath            string   `json:"basePath"`
	Entry               string   `json:"entry,omitempty"`
	SSOMode             string   `json:"ssoMode,omitempty"` // e.g. "hmac_header", "none"
	HostBridges         []string `json:"hostBridges,omitempty"`
	AllowedTables       []string `json:"allowedTables,omitempty"`
	AllowedSpaces       []string `json:"allowedSpaces,omitempty"`
	LLMDailyBudgetCents int64    `json:"llmDailyBudgetCents,omitempty"`
	CSP                 string   `json:"csp,omitempty"`
}

// EventHooks declares CloudEvents v1.0 domain events subscribed to and emitted by the extension.
type EventHooks struct {
	Subscribes []string `json:"subscribes,omitempty"`
	Emits      []string `json:"emits,omitempty"`
}

// Permissions declares the maximum capability envelope requested by the extension.
// Effective runtime permissions are always intersected with UserRBAC and SpaceGrants.
type Permissions struct {
	RequiredRole  string   `json:"requiredRole,omitempty"`
	Scopes        []string `json:"scopes,omitempty"`
	EgressDomains []string `json:"egressDomains,omitempty"`
}

var (
	reExtID       = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,127}$`)
	reExtSlug     = regexp.MustCompile(`^[a-z][a-z0-9-]{0,46}[a-z0-9]$|^[a-z]$`)
	reSemVer      = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)
	reSchemaName  = regexp.MustCompile(`^[a-z][a-z0-9_]{1,62}$`)
	reEventName   = regexp.MustCompile(`^[a-z][a-z0-9._-]*(\.\*)?$`)
	reScopeName   = regexp.MustCompile(`^[a-z][a-z0-9_-]*:[a-z][a-z0-9_:-]*$`)
	reDomainLabel = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
)

// permissiveInProcessLicenses enforces §4 of EXTENSION_ARCHITECTURE.md:
// Tier B in-process Go modules may only use permissive open-source licenses.
var permissiveInProcessLicenses = map[string]bool{
	"Apache-2.0":   true,
	"MIT":          true,
	"BSD-2-Clause": true,
	"BSD-3-Clause": true,
	"ISC":          true,
	"MPL-2.0":      true,
}

// ParseManifest unmarshals fdbase-extension.json bytes and validates the resulting Manifest.
func ParseManifest(data []byte) (*Manifest, error) {
	if len(data) == 0 {
		return nil, errors.New("manifest payload is empty")
	}
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("parse manifest json: %w", err)
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

// HasUI reports whether UIContributions contains at least one UI mount point.
func (u *UIContributions) HasUI() bool {
	if u == nil {
		return false
	}
	return len(u.Nav) > 0 ||
		len(u.Blocks) > 0 ||
		len(u.Panels) > 0 ||
		len(u.Views) > 0 ||
		len(u.Widgets) > 0 ||
		len(u.Actions) > 0 ||
		len(u.Themes) > 0
}

// ContributedSlots returns the canonical list of capability slots contributed by this manifest.
func (m *Manifest) ContributedSlots() []SlotType {
	if m == nil {
		return nil
	}
	var slots []SlotType
	if len(m.Contributes.Storages) > 0 {
		slots = append(slots, SlotStorage)
	}
	if len(m.Contributes.Sources) > 0 {
		slots = append(slots, SlotSource)
	}
	if len(m.Contributes.Operators) > 0 {
		slots = append(slots, SlotOperator)
	}
	if len(m.Contributes.Channels) > 0 {
		slots = append(slots, SlotChannel)
	}
	if len(m.Contributes.Harnesses) > 0 {
		slots = append(slots, SlotHarness)
	}
	if len(m.Contributes.Tools) > 0 {
		slots = append(slots, SlotTool)
	}
	if m.Contributes.UI.HasUI() {
		slots = append(slots, SlotUI)
	}
	if m.Contributes.App != nil {
		slots = append(slots, SlotApp)
	}
	return slots
}

// Validate performs strict schema, security, and cross-field validation on the Manifest.
func (m *Manifest) Validate() error {
	if m == nil {
		return errors.New("manifest is nil")
	}
	if m.SchemaVersion != SchemaVersionV1 {
		return fmt.Errorf("unsupported schemaVersion %q: expected %q", m.SchemaVersion, SchemaVersionV1)
	}
	if !reExtID.MatchString(m.ID) {
		return fmt.Errorf("invalid extension id %q", m.ID)
	}
	if !reExtSlug.MatchString(m.Slug) || strings.Contains(m.Slug, "--") {
		return fmt.Errorf("invalid extension slug %q: must be lowercase alphanumeric with single hyphens", m.Slug)
	}
	if !reSemVer.MatchString(m.Version) {
		return fmt.Errorf("invalid semver version %q", m.Version)
	}
	if err := validateI18nMap("name", m.Name); err != nil {
		return err
	}
	if strings.TrimSpace(m.License) == "" {
		return errors.New("license is required")
	}

	if err := m.validateRuntime(); err != nil {
		return err
	}
	if err := m.validateStorage(); err != nil {
		return err
	}
	if err := m.validateContributes(); err != nil {
		return err
	}
	if err := m.validateEvents(); err != nil {
		return err
	}
	if err := m.validatePermissions(); err != nil {
		return err
	}
	return nil
}

func validateI18nMap(field string, vals map[string]string) error {
	if len(vals) == 0 {
		return fmt.Errorf("%s must define at least one locale entry", field)
	}
	hasNonEmpty := false
	for locale, text := range vals {
		if strings.TrimSpace(locale) == "" {
			return fmt.Errorf("%s contains empty locale key", field)
		}
		if strings.TrimSpace(text) != "" {
			hasNonEmpty = true
		}
	}
	if !hasNonEmpty {
		return fmt.Errorf("%s must contain at least one non-empty localized value", field)
	}
	return nil
}

func (m *Manifest) validateRuntime() error {
	switch m.Runtime.Tier {
	case TierDeclarative:
		if m.Runtime.Transport != "" && m.Runtime.Transport != TransportNone {
			return fmt.Errorf("declarative tier cannot use transport %q", m.Runtime.Transport)
		}
	case TierInProcess:
		if !permissiveInProcessLicenses[m.License] {
			return fmt.Errorf("in_process tier requires permissive license (Apache-2.0/MIT/BSD/ISC/MPL-2.0), got %q", m.License)
		}
		if m.Runtime.Transport != "" && m.Runtime.Transport != TransportBuiltin {
			return fmt.Errorf("in_process tier must use builtin transport, got %q", m.Runtime.Transport)
		}
	case TierSidecar:
		switch m.Runtime.Transport {
		case TransportReverseWS, TransportHTTPWebhook, TransportStreamableHTTP, TransportUnixSocket:
		default:
			return fmt.Errorf("sidecar tier requires transport reverse_ws|http_webhook|streamable_http|unix_socket, got %q", m.Runtime.Transport)
		}
	case TierContainer:
		switch m.Runtime.Transport {
		case TransportContainer, TransportHTTPWebhook, TransportStreamableHTTP, TransportReverseWS:
		default:
			return fmt.Errorf("container tier requires transport container|http_webhook|streamable_http|reverse_ws, got %q", m.Runtime.Transport)
		}
	default:
		return fmt.Errorf("invalid runtime tier %q", m.Runtime.Tier)
	}

	if m.Runtime.Endpoint != "" {
		u, err := url.Parse(m.Runtime.Endpoint)
		if err != nil || u.Scheme == "" {
			return fmt.Errorf("invalid runtime endpoint %q", m.Runtime.Endpoint)
		}
		switch u.Scheme {
		case "http", "https", "ws", "wss", "unix":
		default:
			return fmt.Errorf("unsupported runtime endpoint scheme %q", u.Scheme)
		}
	}
	if m.Runtime.Healthcheck != "" && !strings.HasPrefix(m.Runtime.Healthcheck, "/") {
		return fmt.Errorf("runtime healthcheck %q must start with '/'", m.Runtime.Healthcheck)
	}
	return nil
}

func (m *Manifest) validateStorage() error {
	if m.Storage == nil {
		return nil
	}
	switch m.Storage.PGIsolation {
	case IsolationNone, IsolationModuleNamespace, IsolationAppSchema, IsolationSeparateDB:
	default:
		return fmt.Errorf("invalid storage pgIsolation %q", m.Storage.PGIsolation)
	}
	if m.Storage.SchemaName != "" {
		if !reSchemaName.MatchString(m.Storage.SchemaName) {
			return fmt.Errorf("invalid storage schemaName %q", m.Storage.SchemaName)
		}
		if m.Storage.PGIsolation == IsolationAppSchema && !strings.HasPrefix(m.Storage.SchemaName, "app_") {
			return fmt.Errorf("app_schema isolation requires schemaName prefixed with 'app_', got %q", m.Storage.SchemaName)
		}
	}
	if strings.Contains(m.Storage.MigrationsDir, "..") {
		return fmt.Errorf("storage migrationsDir %q must not contain path traversal", m.Storage.MigrationsDir)
	}
	return nil
}

func (m *Manifest) validateContributes() error {
	for i, st := range m.Contributes.Storages {
		if strings.TrimSpace(st.Provider) == "" {
			return fmt.Errorf("contributes.storages[%d].provider is required", i)
		}
	}
	for i, src := range m.Contributes.Sources {
		if !isValidProviderName(src.Provider) {
			return fmt.Errorf("contributes.sources[%d].provider %q is invalid", i, src.Provider)
		}
		if len(src.Kinds) == 0 {
			return fmt.Errorf("contributes.sources[%d].kinds must not be empty", i)
		}
		for _, k := range src.Kinds {
			if !reKindSegment.MatchString(k) {
				return fmt.Errorf("contributes.sources[%d] contains invalid kind %q", i, k)
			}
		}
	}
	for i, op := range m.Contributes.Operators {
		if strings.TrimSpace(op.ID) == "" {
			return fmt.Errorf("contributes.operators[%d].id is required", i)
		}
	}
	for i, ch := range m.Contributes.Channels {
		if strings.TrimSpace(ch.Driver) == "" {
			return fmt.Errorf("contributes.channels[%d].driver is required", i)
		}
		if ch.MaxCallbackTokenBytes < 0 || ch.MaxCallbackTokenBytes > MaxCallbackTokenBytes {
			return fmt.Errorf("contributes.channels[%d].maxCallbackTokenBytes must be between 0 and %d", i, MaxCallbackTokenBytes)
		}
		if ch.Unofficial && m.Runtime.Tier == TierInProcess {
			return fmt.Errorf("contributes.channels[%d]: unofficial channel plugins must not run in_process", i)
		}
	}
	for i, h := range m.Contributes.Harnesses {
		if strings.TrimSpace(h.Engine) == "" {
			return fmt.Errorf("contributes.harnesses[%d].engine is required", i)
		}
	}
	for i, t := range m.Contributes.Tools {
		if strings.TrimSpace(t.Protocol) == "" {
			return fmt.Errorf("contributes.tools[%d].protocol is required", i)
		}
		if t.DefaultRiskLevel != "" {
			switch t.DefaultRiskLevel {
			case RiskL0, RiskL1, RiskL2, RiskL3:
			default:
				return fmt.Errorf("contributes.tools[%d].defaultRiskLevel %q is invalid", i, t.DefaultRiskLevel)
			}
		}
		if strings.Contains(t.SkillFile, "..") {
			return fmt.Errorf("contributes.tools[%d].skillFile %q must not contain path traversal", i, t.SkillFile)
		}
	}
	if m.Contributes.UI != nil {
		if err := validateUIContributions(m.Contributes.UI); err != nil {
			return err
		}
	}
	if m.Contributes.App != nil {
		if strings.TrimSpace(m.Contributes.App.BasePath) == "" || !strings.HasPrefix(m.Contributes.App.BasePath, "/") {
			return fmt.Errorf("contributes.app.basePath %q must start with '/'", m.Contributes.App.BasePath)
		}
		if m.Contributes.App.LLMDailyBudgetCents < 0 {
			return errors.New("contributes.app.llmDailyBudgetCents must not be negative")
		}
	}
	return nil
}

func validateUIContributions(ui *UIContributions) error {
	for i, nav := range ui.Nav {
		if strings.TrimSpace(nav.ID) == "" || strings.TrimSpace(nav.Path) == "" {
			return fmt.Errorf("contributes.ui.nav[%d] requires id and path", i)
		}
		if err := validateI18nMap(fmt.Sprintf("contributes.ui.nav[%d].label", i), nav.Label); err != nil {
			return err
		}
	}
	for i, blk := range ui.Blocks {
		if strings.TrimSpace(blk.ID) == "" || strings.TrimSpace(blk.Kind) == "" {
			return fmt.Errorf("contributes.ui.blocks[%d] requires id and kind", i)
		}
	}
	for i, panel := range ui.Panels {
		if strings.TrimSpace(panel.ID) == "" {
			return fmt.Errorf("contributes.ui.panels[%d].id is required", i)
		}
		if strings.TrimSpace(panel.Entry) == "" || strings.Contains(panel.Entry, "..") {
			return fmt.Errorf("contributes.ui.panels[%d].entry %q is invalid", i, panel.Entry)
		}
		if err := ValidateURIPattern(panel.URIPattern); err != nil {
			return fmt.Errorf("contributes.ui.panels[%d].uriPattern: %w", i, err)
		}
	}
	for i, view := range ui.Views {
		if strings.TrimSpace(view.ID) == "" || strings.TrimSpace(view.Kind) == "" || strings.TrimSpace(view.Entry) == "" {
			return fmt.Errorf("contributes.ui.views[%d] requires id, kind, and entry", i)
		}
	}
	for i, widget := range ui.Widgets {
		if strings.TrimSpace(widget.ID) == "" || strings.TrimSpace(widget.Entry) == "" {
			return fmt.Errorf("contributes.ui.widgets[%d] requires id and entry", i)
		}
	}
	for i, action := range ui.Actions {
		if strings.TrimSpace(action.ID) == "" {
			return fmt.Errorf("contributes.ui.actions[%d].id is required", i)
		}
		if err := ValidateURIPattern(action.Target); err != nil {
			return fmt.Errorf("contributes.ui.actions[%d].target: %w", i, err)
		}
		if err := validateI18nMap(fmt.Sprintf("contributes.ui.actions[%d].label", i), action.Label); err != nil {
			return err
		}
	}
	for i, theme := range ui.Themes {
		if strings.TrimSpace(theme.ID) == "" {
			return fmt.Errorf("contributes.ui.themes[%d].id is required", i)
		}
		if strings.Contains(theme.BrandFile, "..") {
			return fmt.Errorf("contributes.ui.themes[%d].brandFile must not contain path traversal", i)
		}
	}
	return nil
}

func (m *Manifest) validateEvents() error {
	if m.Events == nil {
		return nil
	}
	for i, evt := range m.Events.Subscribes {
		if evt != "*" && !reEventName.MatchString(evt) {
			return fmt.Errorf("events.subscribes[%d] %q is invalid", i, evt)
		}
	}
	for i, evt := range m.Events.Emits {
		if !reEventName.MatchString(evt) || strings.HasSuffix(evt, ".*") {
			return fmt.Errorf("events.emits[%d] %q must be a concrete event type", i, evt)
		}
	}
	return nil
}

func (m *Manifest) validatePermissions() error {
	if m.Permissions.RequiredRole != "" {
		if !IsValidRole(m.Permissions.RequiredRole) {
			return fmt.Errorf("permissions.requiredRole %q is invalid", m.Permissions.RequiredRole)
		}
	}
	for i, scope := range m.Permissions.Scopes {
		if !reScopeName.MatchString(scope) {
			return fmt.Errorf("permissions.scopes[%d] %q is invalid", i, scope)
		}
	}
	for i, domain := range m.Permissions.EgressDomains {
		if !isValidEgressDomain(domain) {
			return fmt.Errorf("permissions.egressDomains[%d] %q is invalid", i, domain)
		}
	}
	return nil
}

// IsValidRole reports whether role is one of owner|admin|fde|member|viewer.
func IsValidRole(role string) bool {
	switch role {
	case RoleOwner, RoleAdmin, RoleFDE, RoleMember, RoleViewer:
		return true
	default:
		return false
	}
}

func isValidEgressDomain(domain string) bool {
	d := strings.ToLower(strings.TrimSpace(domain))
	if d == "" || d == "*" || strings.Contains(d, "://") || strings.ContainsAny(d, "/\\ \t\r\n?#@:") {
		return false
	}
	if strings.HasPrefix(d, "*.") {
		d = d[2:]
	}
	if strings.Contains(d, "*") {
		return false
	}
	labels := strings.Split(d, ".")
	if len(labels) < 2 {
		return false
	}
	for _, label := range labels {
		if !reDomainLabel.MatchString(label) {
			return false
		}
	}
	return true
}
