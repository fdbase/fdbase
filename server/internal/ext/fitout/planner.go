package fitout

import (
	"bytes"
	"encoding/json"
	"sort"
	"strconv"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

const (
	ActionInstall   = "install"
	ActionUpgrade   = "upgrade"
	ActionDowngrade = "downgrade"
	ActionReinstall = "reinstall"
	ActionRollback  = "rollback"
	ActionUninstall = "uninstall"
)

// TransitionPlan is a deterministic dry-run diff for installing, upgrading, downgrading,
// or rolling back a Fit-Out bundle while auditing Layer 5 Tenant Overlay preservation.
type TransitionPlan struct {
	Slug                       string        `json:"slug"`
	Action                     string        `json:"action"`
	FromVersion                string        `json:"from_version,omitempty"`
	ToVersion                  string        `json:"to_version"`
	AddedKeys                  []string      `json:"added_keys"`
	UpdatedKeys                []string      `json:"updated_keys"`
	RemovedKeys                []string      `json:"removed_keys"`
	PreservedTenantOverrides   []string      `json:"preserved_tenant_overrides"`
	ConflictingTenantOverrides []string      `json:"conflicting_tenant_overrides"`
	AssetsSummary              AssetsSummary           `json:"assets_summary"`
	OntologyDiff               *OntologyDiff           `json:"ontology_diff,omitempty"`
	AssetDrifts                []AssetDriftItem        `json:"asset_drifts,omitempty"`
	SecretReadiness            []SecretReadinessStatus `json:"secret_readiness,omitempty"`
}

// PlanTransition computes a pure, side-effect-free diff comparing currentBundle's Layer 2
// defaults against incomingDefaults, explicitly reporting which Layer 5 Tenant Overlay keys
// remain protected and which of those overlap with changed Layer 2 defaults.
func PlanTransition(
	currentBundle *overlay.FitoutBundle,
	incomingVersion string,
	incomingDefaults map[string]any,
	tenantOverlay map[string]any,
	assetsSummary AssetsSummary,
) TransitionPlan {
	plan := TransitionPlan{
		ToVersion:                  strings.TrimSpace(incomingVersion),
		AddedKeys:                  []string{},
		UpdatedKeys:                []string{},
		RemovedKeys:                []string{},
		PreservedTenantOverrides:   []string{},
		ConflictingTenantOverrides: []string{},
		AssetsSummary:              normalizeAssetsSummary(assetsSummary),
	}

	var currentDefaults map[string]any
	if currentBundle == nil {
		plan.Action = ActionInstall
	} else {
		plan.Slug = currentBundle.Slug
		plan.FromVersion = strings.TrimSpace(currentBundle.Version)
		currentDefaults = currentBundle.BundleConfig
		cmp := compareVersions(plan.FromVersion, plan.ToVersion)
		switch {
		case cmp < 0:
			plan.Action = ActionUpgrade
		case cmp > 0:
			plan.Action = ActionDowngrade
		default:
			plan.Action = ActionReinstall
		}
	}

	curFlat := flattenLeafMap(currentDefaults)
	incFlat := flattenLeafMap(incomingDefaults)

	changedSet := make(map[string]bool)
	for k, incVal := range incFlat {
		curVal, exists := curFlat[k]
		if !exists {
			plan.AddedKeys = append(plan.AddedKeys, k)
			changedSet[k] = true
			continue
		}
		if !jsonEqual(curVal, incVal) {
			plan.UpdatedKeys = append(plan.UpdatedKeys, k)
			changedSet[k] = true
		}
	}
	for k := range curFlat {
		if _, exists := incFlat[k]; !exists {
			plan.RemovedKeys = append(plan.RemovedKeys, k)
			changedSet[k] = true
		}
	}

	sort.Strings(plan.AddedKeys)
	sort.Strings(plan.UpdatedKeys)
	sort.Strings(plan.RemovedKeys)

	preserved := overlay.ComputeOverriddenKeys(tenantOverlay)
	if len(preserved) > 0 {
		plan.PreservedTenantOverrides = preserved
		for _, ovKey := range preserved {
			if keyConflictsWithChangedSet(ovKey, changedSet) {
				plan.ConflictingTenantOverrides = append(plan.ConflictingTenantOverrides, ovKey)
			}
		}
		sort.Strings(plan.ConflictingTenantOverrides)
	}

	return plan
}

func keyConflictsWithChangedSet(ovKey string, changedSet map[string]bool) bool {
	if changedSet[ovKey] {
		return true
	}
	prefix := ovKey + "."
	for ch := range changedSet {
		if strings.HasPrefix(ch, prefix) || strings.HasPrefix(ovKey, ch+".") {
			return true
		}
	}
	return false
}

func normalizeAssetsSummary(s AssetsSummary) AssetsSummary {
	if s.Spaces == nil {
		s.Spaces = []string{}
	}
	if s.Tables == nil {
		s.Tables = []string{}
	}
	if s.Workflows == nil {
		s.Workflows = []string{}
	}
	if s.Skills == nil {
		s.Skills = []string{}
	}
	if s.ToneBlocks == nil {
		s.ToneBlocks = []string{}
	}
	return s
}

func flattenLeafMap(m map[string]any) map[string]any {
	out := make(map[string]any)
	flattenRecursive("", m, out)
	return out
}

func flattenRecursive(prefix string, m map[string]any, out map[string]any) {
	for k, v := range m {
		full := k
		if prefix != "" {
			full = prefix + "." + k
		}
		if sub, ok := v.(map[string]any); ok && len(sub) > 0 {
			flattenRecursive(full, sub, out)
			continue
		}
		out[full] = v
	}
}

func jsonEqual(a, b any) bool {
	ab, errA := json.Marshal(a)
	bb, errB := json.Marshal(b)
	if errA != nil || errB != nil {
		return false
	}
	return bytes.Equal(ab, bb)
}

// compareVersions compares two semver-like strings (e.g. "v1.0" vs "v1.1", "1.2.3-rc.1" vs "1.2.3").
// Returns -1 if a < b, 0 if a == b, +1 if a > b.
func compareVersions(a, b string) int {
	na := strings.TrimPrefix(strings.TrimSpace(a), "v")
	nb := strings.TrimPrefix(strings.TrimSpace(b), "v")
	if na == nb {
		return 0
	}
	coreA, preA, _ := strings.Cut(na, "-")
	coreB, preB, _ := strings.Cut(nb, "-")
	coreA, _, _ = strings.Cut(coreA, "+")
	coreB, _, _ = strings.Cut(coreB, "+")

	partsA := strings.Split(coreA, ".")
	partsB := strings.Split(coreB, ".")
	maxLen := len(partsA)
	if len(partsB) > maxLen {
		maxLen = len(partsB)
	}
	for i := 0; i < maxLen; i++ {
		var va, vb int
		if i < len(partsA) {
			va, _ = strconv.Atoi(partsA[i])
		}
		if i < len(partsB) {
			vb, _ = strconv.Atoi(partsB[i])
		}
		if va < vb {
			return -1
		}
		if va > vb {
			return 1
		}
	}
	// Release > prerelease when numeric cores match.
	switch {
	case preA == "" && preB != "":
		return 1
	case preA != "" && preB == "":
		return -1
	case preA < preB:
		return -1
	case preA > preB:
		return 1
	default:
		return 0
	}
}
