package extensions

import "strings"

// RegistryPresetBuiltinModules declares built-in L3 modules to enable or disable for a Preset.
type RegistryPresetBuiltinModules struct {
	Enable  []string `json:"enable"`
	Disable []string `json:"disable"`
}

// RegistryPreset represents a declarative ADR-0014 preset combination manifest.
type RegistryPreset struct {
	SchemaVersion  string                       `json:"schema_version,omitempty"`
	ID             string                       `json:"id"`
	Version        string                       `json:"version"`
	Mode           string                       `json:"mode"` // opc | enterprise
	Name           map[string]string            `json:"name"`
	Description    map[string]string            `json:"description"`
	BuiltinModules RegistryPresetBuiltinModules `json:"builtin_modules"`
	Plugins        []string                     `json:"plugins"`
	Templates      []string                     `json:"templates"`
	Theme          string                       `json:"theme,omitempty"`
	Source         string                       `json:"source,omitempty"` // registry | builtin_fallback
}

type rawRegistryPresetBuiltinModules struct {
	Enable  []string `json:"enable"`
	Disable []string `json:"disable"`
}

type rawRegistryPreset struct {
	SchemaVersion     string                           `json:"schemaVersion"`
	SchemaVersionAlt  string                           `json:"schema_version"`
	ID                string                           `json:"id"`
	Version           string                           `json:"version"`
	Mode              string                           `json:"mode"`
	Name              localizedText                    `json:"name"`
	Description       localizedText                    `json:"description"`
	BuiltinModules    *rawRegistryPresetBuiltinModules `json:"builtin_modules"`
	BuiltinModulesAlt *rawRegistryPresetBuiltinModules `json:"builtinModules"`
	Plugins           []string                         `json:"plugins"`
	Templates         []string                         `json:"templates"`
	Theme             string                           `json:"theme"`
}

// BuiltinDefaultPresets returns the 4 official ADR-0014 declarative presets used as an
// offline/air-gapped fallback when the signed registry index is unavailable or does not list presets.
// Built-in module slugs strictly match the 12 compiled L3 modules post Stage 3A (#230) & Stage 3B (#268);
// collaboration office modules (hub-chat, calendar, meetings, projects) are referenced as external
// workspace-suite plugins.
func BuiltinDefaultPresets() []RegistryPreset {
	return []RegistryPreset{
		{
			SchemaVersion: "fdbase.registry.preset/v1",
			ID:            "personal-ai-starter",
			Version:       "1.0.0",
			Mode:          "opc",
			Name: map[string]string{
				"en":    "Personal AI Starter",
				"zh-CN": "个人 AI 知识馆（极简起步）",
			},
			Description: map[string]string{
				"en":    "Minimal quiet workspace for solo users with Knowledge Base, multidimensional Tables, and MCP / Skills studio without enterprise office clutter.",
				"zh-CN": "单人极简静默工作台：内置个人 AI 知识馆、多维表与 MCP/技能扩展，关闭重度办公与团队协作模块。",
			},
			BuiltinModules: RegistryPresetBuiltinModules{
				Enable:  []string{"kb", "tables", "dev-studio"},
				Disable: []string{"collab", "channels"},
			},
			Plugins:   []string{},
			Templates: []string{},
			Theme:     "tone-light",
			Source:    "builtin_fallback",
		},
		{
			SchemaVersion: "fdbase.registry.preset/v1",
			ID:            "personal-workspace",
			Version:       "1.0.0",
			Mode:          "opc",
			Name: map[string]string{
				"en":    "Personal All-in-One Workspace",
				"zh-CN": "个人全能工作台",
			},
			Description: map[string]string{
				"en":    "Full-featured solo AI workspace combining Knowledge Base, Tables, Workflows, Developer Studio, Git KB, and Office Tools.",
				"zh-CN": "面向个人创作者与独立开发者的全能 AI 工作台：知识馆、多维表、工作流、开发工作台、Git 知识库与办公文档工具。",
			},
			BuiltinModules: RegistryPresetBuiltinModules{
				Enable:  []string{"kb", "tables", "workflows", "dev-studio", "git-kb"},
				Disable: []string{"channels", "collab"},
			},
			Plugins:   []string{"ext-office-tools"},
			Templates: []string{},
			Theme:     "tone-light",
			Source:    "builtin_fallback",
		},
		{
			SchemaVersion: "fdbase.registry.preset/v1",
			ID:            "enterprise-collab-suite",
			Version:       "1.0.0",
			Mode:          "enterprise",
			Name: map[string]string{
				"en":    "Enterprise Collaboration Suite",
				"zh-CN": "企业团队协作台",
			},
			Description: map[string]string{
				"en":    "Team-ready enterprise workspace with Knowledge Base, Tables, Collaboration, Workflows, Channels, Workspace Suite plugins (Hub Chat, Calendar, Meetings, Projects), Approval Flow, and Project Delivery template.",
				"zh-CN": "面向团队协作的企业级工作台：知识馆、多维表、协同评论、工作流、外置协作套件（对话/日历/会议/项目）、审批流插件与项目交付起步模板。",
			},
			BuiltinModules: RegistryPresetBuiltinModules{
				Enable:  []string{"kb", "tables", "collab", "workflows", "channels", "dev-studio"},
				Disable: []string{},
			},
			Plugins:   []string{"workspace-hub-chat", "workspace-calendar", "workspace-meetings", "workspace-projects", "ext-approval-flow", "ext-pm"},
			Templates: []string{"project-delivery-starter"},
			Theme:     "enterprise-slate",
			Source:    "builtin_fallback",
		},
		{
			SchemaVersion: "fdbase.registry.preset/v1",
			ID:            "enterprise-ontology-fde",
			Version:       "1.0.0",
			Mode:          "enterprise",
			Name: map[string]string{
				"en":    "Enterprise Ontology & FDE Base",
				"zh-CN": "企业数据本体与 FDE 交付底座",
			},
			Description: map[string]string{
				"en":    "Forward-Deployed Engineering data foundation with Ontology, Connectors, Workflows, Knowledge Base, Tables, ERP Sync, and Trade Ontology starter pack.",
				"zh-CN": "面向企业数据本体与 FDE 现场交付的专业底座：本体引擎、连接器、工作流、精装控制面、ERP 同步插件与外贸本体起步模板，关闭办公噪音模块。",
			},
			BuiltinModules: RegistryPresetBuiltinModules{
				Enable:  []string{"ontology", "connectors", "workflows", "kb", "tables", "collab", "dev-studio", "git-kb", "kb-connectors"},
				Disable: []string{"channels"},
			},
			Plugins:   []string{"ext-erp-sync"},
			Templates: []string{"ontology-trade-starter"},
			Theme:     "enterprise-slate",
			Source:    "builtin_fallback",
		},
	}
}

func cloneRegistryPresets(in []RegistryPreset) []RegistryPreset {
	if len(in) == 0 {
		return nil
	}
	out := make([]RegistryPreset, 0, len(in))
	for _, p := range in {
		nameCopy := make(map[string]string, len(p.Name))
		for k, v := range p.Name {
			nameCopy[k] = v
		}
		descCopy := make(map[string]string, len(p.Description))
		for k, v := range p.Description {
			descCopy[k] = v
		}
		out = append(out, RegistryPreset{
			SchemaVersion: p.SchemaVersion,
			ID:            p.ID,
			Version:       p.Version,
			Mode:          p.Mode,
			Name:          nameCopy,
			Description:   descCopy,
			BuiltinModules: RegistryPresetBuiltinModules{
				Enable:  nonNilStringSlice(p.BuiltinModules.Enable),
				Disable: nonNilStringSlice(p.BuiltinModules.Disable),
			},
			Plugins:   nonNilStringSlice(p.Plugins),
			Templates: nonNilStringSlice(p.Templates),
			Theme:     p.Theme,
			Source:    p.Source,
		})
	}
	return out
}

func parseRegistryPresets(raw []rawRegistryPreset) []RegistryPreset {
	if len(raw) == 0 {
		return nil
	}
	seenPresetIDs := make(map[string]bool, len(raw))
	out := make([]RegistryPreset, 0, len(raw))
	for _, rp := range raw {
		id := strings.TrimSpace(rp.ID)
		mode := strings.ToLower(strings.TrimSpace(rp.Mode))
		if id == "" || seenPresetIDs[id] || (mode != "opc" && mode != "enterprise") {
			continue
		}
		seenPresetIDs[id] = true
		schemaVer := strings.TrimSpace(rp.SchemaVersion)
		if schemaVer == "" {
			schemaVer = strings.TrimSpace(rp.SchemaVersionAlt)
		}
		nameMap := make(map[string]string, 2)
		for k, v := range rp.Name {
			if t := strings.TrimSpace(v); t != "" {
				nameMap[k] = t
			}
		}
		if nameMap["en"] == "" {
			nameMap["en"] = id
		}
		if nameMap["zh-CN"] == "" {
			nameMap["zh-CN"] = nameMap["en"]
		}
		descMap := make(map[string]string, 2)
		for k, v := range rp.Description {
			if t := strings.TrimSpace(v); t != "" {
				descMap[k] = t
			}
		}
		bm := rp.BuiltinModules
		if bm == nil {
			bm = rp.BuiltinModulesAlt
		}
		var enableMods, disableMods []string
		if bm != nil {
			enableMods = cloneNonEmptyStrings(bm.Enable)
			disableMods = cloneNonEmptyStrings(bm.Disable)
		}
		out = append(out, RegistryPreset{
			SchemaVersion: schemaVer,
			ID:            id,
			Version:       strings.TrimSpace(rp.Version),
			Mode:          mode,
			Name:          nameMap,
			Description:   descMap,
			BuiltinModules: RegistryPresetBuiltinModules{
				Enable:  nonNilStringSlice(enableMods),
				Disable: nonNilStringSlice(disableMods),
			},
			Plugins:   nonNilStringSlice(cloneNonEmptyStrings(rp.Plugins)),
			Templates: nonNilStringSlice(cloneNonEmptyStrings(rp.Templates)),
			Theme:     strings.TrimSpace(rp.Theme),
			Source:    "registry",
		})
	}
	return out
}

func loadOfficialPresets() []RegistryPreset {
	cat := loadDiscoveredPluginCatalogSnapshot()
	if len(cat.presets) > 0 {
		return cloneRegistryPresets(cat.presets)
	}
	return BuiltinDefaultPresets()
}
