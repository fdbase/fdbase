package bootstrap

import (
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/config"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/calendar"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/connectors"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/kbconnectors"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/ontology"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// KnownBuiltinModuleMigrations returns the embedded SQL migration inventories for all built-in L3 modules.
func KnownBuiltinModuleMigrations() map[string][]string {
	return map[string][]string{
		kb.ModuleSlug:            kb.EmbeddedMigrations(),
		tables.ModuleSlug:        tables.EmbeddedMigrations(),
		channels.ModuleSlug:      channels.EmbeddedMigrations(),
		conversations.ModuleSlug: conversations.EmbeddedMigrations(),
		ragpgvector.ModuleSlug:   ragpgvector.EmbeddedMigrations(),
		agentrooms.ModuleSlug:    agentrooms.EmbeddedMigrations(),
		cloudassets.ModuleSlug:   cloudassets.EmbeddedMigrations(),
		kbconnectors.ModuleSlug:  kbconnectors.EmbeddedMigrations(),
		collab.ModuleSlug:        collab.EmbeddedMigrations(),
		connectors.ModuleSlug:    connectors.EmbeddedMigrations(),
		devstudio.ModuleSlug:     devstudio.EmbeddedMigrations(),
		gitkb.ModuleSlug:         gitkb.EmbeddedMigrations(),
		meetings.ModuleSlug:      meetings.EmbeddedMigrations(),
		calendar.ModuleSlug:      calendar.EmbeddedMigrations(),
		ontology.ModuleSlug:      ontology.EmbeddedMigrations(),
		projects.ModuleSlug:      projects.EmbeddedMigrations(),
		workflows.ModuleSlug:     workflows.EmbeddedMigrations(),
	}
}

// ResolveEnabledBuiltinModules resolves FDBASE_PROFILE + optional FDBASE_PATCH_FILE YAML
// into the active set of built-in module slugs.
func ResolveEnabledBuiltinModules(cfg config.Config) (map[string]bool, error) {
	patch := extsdk.PatchConfig{
		Profile: extsdk.ProfileName(config.NormalizeProfile(cfg.Profile)),
	}
	if path := strings.TrimSpace(cfg.PatchFile); path != "" {
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("read patch file %q: %w", path, err)
		}
		parsed, err := extruntime.ParsePatchYAML(raw)
		if err != nil {
			return nil, err
		}
		if parsed.Profile != "" {
			patch.Profile = parsed.Profile
		}
		patch.Bundles = parsed.Bundles
		patch.Enable = parsed.Enable
		patch.Disable = parsed.Disable
		patch.Config = parsed.Config
	}

	effective, err := extsdk.ResolveEffectivePlugins(patch)
	if err != nil {
		return nil, err
	}
	pluginSet := make(map[string]bool, len(effective))
	for _, s := range effective {
		pluginSet[s] = true
	}

	disabledSet := make(map[string]bool, len(patch.Disable))
	for _, s := range patch.Disable {
		disabledSet[s] = true
	}
	aliases := map[string][]string{
		kb.ModuleSlug:            {"ext-vfs", "ext-kb", kb.ModuleSlug},
		tables.ModuleSlug:        {"ext-tables", tables.ModuleSlug},
		conversations.ModuleSlug: {"ext-conversations", conversations.ModuleSlug},
		channels.ModuleSlug:      {"ext-channels", channels.ModuleSlug},
		"samples":                {"ext-samples", "samples"},
		agentrooms.ModuleSlug:    {"ext-agentrooms", agentrooms.ModuleSlug},
		workflows.ModuleSlug:     {"ext-workflows", workflows.ModuleSlug},
		projects.ModuleSlug:      {"ext-projects", projects.ModuleSlug},
		gitkb.ModuleSlug:         {"ext-git", gitkb.ModuleSlug},
		meetings.ModuleSlug:      {"ext-meetings", meetings.ModuleSlug},
		calendar.ModuleSlug:      {"ext-calendar", "mod-calendar", "calendar", calendar.ModuleSlug},
		collab.ModuleSlug:        {"ext-collab", collab.ModuleSlug},
		cloudassets.ModuleSlug:   {"ext-cloudassets", cloudassets.ModuleSlug},
		kbconnectors.ModuleSlug:  {"ext-kb-connectors", "kbconnectors", kbconnectors.ModuleSlug},
		connectors.ModuleSlug:    {"ext-connectors", "mod-connectors", connectors.ModuleSlug},
		devstudio.ModuleSlug:     {"ext-devstudio", devstudio.ModuleSlug},
		ontology.ModuleSlug:      {"ext-ontology", "mod-ontology", ontology.ModuleSlug},
	}
	out := make(map[string]bool, len(aliases))
	for modSlug, keys := range aliases {
		for _, k := range keys {
			if pluginSet[k] {
				out[modSlug] = true
				break
			}
		}
	}
	if !extsdk.IsHeadlessDataProfile(patch.Profile) {
		if !disabledSet["ext-channels"] && !disabledSet[channels.ModuleSlug] {
			out[channels.ModuleSlug] = true
		}
		if out[kb.ModuleSlug] && out[tables.ModuleSlug] && !disabledSet["ext-samples"] && !disabledSet["samples"] {
			out["samples"] = true
		}
		if !disabledSet["ext-ontology"] && !disabledSet[ontology.ModuleSlug] {
			out[ontology.ModuleSlug] = true
		}
	}
	if patch.Profile == extsdk.ProfileEnterprise && !disabledSet["ext-connectors"] && !disabledSet[connectors.ModuleSlug] {
		out[connectors.ModuleSlug] = true
	}
	return out, nil
}

// ResolveRAGPluginEnabled determines whether ext-rag-pgvector activates under Profile/Patch + PG capabilities.
func ResolveRAGPluginEnabled(cfg config.Config, hasPGVector bool) (bool, error) {
	profile := extsdk.ProfileName(config.NormalizeProfile(cfg.Profile))
	var patch extsdk.PatchConfig
	if path := strings.TrimSpace(cfg.PatchFile); path != "" {
		raw, err := os.ReadFile(path)
		if err != nil {
			return false, fmt.Errorf("read patch file %q: %w", path, err)
		}
		parsed, err := extruntime.ParsePatchYAML(raw)
		if err != nil {
			return false, err
		}
		patch = parsed
		if parsed.Profile != "" {
			profile = parsed.Profile
		}
	}
	isRAGSlug := func(s string) bool {
		return s == ragpgvector.ModuleSlug || s == "ext-rag-pgvector"
	}
	for _, s := range patch.Disable {
		if isRAGSlug(s) {
			return false, nil
		}
	}
	for _, s := range patch.Enable {
		if isRAGSlug(s) {
			return true, nil
		}
	}
	if profile == extsdk.ProfileMinimal || profile == extsdk.ProfileBase {
		return false, nil
	}
	return hasPGVector, nil
}

// ResolveRefineryPluginEnabled determines whether ext-refinery activates under Profile/Patch.
func ResolveRefineryPluginEnabled(cfg config.Config, enabledModules map[string]bool) (bool, error) {
	profile := extsdk.ProfileName(config.NormalizeProfile(cfg.Profile))
	var patch extsdk.PatchConfig
	if path := strings.TrimSpace(cfg.PatchFile); path != "" {
		raw, err := os.ReadFile(path)
		if err != nil {
			return false, fmt.Errorf("read patch file %q: %w", path, err)
		}
		parsed, err := extruntime.ParsePatchYAML(raw)
		if err != nil {
			return false, err
		}
		patch = parsed
		if parsed.Profile != "" {
			profile = parsed.Profile
		}
	}
	isRefinerySlug := func(s string) bool {
		return s == refinery.ModuleSlug || s == "refinery"
	}
	for _, s := range patch.Disable {
		if isRefinerySlug(s) {
			return false, nil
		}
	}
	for _, s := range patch.Enable {
		if isRefinerySlug(s) {
			return true, nil
		}
	}
	if profile == extsdk.ProfileMinimal || profile == extsdk.ProfileBase {
		return false, nil
	}
	return enabledModules[kb.ModuleSlug], nil
}

// BuildReverseWSEndpointURL constructs the canonical Reverse WebSocket endpoint URL for a channel plugin.
func BuildReverseWSEndpointURL(cfg config.Config, slug string) string {
	path := "/api/v1/ext/channels/" + url.PathEscape(slug) + "/ws"
	if raw := strings.TrimSpace(cfg.PublicURL); raw != "" {
		if u, err := url.Parse(raw); err == nil && u.Host != "" {
			switch strings.ToLower(u.Scheme) {
			case "https", "wss":
				u.Scheme = "wss"
			default:
				u.Scheme = "ws"
			}
			u.Path = strings.TrimRight(u.Path, "/") + path
			u.RawQuery = ""
			u.Fragment = ""
			return u.String()
		}
	}
	port := strings.TrimSpace(cfg.Port)
	if port == "" {
		port = "8080"
	}
	return fmt.Sprintf("ws://127.0.0.1:%s%s", port, path)
}

// ParseEnvBool parses a standard boolean environment variable.
func ParseEnvBool(key string) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	return v == "1" || v == "true" || v == "yes" || v == "on"
}
