package extsdk_test

import (
	"slices"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestDataFoundationProfiles_BaseFDEWorkspaceAndBackwardCompat(t *testing.T) {
	// 1. BuiltinProfiles() and AllBuiltinProfiles() share a single 5-profile SSOT.
	builtin := extsdk.BuiltinProfiles()
	if len(builtin) != 5 {
		t.Fatalf("BuiltinProfiles() len = %d, want 5", len(builtin))
	}
	all := extsdk.AllBuiltinProfiles()
	if len(all) != 5 {
		t.Fatalf("AllBuiltinProfiles() len = %d, want 5", len(all))
	}
	for _, name := range []extsdk.ProfileName{
		extsdk.ProfileMinimal,
		extsdk.ProfileBase,
		extsdk.ProfileFDE,
		extsdk.ProfileWorkspace,
		extsdk.ProfileEnterprise,
	} {
		bCfg, okB := builtin[name]
		aCfg, okA := all[name]
		dCfg, okD := extsdk.DefaultProfile(name)
		if !okB || !okA || !okD {
			t.Errorf("profile %q missing across SSOT entry points: builtin=%v all=%v default=%v", name, okB, okA, okD)
			continue
		}
		if !slices.Equal(bCfg.EnabledPlugins, dCfg.EnabledPlugins) ||
			!slices.Equal(bCfg.OptionalPlugins, dCfg.OptionalPlugins) ||
			!slices.Equal(aCfg.EnabledPlugins, dCfg.EnabledPlugins) ||
			!slices.Equal(aCfg.OptionalPlugins, dCfg.OptionalPlugins) {
			t.Errorf("profile %q drifted across BuiltinProfiles/AllBuiltinProfiles/DefaultProfile", name)
		}
	}

	// 2. Empty PatchConfig.Profile falls back cleanly to DefaultFallbackProfile (workspace).
	fallbackPlugins, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{})
	if err != nil {
		t.Fatalf("ResolveEffectivePlugins(empty): %v", err)
	}
	wsPlugins, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{Profile: extsdk.DefaultFallbackProfile})
	if err != nil {
		t.Fatalf("ResolveEffectivePlugins(DefaultFallbackProfile): %v", err)
	}
	if !slices.Equal(fallbackPlugins, wsPlugins) {
		t.Fatalf("empty profile fallback = %v, want %v", fallbackPlugins, wsPlugins)
	}

	// 3. Base profile: core data foundation + studio, zero heavy office suite clutter.
	basePlugins, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{Profile: extsdk.ProfileBase})
	if err != nil {
		t.Fatalf("ResolveEffectivePlugins(base): %v", err)
	}
	wantBase := []string{"ext-collab", "ext-connectors", "ext-devstudio", "ext-ontology", "ext-tables", "ext-vfs"}
	if !slices.Equal(basePlugins, wantBase) {
		t.Fatalf("base plugins = %v, want %v", basePlugins, wantBase)
	}
	for _, forbidden := range []string{"ext-conversations", "ext-meetings", "ext-projects", "ext-agentrooms", "ext-workflows", "ext-kb-connectors", "ext-channels", "ext-cloudassets"} {
		if slices.Contains(basePlugins, forbidden) {
			t.Errorf("base profile must not include %q", forbidden)
		}
	}

	// 4. FDE profile: base + workflows + gitkb + kb-connectors (plus optional refinery/ragpgvector), zero office suite.
	fdePlugins, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{Profile: extsdk.ProfileFDE})
	if err != nil {
		t.Fatalf("ResolveEffectivePlugins(fde): %v", err)
	}
	wantFDE := []string{"ext-collab", "ext-connectors", "ext-devstudio", "ext-git", "ext-kb-connectors", "ext-ontology", "ext-tables", "ext-vfs", "ext-workflows"}
	if !slices.Equal(fdePlugins, wantFDE) {
		t.Fatalf("fde plugins = %v, want %v", fdePlugins, wantFDE)
	}
	for _, forbidden := range []string{"ext-conversations", "ext-meetings", "ext-projects", "ext-agentrooms", "ext-channels", "ext-cloudassets"} {
		if slices.Contains(fdePlugins, forbidden) {
			t.Errorf("fde profile must not include %q", forbidden)
		}
	}
	fdeCfg, _ := extsdk.DefaultProfile(extsdk.ProfileFDE)
	if !slices.Contains(fdeCfg.OptionalPlugins, "ext-refinery") || !slices.Contains(fdeCfg.OptionalPlugins, "ext-rag-pgvector") {
		t.Fatalf("fde optional plugins missing refinery/ragpgvector: %v", fdeCfg.OptionalPlugins)
	}

	// 5. Patch enable/disable precedence on base/fde profiles.
	patchedBase, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{
		Profile: extsdk.ProfileBase,
		Enable:  []string{"ext-workflows", "ext-meetings"},
		Disable: []string{"ext-devstudio", "ext-meetings"},
	})
	if err != nil {
		t.Fatalf("patched base: %v", err)
	}
	if !slices.Contains(patchedBase, "ext-workflows") || slices.Contains(patchedBase, "ext-devstudio") || slices.Contains(patchedBase, "ext-meetings") {
		t.Fatalf("unexpected patched base plugins: %v", patchedBase)
	}

	// 6. DataFoundationProfiles metadata invariants.
	tiers := extsdk.DataFoundationProfiles()
	if len(tiers) != 3 {
		t.Fatalf("DataFoundationProfiles() len = %d, want 3", len(tiers))
	}
	if !tiers[extsdk.ProfileBase].IncludesOntology || tiers[extsdk.ProfileBase].IncludesFitOut || tiers[extsdk.ProfileBase].IncludesOfficeSuite {
		t.Fatalf("unexpected base tier flags: %+v", tiers[extsdk.ProfileBase])
	}
	if !tiers[extsdk.ProfileFDE].IncludesOntology || !tiers[extsdk.ProfileFDE].IncludesFitOut || tiers[extsdk.ProfileFDE].IncludesOfficeSuite {
		t.Fatalf("unexpected fde tier flags: %+v", tiers[extsdk.ProfileFDE])
	}
	if !tiers[extsdk.ProfileWorkspace].IncludesOntology || !tiers[extsdk.ProfileWorkspace].IncludesFitOut || !tiers[extsdk.ProfileWorkspace].IncludesOfficeSuite {
		t.Fatalf("unexpected workspace tier flags: %+v", tiers[extsdk.ProfileWorkspace])
	}
	// Verify SSOT parity: DataFoundationProfiles()[name].Config must match DefaultProfile(name) 1:1.
	for _, tierName := range []extsdk.ProfileName{extsdk.ProfileBase, extsdk.ProfileFDE, extsdk.ProfileWorkspace} {
		wantCfg, ok := extsdk.DefaultProfile(tierName)
		if !ok {
			t.Fatalf("DefaultProfile(%q) missing", tierName)
		}
		gotCfg := tiers[tierName].Config
		if !slices.Equal(gotCfg.EnabledPlugins, wantCfg.EnabledPlugins) || !slices.Equal(gotCfg.OptionalPlugins, wantCfg.OptionalPlugins) {
			t.Fatalf("DataFoundationProfiles()[%q] drifted from DefaultProfile SSOT: got=%+v want=%+v", tierName, gotCfg, wantCfg)
		}
	}
	// Verify enterprise is a strict superset of workspace and includes ontology + connectors + channels + samples.
	entCfg, _ := extsdk.DefaultProfile(extsdk.ProfileEnterprise)
	wsCfg, _ := extsdk.DefaultProfile(extsdk.ProfileWorkspace)
	for _, p := range wsCfg.EnabledPlugins {
		if !slices.Contains(entCfg.EnabledPlugins, p) {
			t.Errorf("enterprise profile missing workspace plugin %q", p)
		}
	}
	for _, req := range []string{"ext-ontology", "ext-connectors", "ext-channels", "ext-samples"} {
		if !slices.Contains(entCfg.EnabledPlugins, req) {
			t.Errorf("enterprise profile missing canonical plugin %q", req)
		}
	}

	// 7. Helper classifiers.
	if got, ok := extsdk.NormalizeProfileName("  FDE "); !ok || got != extsdk.ProfileFDE {
		t.Fatalf("NormalizeProfileName(FDE) = (%q, %v)", got, ok)
	}
	if got, ok := extsdk.NormalizeProfileName("Base"); !ok || got != extsdk.ProfileBase {
		t.Fatalf("NormalizeProfileName(Base) = (%q, %v)", got, ok)
	}
	if _, ok := extsdk.NormalizeProfileName("bogus"); ok {
		t.Fatalf("expected bogus profile to fail normalization")
	}
	if !extsdk.IsDataFoundationProfile(extsdk.ProfileBase) || !extsdk.IsDataFoundationProfile(extsdk.ProfileFDE) || !extsdk.IsDataFoundationProfile(extsdk.ProfileWorkspace) {
		t.Fatalf("expected base/fde/workspace to be DataFoundation profiles")
	}
	if extsdk.IsDataFoundationProfile(extsdk.ProfileMinimal) {
		t.Fatalf("minimal should not be classified as a DataFoundation profile")
	}
	if !extsdk.IsHeadlessDataProfile(extsdk.ProfileBase) || !extsdk.IsHeadlessDataProfile(extsdk.ProfileFDE) || extsdk.IsHeadlessDataProfile(extsdk.ProfileWorkspace) {
		t.Fatalf("unexpected IsHeadlessDataProfile classification")
	}
}
