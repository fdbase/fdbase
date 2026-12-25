package extsdk

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
)

// UISlotContribution declares a dynamic UI extension point rendered by the thin UI Shell.
type UISlotContribution struct {
	ID             string            `json:"id" yaml:"id"`
	PluginSlug     string            `json:"plugin_slug,omitempty" yaml:"plugin_slug,omitempty"`
	Slot           string            `json:"slot" yaml:"slot"`
	RenderMode     UIRenderMode      `json:"renderMode,omitempty" yaml:"renderMode,omitempty"`
	HostSDKRange   string            `json:"hostSdkRange,omitempty" yaml:"hostSdkRange,omitempty"`
	Title          map[string]string `json:"title,omitempty" yaml:"title,omitempty"`
	Icon           string            `json:"icon,omitempty" yaml:"icon,omitempty"`
	Path           string            `json:"path,omitempty" yaml:"path,omitempty"`
	Entry          string            `json:"entry,omitempty" yaml:"entry,omitempty"`
	URIPattern     string            `json:"uri_pattern,omitempty" yaml:"uri_pattern,omitempty"`
	Order          int               `json:"order,omitempty" yaml:"order,omitempty"`
	RequiredRole   string            `json:"required_role,omitempty" yaml:"required_role,omitempty"`
	RequiredScopes []string          `json:"required_scopes,omitempty" yaml:"required_scopes,omitempty"`
	Props          map[string]any    `json:"props,omitempty" yaml:"props,omitempty"`
}

// Validate checks UISlotContribution invariants.
func (u UISlotContribution) Validate() error {
	if isBlank(u.ID) {
		return errors.New("ui slot id is required")
	}
	if isBlank(u.Slot) {
		return errors.New("ui slot target is required")
	}
	if _, ok := ResolveUISlot(u.Slot, false); !ok {
		return fmt.Errorf("ui slot target %q is not one of the 12 canonical UI Shell slots", u.Slot)
	}
	if !IsValidUIRenderMode(u.RenderMode) {
		return fmt.Errorf("ui slot renderMode %q is invalid", u.RenderMode)
	}
	if u.HostSDKRange != "" {
		if err := ValidateSemVerRangeSyntax(u.HostSDKRange); err != nil {
			return fmt.Errorf("ui slot hostSdkRange: %w", err)
		}
	}
	if strings.Contains(u.Entry, "..") {
		return fmt.Errorf("ui slot entry %q must not contain path traversal", u.Entry)
	}
	if u.RenderMode == RenderModeTrustedESM && u.Entry != "" && !isSafeTrustedESMEntry(u.Entry) {
		return fmt.Errorf("ui slot entry %q must be a safe relative or same-origin /api/v1/ext/trusted-esm/ path", u.Entry)
	}
	if u.URIPattern != "" {
		if err := ValidateURIPattern(u.URIPattern); err != nil {
			return fmt.Errorf("ui slot uri_pattern: %w", err)
		}
	}
	if u.RequiredRole != "" && !IsValidRole(u.RequiredRole) {
		return fmt.Errorf("ui slot required_role %q is invalid", u.RequiredRole)
	}
	if err := validatePreviewSlotProps(u.Props); err != nil {
		return err
	}
	return nil
}

// UISlotContributor dynamically provides UI slot contributions.
type UISlotContributor interface {
	UISlots() []UISlotContribution
}

// PluginHost is the minimal public surface passed to extsdk.Plugin.Apply so plugins
// can register routes, tools, events, jobs, and UI slots with automatic LIFO disposal.
type PluginHost interface {
	Context() context.Context
	PluginSlug() string
	Level() ScopeLevel
	Defer(fn func(context.Context) error)
	MountRoute(prefix string, h http.Handler) Disposer
	RegisterTool(spec ToolSpec, fn ToolHandler) Disposer
	OnEvent(pattern string, fn EventHandlerFunc) Disposer
	RegisterJob(queueSuffix, kind string, fn JobHandler) Disposer
	RegisterUISlot(slot UISlotContribution) Disposer
}

// Plugin is the universal v2 extension entry point implemented by Tier B in-process
// plugins and Tier C/D wire bridge adapters alike.
type Plugin interface {
	ManifestV2() ManifestV2
	Apply(host PluginHost) error
}

// --- Declarative Profile / Patch Assembly ---

// ProfileName identifies a built-in FDBase runtime assembly profile.
type ProfileName string

const (
	ProfileMinimal    ProfileName = "minimal"
	ProfileBase       ProfileName = "base"
	ProfileFDE        ProfileName = "fde"
	ProfileWorkspace  ProfileName = "workspace"
	ProfileEnterprise ProfileName = "enterprise"
)

// ProfileConfig declares the default plugin set and PG capabilities for a named profile.
type ProfileConfig struct {
	Name            ProfileName `json:"name" yaml:"name"`
	Description     string      `json:"description,omitempty" yaml:"description,omitempty"`
	EnabledPlugins  []string    `json:"enabled_plugins,omitempty" yaml:"enabled_plugins,omitempty"`
	OptionalPlugins []string    `json:"optional_plugins,omitempty" yaml:"optional_plugins,omitempty"`
	RequirePGVector bool        `json:"require_pgvector,omitempty" yaml:"require_pgvector,omitempty"`
}

// PatchConfig overlays deployment or tenant-level customizations on top of a base ProfileConfig.
type PatchConfig struct {
	Profile ProfileName               `json:"profile,omitempty" yaml:"profile,omitempty"`
	Bundles []string                  `json:"bundles,omitempty" yaml:"bundles,omitempty"`
	Enable  []string                  `json:"enable,omitempty" yaml:"enable,omitempty"`
	Disable []string                  `json:"disable,omitempty" yaml:"disable,omitempty"`
	Config  map[string]map[string]any `json:"config,omitempty" yaml:"config,omitempty"`
}

// Validate checks PatchConfig values.
func (p PatchConfig) Validate() error {
	if p.Profile != "" {
		if _, ok := DefaultProfile(p.Profile); !ok {
			return fmt.Errorf("unknown profile %q: expected minimal|base|fde|workspace|enterprise", p.Profile)
		}
	}
	for i, slug := range p.Enable {
		if !isValidExtSlug(slug) {
			return fmt.Errorf("patch.enable[%d] invalid plugin slug %q", i, slug)
		}
	}
	for i, slug := range p.Disable {
		if !isValidExtSlug(slug) {
			return fmt.Errorf("patch.disable[%d] invalid plugin slug %q", i, slug)
		}
	}
	return nil
}

// BuiltinProfiles returns all 5 canonical FDBase assembly profiles
// (`minimal`, `base`, `fde`, `workspace`, `enterprise`), sourced directly from DefaultProfile SSOT.
func BuiltinProfiles() map[ProfileName]ProfileConfig {
	names := []ProfileName{
		ProfileMinimal,
		ProfileBase,
		ProfileFDE,
		ProfileWorkspace,
		ProfileEnterprise,
	}
	out := make(map[ProfileName]ProfileConfig, len(names))
	for _, name := range names {
		if cfg, ok := DefaultProfile(name); ok {
			out[name] = cfg
		}
	}
	return out
}

// DefaultFallbackProfile is the fallback profile used by ResolveEffectivePlugins when
// PatchConfig.Profile is empty. Host runtime config (config.NormalizeProfile) resolves unset
// FDBASE_PROFILE explicitly before invoking ResolveEffectivePlugins; this constant preserves
// standalone SDK backward compatibility for zero-value PatchConfig callers.
const DefaultFallbackProfile = ProfileWorkspace

// DefaultProfile is the single source of truth for all 5 FDBase assembly profiles:
//   - minimal:    Layer 1+2 security microkernel only (0 Layer 3 plugins)
//   - base:       Data Foundation core (Ontology, Connectors, VFS, Tables, Collab, DevStudio)
//   - fde:        Base + Workflows + GitKB + KB Connectors + optional Refinery/RAG (Fit-Out ready, zero office UI)
//   - workspace:  Polymorphic knowledge & collaboration suite (VFS, Tables, Conversations, Projects,
//                 Collab, Channels, Samples, Ontology + optional Git/Meetings/Calendar/Refinery/RAG)
//   - enterprise: Full built-in platform (all 17 built-in modules + optional Refinery/RAG)
func DefaultProfile(name ProfileName) (ProfileConfig, bool) {
	switch name {
	case ProfileMinimal:
		return ProfileConfig{
			Name:            ProfileMinimal,
			Description:     "Security microkernel only (Auth/RBAC/Space/Vault/Audit/Gateway/Approvals). Standard PG17, zero pgvector.",
			EnabledPlugins:  nil,
			OptionalPlugins: nil,
			RequirePGVector: false,
		}, true
	case ProfileBase:
		return ProfileConfig{
			Name:        ProfileBase,
			Description: "Open Enterprise Ontology & Data Foundation core (Ontology, Connectors, VFS, Tables, Collab, DevStudio). Zero office suite clutter.",
			EnabledPlugins: []string{
				"ext-ontology",
				"ext-connectors",
				"ext-vfs",
				"ext-tables",
				"ext-collab",
				"ext-devstudio",
			},
			OptionalPlugins: nil,
			RequirePGVector: false,
		}, true
	case ProfileFDE:
		return ProfileConfig{
			Name:        ProfileFDE,
			Description: "Forward-Deployed Engineering (FDE) profile: Base plus Workflows, GitKB, KB Connectors, Fit-Out runtime, and optional Refinery/RAG.",
			EnabledPlugins: []string{
				"ext-ontology",
				"ext-connectors",
				"ext-vfs",
				"ext-tables",
				"ext-collab",
				"ext-devstudio",
				"ext-workflows",
				"ext-git",
				"ext-kb-connectors",
			},
			OptionalPlugins: []string{
				"ext-refinery",
				"ext-rag-pgvector",
			},
			RequirePGVector: false,
		}, true
	case ProfileWorkspace:
		return ProfileConfig{
			Name:        ProfileWorkspace,
			Description: "Native polymorphic knowledge suite (VFS, Tables, Conversations, Projects, Collab, Channels, Samples, Ontology). Standard PG17, zero pgvector.",
			EnabledPlugins: []string{
				"ext-vfs",
				"ext-tables",
				"ext-conversations",
				"ext-projects",
				"ext-collab",
				"ext-channels",
				"ext-samples",
				"ext-ontology",
			},
			OptionalPlugins: []string{
				"ext-git",
				"ext-meetings",
				"ext-calendar",
				"ext-refinery",
				"ext-rag-pgvector",
			},
			RequirePGVector: false,
		}, true
	case ProfileEnterprise:
		return ProfileConfig{
			Name:        ProfileEnterprise,
			Description: "Full workspace plus Ontology, Connectors, Git, Meetings, Calendar, Workflows, AgentRooms, CloudAssets, KB Connectors, DevStudio, Channels, Samples, and optional Refinery/RAG.",
			EnabledPlugins: []string{
				"ext-vfs",
				"ext-tables",
				"ext-conversations",
				"ext-projects",
				"ext-collab",
				"ext-channels",
				"ext-samples",
				"ext-ontology",
				"ext-connectors",
				"ext-git",
				"ext-meetings",
				"ext-calendar",
				"ext-workflows",
				"ext-agentrooms",
				"ext-cloudassets",
				"ext-kb-connectors",
				"ext-devstudio",
			},
			OptionalPlugins: []string{
				"ext-refinery",
				"ext-rag-pgvector",
			},
			RequirePGVector: false,
		}, true
	default:
		return ProfileConfig{}, false
	}
}

// ResolveEffectivePlugins computes the deterministic sorted list of enabled plugin slugs
// by applying patch.Enable and patch.Disable on top of the selected profile.
// When patch.Profile is empty, DefaultFallbackProfile (`workspace`) is used.
// Disable takes precedence over Enable when a slug appears in both lists.
func ResolveEffectivePlugins(patch PatchConfig) ([]string, error) {
	if err := patch.Validate(); err != nil {
		return nil, err
	}
	profileName := patch.Profile
	if profileName == "" {
		profileName = DefaultFallbackProfile
	}
	prof, ok := DefaultProfile(profileName)
	if !ok {
		return nil, fmt.Errorf("unknown profile %q", profileName)
	}

	enabled := make(map[string]struct{}, len(prof.EnabledPlugins)+len(patch.Enable))
	for _, slug := range prof.EnabledPlugins {
		enabled[slug] = struct{}{}
	}
	for _, slug := range patch.Enable {
		enabled[slug] = struct{}{}
	}
	for _, slug := range patch.Disable {
		delete(enabled, slug)
	}

	out := make([]string, 0, len(enabled))
	for slug := range enabled {
		out = append(out, slug)
	}
	sort.Strings(out)
	return out, nil
}
