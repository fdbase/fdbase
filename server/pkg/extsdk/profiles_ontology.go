package extsdk

import "strings"

const (
	// ProfileBase is the canonical Data Foundation core profile (L1+L2 + Studio + Core Data Engines,
	// zero heavy office UI clutter).
	ProfileBase ProfileName = "base"

	// ProfileFDE is the canonical Forward-Deployed Engineering profile (base + workflows, gitkb,
	// optional refinery/ragpgvector, Fit-Out ready, zero heavy office UI clutter).
	ProfileFDE ProfileName = "fde"
)

// DataFoundationProfileMeta summarizes progressive capability tiers for UI and deployment tooling.
type DataFoundationProfileMeta struct {
	Name                ProfileName `json:"name" yaml:"name"`
	Description         string      `json:"description"`
	IncludesOntology    bool        `json:"includes_ontology"`
	IncludesFitOut      bool        `json:"includes_fitout"`
	IncludesOfficeSuite bool        `json:"includes_office_suite"`
	Config              ProfileConfig
}

// dataFoundationProfile resolves the progressive Data Foundation profiles (`base`, `fde`).
func dataFoundationProfile(name ProfileName) (ProfileConfig, bool) {
	switch name {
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
			Description: "Forward-Deployed Engineering (FDE) profile: Base plus Workflows, GitKB, Fit-Out runtime, and optional Refinery/RAG.",
			EnabledPlugins: []string{
				"ext-ontology",
				"ext-connectors",
				"ext-vfs",
				"ext-tables",
				"ext-collab",
				"ext-devstudio",
				"ext-workflows",
				"ext-git",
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

// NormalizeProfileName validates and normalizes a raw profile string into a canonical ProfileName.
// Supports both the 3 progressive Data Foundation profiles (base|fde|workspace) and legacy aliases (minimal|enterprise).
func NormalizeProfileName(raw string) (ProfileName, bool) {
	switch ProfileName(strings.ToLower(strings.TrimSpace(raw))) {
	case ProfileMinimal:
		return ProfileMinimal, true
	case ProfileBase:
		return ProfileBase, true
	case ProfileFDE:
		return ProfileFDE, true
	case ProfileWorkspace:
		return ProfileWorkspace, true
	case ProfileEnterprise:
		return ProfileEnterprise, true
	default:
		return "", false
	}
}

// IsDataFoundationProfile reports whether name is one of the 3 canonical Data Foundation tiers (`base`, `fde`, `workspace`).
func IsDataFoundationProfile(name ProfileName) bool {
	switch name {
	case ProfileBase, ProfileFDE, ProfileWorkspace:
		return true
	default:
		return false
	}
}

// IsHeadlessDataProfile reports whether name omits heavy office UI modules (`minimal`, `base`, `fde`).
func IsHeadlessDataProfile(name ProfileName) bool {
	switch name {
	case ProfileMinimal, ProfileBase, ProfileFDE:
		return true
	default:
		return false
	}
}

// AllBuiltinProfiles returns all 5 supported profiles (`minimal`, `base`, `fde`, `workspace`, `enterprise`),
// preserving BuiltinProfiles() (the 3 legacy entries) for 100% backward compatibility.
func AllBuiltinProfiles() map[ProfileName]ProfileConfig {
	out := BuiltinProfiles()
	pBase, _ := DefaultProfile(ProfileBase)
	pFDE, _ := DefaultProfile(ProfileFDE)
	out[ProfileBase] = pBase
	out[ProfileFDE] = pFDE
	return out
}

// DataFoundationProfiles returns the 3 progressive Data Foundation tier definitions (`base`, `fde`, `workspace`).
// The `workspace` tier reflects the full progressive superset (`fde` + optional office suite) while
// `DefaultProfile(ProfileWorkspace)` retains its legacy plugin inventory for 100% backward compatibility.
func DataFoundationProfiles() map[ProfileName]DataFoundationProfileMeta {
	pBase, _ := DefaultProfile(ProfileBase)
	pFDE, _ := DefaultProfile(ProfileFDE)
	workspaceFull := ProfileConfig{
		Name:        ProfileWorkspace,
		Description: "FDE Data Foundation plus optional Office Suite (Conversations, Meetings, Projects, AgentRooms, Channels, Samples).",
		EnabledPlugins: []string{
			"ext-ontology",
			"ext-connectors",
			"ext-vfs",
			"ext-tables",
			"ext-collab",
			"ext-devstudio",
			"ext-workflows",
			"ext-git",
			"ext-conversations",
			"ext-meetings",
			"ext-projects",
			"ext-agentrooms",
			"ext-channels",
			"ext-samples",
		},
		OptionalPlugins: []string{
			"ext-refinery",
			"ext-rag-pgvector",
			"ext-cloudassets",
		},
		RequirePGVector: false,
	}
	return map[ProfileName]DataFoundationProfileMeta{
		ProfileBase: {
			Name:                ProfileBase,
			Description:         pBase.Description,
			IncludesOntology:    true,
			IncludesFitOut:      false,
			IncludesOfficeSuite: false,
			Config:              pBase,
		},
		ProfileFDE: {
			Name:                ProfileFDE,
			Description:         pFDE.Description,
			IncludesOntology:    true,
			IncludesFitOut:      true,
			IncludesOfficeSuite: false,
			Config:              pFDE,
		},
		ProfileWorkspace: {
			Name:                ProfileWorkspace,
			Description:         workspaceFull.Description,
			IncludesOntology:    true,
			IncludesFitOut:      true,
			IncludesOfficeSuite: true,
			Config:              workspaceFull,
		},
	}
}
