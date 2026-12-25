package extsdk

import "strings"

// DataFoundationProfileMeta summarizes progressive capability tiers for UI and deployment tooling.
type DataFoundationProfileMeta struct {
	Name                ProfileName `json:"name" yaml:"name"`
	Description         string      `json:"description"`
	IncludesOntology    bool        `json:"includes_ontology"`
	IncludesFitOut      bool        `json:"includes_fitout"`
	IncludesOfficeSuite bool        `json:"includes_office_suite"`
	Config              ProfileConfig
}

// NormalizeProfileName validates and normalizes a raw profile string into a canonical ProfileName.
// Supports all 5 profiles defined in DefaultProfile (`minimal`, `base`, `fde`, `workspace`, `enterprise`).
func NormalizeProfileName(raw string) (ProfileName, bool) {
	candidate := ProfileName(strings.ToLower(strings.TrimSpace(raw)))
	if _, ok := DefaultProfile(candidate); ok {
		return candidate, true
	}
	return "", false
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
// sourced directly from DefaultProfile SSOT.
func AllBuiltinProfiles() map[ProfileName]ProfileConfig {
	out := BuiltinProfiles()
	pBase, _ := DefaultProfile(ProfileBase)
	pFDE, _ := DefaultProfile(ProfileFDE)
	out[ProfileBase] = pBase
	out[ProfileFDE] = pFDE
	return out
}

// DataFoundationProfiles returns the 3 progressive Data Foundation tier definitions (`base`, `fde`, `workspace`),
// deriving every Config directly from DefaultProfile so there is never a second conflicting inventory.
func DataFoundationProfiles() map[ProfileName]DataFoundationProfileMeta {
	pBase, _ := DefaultProfile(ProfileBase)
	pFDE, _ := DefaultProfile(ProfileFDE)
	pWorkspace, _ := DefaultProfile(ProfileWorkspace)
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
			Description:         pWorkspace.Description,
			IncludesOntology:    true,
			IncludesFitOut:      true,
			IncludesOfficeSuite: true,
			Config:              pWorkspace,
		},
	}
}
