package overlay_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func TestMergePatchRFC7396_ZeroMutation(t *testing.T) {
	base := map[string]any{
		"theme": map[string]any{
			"accent": "#111111",
			"mode":   "light",
		},
		"tags":   []any{"a", "b"},
		"remove": "keep-me-in-base",
	}
	fitout := map[string]any{
		"theme": map[string]any{
			"accent": "#222222",
			"font":   "Inter",
		},
		"tags":   []any{"x", "y", "z"},
		"prompt": "fitout-v1",
		"extra":  true,
	}
	tenant := map[string]any{
		"theme": map[string]any{
			"accent": "#ff5500",
		},
		"remove": nil,
		"extra":  nil,
		"tags":   []any{"custom-only"},
	}

	res := overlay.ComposeThreeLayer(base, fitout, tenant)
	if !res.OverlayActive {
		t.Fatalf("expected OverlayActive=true")
	}

	// Verify RFC 7396 merge semantics.
	theme, _ := res.Effective["theme"].(map[string]any)
	if theme["accent"] != "#ff5500" || theme["mode"] != "light" || theme["font"] != "Inter" {
		t.Fatalf("unexpected merged theme: %#v", theme)
	}
	if _, exists := res.Effective["remove"]; exists {
		t.Fatalf("expected 'remove' key to be deleted by null patch")
	}
	if _, exists := res.Effective["extra"]; exists {
		t.Fatalf("expected 'extra' key to be deleted by null patch")
	}
	if !reflect.DeepEqual(res.Effective["tags"], []any{"custom-only"}) {
		t.Fatalf("expected array replacement, got %#v", res.Effective["tags"])
	}
	if res.Effective["prompt"] != "fitout-v1" {
		t.Fatalf("expected prompt=fitout-v1, got %#v", res.Effective["prompt"])
	}

	// Verify provenance overridden keys.
	wantKeys := []string{"extra", "remove", "tags", "theme.accent"}
	if !reflect.DeepEqual(res.OverriddenKeys, wantKeys) {
		t.Fatalf("expected OverriddenKeys=%v, got %v", wantKeys, res.OverriddenKeys)
	}

	// Verify ZERO mutation of input maps/slices.
	if base["remove"] != "keep-me-in-base" {
		t.Fatalf("base map was mutated: %#v", base)
	}
	if base["theme"].(map[string]any)["accent"] != "#111111" {
		t.Fatalf("base.theme was mutated: %#v", base["theme"])
	}
	if fitout["theme"].(map[string]any)["accent"] != "#222222" {
		t.Fatalf("fitout.theme was mutated: %#v", fitout["theme"])
	}
	res.Effective["tags"].([]any)[0] = "mutated-result"
	if tenant["tags"].([]any)[0] != "custom-only" {
		t.Fatalf("tenant slice aliased result slice")
	}
}

func TestOverlayStorePG17_LifecycleUpgradeResetAndOrgIsolation(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	tk.AssertZeroL3Tables(t)

	ctx := context.Background()
	store := tk.OverlayStore

	orgA := tk.Org.ID
	orgB := "00000000-0000-0000-0000-000000000099"

	// 1. Install Fit-Out v1.0.
	b1, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{
		Slug:        "acme-fitout",
		Version:     "v1.0",
		DisplayName: "Acme Fit-Out",
		BaseDefaults: map[string]any{
			"locale": "en",
			"theme":  map[string]any{"density": "comfortable", "accent": "#1a1a17"},
		},
		BundleConfig: map[string]any{
			"theme": map[string]any{"accent": "#0055aa"},
			"prompts": map[string]any{
				"system":   "Acme v1.0 default prompt",
				"greeting": "Welcome to Acme v1.0",
			},
			"fields": []any{"lead_score", "deal_stage"},
		},
	})
	if err != nil {
		t.Fatalf("InstallOrUpgradeBundle v1.0: %v", err)
	}
	if b1.Version != "v1.0" {
		t.Fatalf("expected v1.0, got %q", b1.Version)
	}

	// 2. Apply Org A Tenant Overlay customization.
	_, err = store.PutTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID:      orgA,
		FitoutSlug: "acme-fitout",
		Patch: map[string]any{
			"theme":   map[string]any{"accent": "#cc3300"},
			"prompts": map[string]any{"system": "Org A Custom Prompt"},
		},
		UpdatedBy: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("PutTenantOverlay orgA: %v", err)
	}

	effA1, err := store.GetEffectiveConfig(ctx, orgA, "", "acme-fitout", nil)
	if err != nil {
		t.Fatalf("GetEffectiveConfig orgA v1.0: %v", err)
	}
	if effA1.Version != "v1.0" || !effA1.OverlayActive {
		t.Fatalf("expected v1.0 with overlay active, got %+v", effA1)
	}
	if effA1.Effective["prompts"].(map[string]any)["system"] != "Org A Custom Prompt" {
		t.Fatalf("expected Org A custom prompt, got %#v", effA1.Effective["prompts"])
	}
	if effA1.Effective["theme"].(map[string]any)["density"] != "comfortable" {
		t.Fatalf("expected Layer 1 base default density=comfortable, got %#v", effA1.Effective["theme"])
	}

	// 3. Cross-org isolation: Org B must NOT see Org A's overlay.
	effB1, err := store.GetEffectiveConfig(ctx, orgB, "", "acme-fitout", nil)
	if err != nil {
		t.Fatalf("GetEffectiveConfig orgB v1.0: %v", err)
	}
	if effB1.OverlayActive || len(effB1.OverriddenKeys) != 0 {
		t.Fatalf("orgB must not see orgA overlay: %+v", effB1)
	}
	if effB1.Effective["prompts"].(map[string]any)["system"] != "Acme v1.0 default prompt" {
		t.Fatalf("orgB should see v1.0 default prompt, got %#v", effB1.Effective["prompts"])
	}

	// 4. Upgrade Fit-Out Bundle v1.0 -> v1.1 (adding new v1.1 default feature_flags & updating greeting).
	b2, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{
		Slug:        "acme-fitout",
		Version:     "v1.1",
		DisplayName: "Acme Fit-Out v1.1",
		BaseDefaults: map[string]any{
			"locale": "en",
			"theme":  map[string]any{"density": "comfortable", "accent": "#1a1a17"},
		},
		BundleConfig: map[string]any{
			"theme": map[string]any{"accent": "#0066cc"},
			"prompts": map[string]any{
				"system":   "Acme v1.1 default prompt",
				"greeting": "Welcome to Acme v1.1",
			},
			"fields":        []any{"lead_score", "deal_stage", "renewal_risk"},
			"v11_new_panel": map[string]any{"enabled": true, "slot": "sidebar.bottom"},
		},
	})
	if err != nil {
		t.Fatalf("InstallOrUpgradeBundle v1.1: %v", err)
	}
	if b2.Version != "v1.1" {
		t.Fatalf("expected v1.1, got %q", b2.Version)
	}

	// Org A MUST keep its Layer 3 Tenant Overlay intact while surfacing new v1.1 defaults!
	effA2, err := store.GetEffectiveConfig(ctx, orgA, "", "acme-fitout", nil)
	if err != nil {
		t.Fatalf("GetEffectiveConfig orgA v1.1: %v", err)
	}
	if effA2.Version != "v1.1" || !effA2.OverlayActive {
		t.Fatalf("expected v1.1 with overlay still active, got %+v", effA2)
	}
	if effA2.Effective["prompts"].(map[string]any)["system"] != "Org A Custom Prompt" {
		t.Fatalf("upgrade clobbered Org A system prompt: %#v", effA2.Effective["prompts"])
	}
	if effA2.Effective["theme"].(map[string]any)["accent"] != "#cc3300" {
		t.Fatalf("upgrade clobbered Org A theme.accent: %#v", effA2.Effective["theme"])
	}
	if effA2.Effective["prompts"].(map[string]any)["greeting"] != "Welcome to Acme v1.1" {
		t.Fatalf("expected new v1.1 greeting to surface, got %#v", effA2.Effective["prompts"])
	}
	if panel, ok := effA2.Effective["v11_new_panel"].(map[string]any); !ok || panel["enabled"] != true {
		t.Fatalf("expected new v1.1 default panel to surface, got %#v", effA2.Effective["v11_new_panel"])
	}

	// 5. Patch Tenant Overlay to delete a v1.1 key via null tombstone.
	_, err = store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID:      orgA,
		FitoutSlug: "acme-fitout",
		Patch: map[string]any{
			"v11_new_panel": nil,
		},
		UpdatedBy: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("PatchTenantOverlay orgA: %v", err)
	}
	effA3, err := store.GetEffectiveConfig(ctx, orgA, "", "acme-fitout", nil)
	if err != nil {
		t.Fatalf("GetEffectiveConfig orgA after patch: %v", err)
	}
	if _, exists := effA3.Effective["v11_new_panel"]; exists {
		t.Fatalf("expected v11_new_panel to be deleted by null patch, got %#v", effA3.Effective["v11_new_panel"])
	}
	if effA3.Effective["prompts"].(map[string]any)["system"] != "Org A Custom Prompt" {
		t.Fatalf("patch clobbered earlier overlay key: %#v", effA3.Effective["prompts"])
	}

	// 6. 1-Click Reset restores v1.1 defaults cleanly.
	deleted, err := store.ResetTenantOverlay(ctx, orgA, "", "acme-fitout")
	if err != nil || !deleted {
		t.Fatalf("ResetTenantOverlay expected deleted=true, err=nil; got deleted=%v err=%v", deleted, err)
	}
	effReset, err := store.GetEffectiveConfig(ctx, orgA, "", "acme-fitout", nil)
	if err != nil {
		t.Fatalf("GetEffectiveConfig after reset: %v", err)
	}
	if effReset.OverlayActive || len(effReset.OverriddenKeys) != 0 {
		t.Fatalf("expected overlay inactive after reset, got %+v", effReset)
	}
	if effReset.Effective["prompts"].(map[string]any)["system"] != "Acme v1.1 default prompt" {
		t.Fatalf("expected v1.1 default prompt after reset, got %#v", effReset.Effective["prompts"])
	}
	if panel, ok := effReset.Effective["v11_new_panel"].(map[string]any); !ok || panel["enabled"] != true {
		t.Fatalf("expected v1.1 default panel restored after reset, got %#v", effReset.Effective["v11_new_panel"])
	}
}

func TestEnsureAppSchemaIsolationPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Reject invalid schema names.
	for _, bad := range []string{"", "public", "app_", "app_1bad", "app_UPPER", "app_evil;DROP TABLE users", "app_" + strings.Repeat("a", 55)} {
		if err := overlay.ValidateAppSchemaName(bad); !errors.Is(err, overlay.ErrInvalidSchemaName) {
			t.Fatalf("expected ErrInvalidSchemaName for %q, got %v", bad, err)
		}
	}

	iso, err := overlay.EnsureAppSchemaIsolation(ctx, tk.Pool, "acme-fitout")
	if err != nil {
		t.Fatalf("EnsureAppSchemaIsolation: %v", err)
	}
	if iso.SchemaName != "app_acme_fitout" || iso.RoleName != "role_app_acme_fitout" {
		t.Fatalf("unexpected isolation result: %+v", iso)
	}

	// Test inside a real transaction switched to role_app_acme_fitout.
	tx, err := tk.Pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SET LOCAL ROLE role_app_acme_fitout`); err != nil {
		t.Fatalf("SET LOCAL ROLE: %v", err)
	}
	if _, err := tx.Exec(ctx, `SET LOCAL search_path = app_acme_fitout`); err != nil {
		t.Fatalf("SET LOCAL search_path: %v", err)
	}

	// Core tables MUST be denied for SELECT, INSERT, UPDATE, and DELETE!
	coreTables := []struct {
		name      string
		insertSQL string
		updateSQL string
		deleteSQL string
	}{
		{"public.users", "INSERT INTO public.users DEFAULT VALUES", "UPDATE public.users SET id = id", "DELETE FROM public.users"},
		{"public.audit_logs", "INSERT INTO public.audit_logs DEFAULT VALUES", "UPDATE public.audit_logs SET id = id", "DELETE FROM public.audit_logs"},
		{"public.spaces", "INSERT INTO public.spaces DEFAULT VALUES", "UPDATE public.spaces SET id = id", "DELETE FROM public.spaces"},
		{"public.organizations", "INSERT INTO public.organizations DEFAULT VALUES", "UPDATE public.organizations SET id = id", "DELETE FROM public.organizations"},
		{"public.fitout_bundles", "INSERT INTO public.fitout_bundles DEFAULT VALUES", "UPDATE public.fitout_bundles SET slug = slug", "DELETE FROM public.fitout_bundles"},
		{"public.fitout_tenant_overlays", "INSERT INTO public.fitout_tenant_overlays DEFAULT VALUES", "UPDATE public.fitout_tenant_overlays SET id = id", "DELETE FROM public.fitout_tenant_overlays"},
	}
	for _, coreTbl := range coreTables {
		stmts := []struct {
			op  string
			sql string
		}{
			{"SELECT", "SELECT count(*) FROM " + coreTbl.name},
			{"INSERT", coreTbl.insertSQL},
			{"UPDATE", coreTbl.updateSQL},
			{"DELETE", coreTbl.deleteSQL},
		}
		for _, st := range stmts {
			if _, err := tx.Exec(ctx, "SAVEPOINT sp_check"); err != nil {
				t.Fatalf("savepoint: %v", err)
			}
			_, err := tx.Exec(ctx, st.sql)
			if err == nil {
				t.Fatalf("SECURITY VIOLATION: %s on %s succeeded for %s", st.op, coreTbl.name, iso.RoleName)
			}
			if _, rbErr := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT sp_check"); rbErr != nil {
				t.Fatalf("rollback savepoint: %v", rbErr)
			}
		}
	}

	// Full CRUD inside app_acme_fitout MUST succeed!
	if _, err := tx.Exec(ctx, `CREATE TABLE acme_deals (id SERIAL PRIMARY KEY, title TEXT NOT NULL)`); err != nil {
		t.Fatalf("CREATE TABLE inside app_acme_fitout failed: %v", err)
	}
	var id int
	if err := tx.QueryRow(ctx, `INSERT INTO acme_deals (title) VALUES ('Enterprise Renewal') RETURNING id`).Scan(&id); err != nil {
		t.Fatalf("INSERT inside app_acme_fitout failed: %v", err)
	}
	var title string
	if err := tx.QueryRow(ctx, `SELECT title FROM acme_deals WHERE id = $1`, id).Scan(&title); err != nil || title != "Enterprise Renewal" {
		t.Fatalf("SELECT inside app_acme_fitout failed: title=%q err=%v", title, err)
	}
	if _, err := tx.Exec(ctx, `UPDATE acme_deals SET title = 'Closed Won' WHERE id = $1`, id); err != nil {
		t.Fatalf("UPDATE inside app_acme_fitout failed: %v", err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM acme_deals WHERE id = $1`, id); err != nil {
		t.Fatalf("DELETE inside app_acme_fitout failed: %v", err)
	}
}

func TestPatchTenantOverlayPG17_ConcurrentZeroLostUpdatesAndHostBaseNormalization(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	store := tk.OverlayStore

	if _, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{
		Slug:         "acme-concurrent",
		Version:      "v1.0",
		BaseDefaults: map[string]any{"base_only": true},
		BundleConfig: map[string]any{"nested": map[string]any{"default_key": "keep"}},
	}); err != nil {
		t.Fatalf("InstallOrUpgradeBundle: %v", err)
	}

	const workers = 16
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, err := store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{
				OrgID:      tk.Org.ID,
				FitoutSlug: "acme-concurrent",
				Patch: map[string]any{
					fmt.Sprintf("top_%d", idx): idx,
					"nested": map[string]any{
						fmt.Sprintf("k_%d", idx): fmt.Sprintf("v_%d", idx),
					},
				},
				UpdatedBy: tk.Owner.User.ID,
			})
			if err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent PatchTenantOverlay failed: %v", err)
	}

	// Also verify hostBaseDefaults with typed Go slices/maps are normalized without aliasing.
	hostSlice := []string{"en", "zh-CN"}
	hostBase := map[string]any{"supported_locales": hostSlice}
	eff, err := store.GetEffectiveConfig(ctx, tk.Org.ID, "", "acme-concurrent", hostBase)
	if err != nil {
		t.Fatalf("GetEffectiveConfig: %v", err)
	}
	hostSlice[0] = "mutated"
	if gotLocales, ok := eff.Effective["supported_locales"].([]any); !ok || len(gotLocales) != 2 || gotLocales[0] != "en" {
		t.Fatalf("hostBaseDefaults was not normalized/isolated: got %#v", eff.Effective["supported_locales"])
	}

	nested, ok := eff.Effective["nested"].(map[string]any)
	if !ok {
		t.Fatalf("expected nested map in effective config, got %#v", eff.Effective["nested"])
	}
	if nested["default_key"] != "keep" {
		t.Fatalf("expected nested.default_key=keep, got %#v", nested["default_key"])
	}
	for i := 0; i < workers; i++ {
		topKey := fmt.Sprintf("top_%d", i)
		if eff.Effective[topKey] != float64(i) {
			t.Fatalf("LOST UPDATE on %s: got %#v", topKey, eff.Effective[topKey])
		}
		nk := fmt.Sprintf("k_%d", i)
		if nested[nk] != fmt.Sprintf("v_%d", i) {
			t.Fatalf("LOST UPDATE on nested.%s: got %#v", nk, nested[nk])
		}
	}
}

func TestMergePatchAndNormalize_EdgeCasesAndParity(t *testing.T) {
	// Nil/empty target and patch combinations.
	if got := overlay.MergePatch(nil, nil); len(got) != 0 || got == nil {
		t.Fatalf("MergePatch(nil, nil) = %#v, want empty non-nil map", got)
	}
	if got := overlay.MergePatch(map[string]any{"a": 1}, nil); got["a"] != 1 {
		t.Fatalf("MergePatch(target, nil) = %#v", got)
	}
	// Nested null stripping when target is nil or non-object.
	gotNestedNull := overlay.MergePatch(
		map[string]any{"cfg": "scalar", "keep": map[string]any{"x": 1}},
		map[string]any{
			"cfg":  map[string]any{"a": "ok", "drop": nil, "inner": map[string]any{"gone": nil, "stay": true}},
			"keep": "replaced-by-scalar",
			"new":  map[string]any{"n": nil, "v": float64(42)},
		},
	)
	cfgMap := gotNestedNull["cfg"].(map[string]any)
	if _, exists := cfgMap["drop"]; exists {
		t.Fatalf("nested null in new map must be stripped: %#v", cfgMap)
	}
	if _, exists := cfgMap["inner"].(map[string]any)["gone"]; exists {
		t.Fatalf("deep nested null must be stripped: %#v", cfgMap["inner"])
	}
	if gotNestedNull["keep"] != "replaced-by-scalar" {
		t.Fatalf("expected scalar replacement, got %#v", gotNestedNull["keep"])
	}
	if newMap := gotNestedNull["new"].(map[string]any); newMap["v"] != float64(42) || len(newMap) != 1 {
		t.Fatalf("unexpected new nested map: %#v", newMap)
	}

	// Empty overlay in ComposeThreeLayer & ComputeOverriddenKeys.
	emptyRes := overlay.ComposeThreeLayer(map[string]any{"a": "b"}, map[string]any{"c": "d"}, nil)
	if emptyRes.OverlayActive || emptyRes.OverriddenKeys == nil || len(emptyRes.OverriddenKeys) != 0 {
		t.Fatalf("empty overlay result: %+v", emptyRes)
	}
	if keys := overlay.ComputeOverriddenKeys(nil); keys == nil || len(keys) != 0 {
		t.Fatalf("ComputeOverriddenKeys(nil) = %#v", keys)
	}

	// Deep path > 256 bytes + empty sub-map leaf.
	longSeg := strings.Repeat("segment", 10)
	deepOverlay := map[string]any{
		"empty_obj": map[string]any{},
		longSeg: map[string]any{
			longSeg: map[string]any{
				longSeg: map[string]any{
					longSeg: "leaf",
				},
			},
		},
		"top": true,
	}
	wantDeep := []string{
		"empty_obj",
		longSeg + "." + longSeg + "." + longSeg + "." + longSeg,
		"top",
	}
	if got := overlay.ComputeOverriddenKeys(deepOverlay); !reflect.DeepEqual(got, wantDeep) {
		t.Fatalf("ComputeOverriddenKeys deep = %v, want %v", got, wantDeep)
	}

	// NormalizeJSONMap: empty/nil, canonical fast-path, typed nil slice/map, fallback & invalid inputs.
	if m, err := overlay.NormalizeJSONMap(nil); err != nil || m == nil || len(m) != 0 {
		t.Fatalf("NormalizeJSONMap(nil) = %#v, %v", m, err)
	}

	var nilSlice []any
	var nilMap map[string]any
	canonicalIn := map[string]any{
		"nil":         nil,
		"bool":        true,
		"num":         float64(3.14),
		"str":         "你好世界",
		"nil_slice":   nilSlice,
		"nil_map":     nilMap,
		"empty_slice": []any{},
		"empty_map":   map[string]any{},
		"nested":      map[string]any{"arr": []any{"a", float64(1), nil, map[string]any{"k": "v"}}},
	}
	canonOut, err := overlay.NormalizeJSONMap(canonicalIn)
	if err != nil {
		t.Fatalf("NormalizeJSONMap(canonical): %v", err)
	}
	// Verify exact parity with json.Marshal + json.Unmarshal.
	rawCanon, _ := json.Marshal(canonicalIn)
	var stdCanon map[string]any
	_ = json.Unmarshal(rawCanon, &stdCanon)
	if !reflect.DeepEqual(canonOut, stdCanon) {
		t.Fatalf("canonical fast-path mismatch:\ngot:  %#v\nwant: %#v", canonOut, stdCanon)
	}
	// Verify zero aliasing on canonical fast-path.
	canonOut["nested"].(map[string]any)["arr"].([]any)[0] = "mutated"
	if canonicalIn["nested"].(map[string]any)["arr"].([]any)[0] != "a" {
		t.Fatalf("NormalizeJSONMap aliased caller slice")
	}

	// Invalid UTF-8 key/value falls back to JSON round-trip.
	invalidUTF8In := map[string]any{"bad\xffkey": "val\xff"}
	invalidUTF8Out, err := overlay.NormalizeJSONMap(invalidUTF8In)
	if err != nil {
		t.Fatalf("NormalizeJSONMap(invalidUTF8): %v", err)
	}
	rawUTF8, _ := json.Marshal(invalidUTF8In)
	var stdUTF8 map[string]any
	_ = json.Unmarshal(rawUTF8, &stdUTF8)
	if !reflect.DeepEqual(invalidUTF8Out, stdUTF8) {
		t.Fatalf("invalid UTF-8 mismatch: got=%#v want=%#v", invalidUTF8Out, stdUTF8)
	}

	// Typed Go slices/structs/ints fall back cleanly.
	type sampleStruct struct {
		Name string `json:"name"`
	}
	typedOut, err := overlay.NormalizeJSONMap(map[string]any{
		"i": 7,
		"s": sampleStruct{Name: "acme"},
		"a": []string{"x", "y"},
	})
	if err != nil {
		t.Fatalf("NormalizeJSONMap(typed): %v", err)
	}
	if typedOut["i"] != float64(7) || typedOut["s"].(map[string]any)["name"] != "acme" {
		t.Fatalf("unexpected typed normalized output: %#v", typedOut)
	}

	// Unmarshalable values (NaN, Inf, chan) return ErrInvalidInput.
	for name, bad := range map[string]map[string]any{
		"nan":  {"x": math.NaN()},
		"inf":  {"x": math.Inf(1)},
		"chan": {"x": make(chan int)},
		"arr":  {"x": []any{math.NaN()}},
	} {
		if _, err := overlay.NormalizeJSONMap(bad); !errors.Is(err, overlay.ErrInvalidInput) {
			t.Fatalf("NormalizeJSONMap(%s): want ErrInvalidInput, got %v", name, err)
		}
	}
}

func TestOverlayStore_ValidationErrorsListAndSchemaProvisionPG17(t *testing.T) {
	ctx := context.Background()

	// Nil store / nil pool validation errors.
	var nilStore *overlay.Store
	if nilStore.Pool() != nil {
		t.Fatalf("nilStore.Pool() must be nil")
	}
	uninit := overlay.NewStore(nil)
	if uninit.Pool() != nil {
		t.Fatalf("uninit.Pool() must be nil")
	}
	if _, err := uninit.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{Slug: "acme", Version: "1.0"}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("uninit InstallOrUpgradeBundle: want ErrInvalidInput, got %v", err)
	}
	if _, err := uninit.GetBundle(ctx, "acme"); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("uninit GetBundle: want ErrInvalidInput, got %v", err)
	}
	if _, err := uninit.ListBundles(ctx); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("uninit ListBundles: want ErrInvalidInput, got %v", err)
	}
	if _, err := uninit.PutTenantOverlay(ctx, overlay.TenantOverlayInput{OrgID: "o", FitoutSlug: "acme"}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("uninit PutTenantOverlay: want ErrInvalidInput, got %v", err)
	}
	if _, err := uninit.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{OrgID: "o", FitoutSlug: "acme"}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("uninit PatchTenantOverlay: want ErrInvalidInput, got %v", err)
	}
	if _, err := uninit.GetTenantOverlay(ctx, "o", "", "acme"); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("uninit GetTenantOverlay: want ErrInvalidInput, got %v", err)
	}
	if _, err := uninit.ResetTenantOverlay(ctx, "o", "", "acme"); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("uninit ResetTenantOverlay: want ErrInvalidInput, got %v", err)
	}
	if _, err := uninit.GetEffectiveConfig(ctx, "o", "", "acme", nil); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("uninit GetEffectiveConfig: want ErrInvalidInput, got %v", err)
	}

	// Schema helper validation.
	if err := overlay.ValidateFitoutSlug("BAD SLUG"); !errors.Is(err, overlay.ErrInvalidSlug) {
		t.Fatalf("ValidateFitoutSlug: want ErrInvalidSlug, got %v", err)
	}
	if name, err := overlay.AppSchemaNameForSlug("app_already_prefixed"); err != nil || name != "app_already_prefixed" {
		t.Fatalf("AppSchemaNameForSlug(app_already_prefixed) = %q, %v", name, err)
	}
	if _, err := overlay.AppSchemaNameForSlug("123-bad"); !errors.Is(err, overlay.ErrInvalidSchemaName) {
		t.Fatalf("AppSchemaNameForSlug(123-bad): want ErrInvalidSchemaName, got %v", err)
	}
	if _, err := overlay.EnsureAppSchemaIsolation(ctx, nil, "acme"); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("EnsureAppSchemaIsolation(nil): want ErrInvalidInput, got %v", err)
	}

	tk := testkernel.NewTestKernel(t)
	store := tk.OverlayStore
	if store.Pool() == nil {
		t.Fatalf("initialized store.Pool() must not be nil")
	}

	if _, err := overlay.EnsureAppSchemaIsolation(ctx, tk.Pool, "123-invalid"); !errors.Is(err, overlay.ErrInvalidSchemaName) {
		t.Fatalf("EnsureAppSchemaIsolation(invalid): want ErrInvalidSchemaName, got %v", err)
	}

	// Input validation errors on live store.
	if _, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{Slug: "BAD", Version: "1.0"}); !errors.Is(err, overlay.ErrInvalidSlug) {
		t.Fatalf("invalid slug: got %v", err)
	}
	if _, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{Slug: "acme-v", Version: ""}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("empty version: got %v", err)
	}
	if _, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{Slug: "acme-v", Version: "1.0", BaseDefaults: map[string]any{"x": make(chan int)}}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("invalid BaseDefaults: got %v", err)
	}
	if _, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{Slug: "acme-v", Version: "1.0", BundleConfig: map[string]any{"x": make(chan int)}}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("invalid BundleConfig: got %v", err)
	}
	if _, err := store.GetBundle(ctx, "BAD"); !errors.Is(err, overlay.ErrInvalidSlug) {
		t.Fatalf("GetBundle invalid slug: got %v", err)
	}
	if _, err := store.GetBundle(ctx, "missing-bundle"); !errors.Is(err, overlay.ErrBundleNotFound) {
		t.Fatalf("GetBundle missing: got %v", err)
	}
	if _, err := store.PutTenantOverlay(ctx, overlay.TenantOverlayInput{OrgID: "", FitoutSlug: "acme"}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("PutTenantOverlay empty org: got %v", err)
	}
	if _, err := store.PutTenantOverlay(ctx, overlay.TenantOverlayInput{OrgID: tk.Org.ID, FitoutSlug: "BAD"}); !errors.Is(err, overlay.ErrInvalidSlug) {
		t.Fatalf("PutTenantOverlay bad slug: got %v", err)
	}
	if _, err := store.PutTenantOverlay(ctx, overlay.TenantOverlayInput{OrgID: tk.Org.ID, FitoutSlug: "missing-bundle"}); !errors.Is(err, overlay.ErrBundleNotFound) {
		t.Fatalf("PutTenantOverlay missing bundle: got %v", err)
	}
	if _, err := store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{OrgID: "", FitoutSlug: "acme"}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("PatchTenantOverlay empty org: got %v", err)
	}
	if _, err := store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{OrgID: tk.Org.ID, FitoutSlug: "BAD"}); !errors.Is(err, overlay.ErrInvalidSlug) {
		t.Fatalf("PatchTenantOverlay bad slug: got %v", err)
	}
	if _, err := store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{OrgID: tk.Org.ID, FitoutSlug: "missing-bundle"}); !errors.Is(err, overlay.ErrBundleNotFound) {
		t.Fatalf("PatchTenantOverlay missing bundle: got %v", err)
	}
	if _, err := store.GetTenantOverlay(ctx, "", "", "acme"); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("GetTenantOverlay empty org: got %v", err)
	}
	if _, err := store.GetTenantOverlay(ctx, tk.Org.ID, "", "BAD"); !errors.Is(err, overlay.ErrInvalidSlug) {
		t.Fatalf("GetTenantOverlay bad slug: got %v", err)
	}
	if _, err := store.GetTenantOverlay(ctx, tk.Org.ID, "", "missing-bundle"); !errors.Is(err, overlay.ErrOverlayNotFound) {
		t.Fatalf("GetTenantOverlay missing: got %v", err)
	}
	if _, err := store.ResetTenantOverlay(ctx, "", "", "acme"); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("ResetTenantOverlay empty org: got %v", err)
	}
	if _, err := store.ResetTenantOverlay(ctx, tk.Org.ID, "", "BAD"); !errors.Is(err, overlay.ErrInvalidSlug) {
		t.Fatalf("ResetTenantOverlay bad slug: got %v", err)
	}
	if _, err := store.ResetTenantOverlay(ctx, tk.Org.ID, "", "missing-bundle"); !errors.Is(err, overlay.ErrBundleNotFound) {
		t.Fatalf("ResetTenantOverlay missing bundle: got %v", err)
	}
	if _, err := store.GetEffectiveConfig(ctx, "", "", "acme", nil); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("GetEffectiveConfig empty org: got %v", err)
	}
	if _, err := store.GetEffectiveConfig(ctx, tk.Org.ID, "", "missing-bundle", nil); !errors.Is(err, overlay.ErrBundleNotFound) {
		t.Fatalf("GetEffectiveConfig missing bundle: got %v", err)
	}

	// ProvisionSchema=true + default DisplayName + ListBundles + ResetTenantOverlay(false) + Patch scalar/map transitions.
	bProv, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{
		Slug:            "beta-fitout",
		Version:         "1.0.0",
		ProvisionSchema: true,
		BaseDefaults:    map[string]any{"k": "base"},
		BundleConfig:    map[string]any{"mode": "standard", "nested": map[string]any{"a": "1"}},
	})
	if err != nil {
		t.Fatalf("InstallOrUpgradeBundle(ProvisionSchema): %v", err)
	}
	if bProv.DisplayName != "beta-fitout" || bProv.SchemaName != "app_beta_fitout" {
		t.Fatalf("unexpected provisioned bundle: %+v", bProv)
	}
	// Re-run EnsureAppSchemaIsolation to verify idempotency when role & schema already exist.
	if iso2, err := overlay.EnsureAppSchemaIsolation(ctx, tk.Pool, "beta-fitout"); err != nil || iso2.SchemaName != "app_beta_fitout" {
		t.Fatalf("idempotent EnsureAppSchemaIsolation failed: iso=%+v err=%v", iso2, err)
	}

	if _, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{
		Slug:    "alpha-fitout",
		Version: "1.0.0",
	}); err != nil {
		t.Fatalf("InstallOrUpgradeBundle(alpha): %v", err)
	}

	list, err := store.ListBundles(ctx)
	if err != nil || len(list) < 2 || list[0].Slug != "alpha-fitout" {
		t.Fatalf("ListBundles unexpected: list=%+v err=%v", list, err)
	}

	if deleted, err := store.ResetTenantOverlay(ctx, tk.Org.ID, "space-1", "beta-fitout"); err != nil || deleted {
		t.Fatalf("ResetTenantOverlay without existing overlay: deleted=%v err=%v", deleted, err)
	}
	if _, err := store.PutTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID: tk.Org.ID, FitoutSlug: "beta-fitout", Patch: map[string]any{"x": make(chan int)},
	}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("PutTenantOverlay invalid patch: got %v", err)
	}
	if _, err := store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID: tk.Org.ID, FitoutSlug: "beta-fitout", Patch: map[string]any{"x": make(chan int)},
	}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("PatchTenantOverlay invalid patch: got %v", err)
	}
	if _, err := store.GetEffectiveConfig(ctx, tk.Org.ID, "", "beta-fitout", map[string]any{"x": make(chan int)}); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("GetEffectiveConfig invalid hostBase: got %v", err)
	}

	// Patch with scalar -> map and empty incoming patch transitions.
	if _, err := store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID: tk.Org.ID, SpaceID: "space-1", FitoutSlug: "beta-fitout",
		Patch: map[string]any{"mode": "custom", "nested": "scalar-now"},
	}); err != nil {
		t.Fatalf("PatchTenantOverlay step1: %v", err)
	}
	if _, err := store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID: tk.Org.ID, SpaceID: "space-1", FitoutSlug: "beta-fitout",
		Patch: map[string]any{"nested": map[string]any{"b": "2"}},
	}); err != nil {
		t.Fatalf("PatchTenantOverlay step2: %v", err)
	}
	ov, err := store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID: tk.Org.ID, SpaceID: "space-1", FitoutSlug: "beta-fitout",
		Patch: map[string]any{},
	})
	if err != nil {
		t.Fatalf("PatchTenantOverlay empty incoming: %v", err)
	}
	if ov.Patch["mode"] != "custom" || ov.Patch["nested"].(map[string]any)["b"] != "2" {
		t.Fatalf("unexpected merged overlay patch: %#v", ov.Patch)
	}
}

func TestProvisionAppSchemaCredentialsKernelIsolationPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// 0. Fail-closed validation of BuildScopedDatabaseURL & ProvisionAppSchemaCredentials.
	for _, badDSN := range []string{"", "not-a-dsn", "mysql://localhost:3306/fdbase", "postgres:///fdbase"} {
		if _, err := overlay.BuildScopedDatabaseURL(badDSN, "role_app_secure_fitout", "deadbeef"); !errors.Is(err, overlay.ErrInvalidInput) {
			t.Fatalf("BuildScopedDatabaseURL(%q): expected ErrInvalidInput, got %v", badDSN, err)
		}
		if _, err := overlay.ProvisionAppSchemaCredentials(ctx, tk.Pool, badDSN, "secure-fitout"); !errors.Is(err, overlay.ErrInvalidInput) {
			t.Fatalf("ProvisionAppSchemaCredentials(%q): expected ErrInvalidInput, got %v", badDSN, err)
		}
	}

	// 1. Provision kernel-enforced LOGIN credentials for app_secure_fitout.
	creds, err := overlay.ProvisionAppSchemaCredentials(ctx, tk.Pool, tk.DSN, "secure-fitout")
	if err != nil {
		t.Fatalf("ProvisionAppSchemaCredentials: %v", err)
	}
	if creds.SchemaName != "app_secure_fitout" || creds.RoleName != "role_app_secure_fitout" || creds.SearchPath != "app_secure_fitout" {
		t.Fatalf("unexpected creds metadata: %+v", creds)
	}
	if creds.ConnectionLimit != overlay.DefaultAppSchemaConnectionLimit || creds.RotatedAt.IsZero() {
		t.Fatalf("unexpected connection limit or rotated_at: limit=%d rotated_at=%v", creds.ConnectionLimit, creds.RotatedAt)
	}
	if creds.ScopedDatabaseURL == "" || creds.ScopedDatabaseURL == tk.DSN {
		t.Fatalf("expected distinct non-empty scoped_database_url")
	}
	parsedBase, err := url.Parse(tk.DSN)
	if err != nil {
		t.Fatalf("parse tk.DSN: %v", err)
	}
	parsedScoped, err := url.Parse(creds.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("parse ScopedDatabaseURL: %v", err)
	}
	if parsedScoped.Host != parsedBase.Host || parsedScoped.Path != parsedBase.Path || parsedScoped.RawQuery != parsedBase.RawQuery {
		t.Fatalf("scoped DSN altered host/path/query: got %s%s?%s want %s%s?%s",
			parsedScoped.Host, parsedScoped.Path, parsedScoped.RawQuery,
			parsedBase.Host, parsedBase.Path, parsedBase.RawQuery)
	}
	if parsedScoped.User == nil || parsedScoped.User.Username() != "role_app_secure_fitout" {
		t.Fatalf("expected scoped DSN user role_app_secure_fitout, got %v", parsedScoped.User)
	}
	if parsedBase.User != nil {
		if ownerPass, hasPass := parsedBase.User.Password(); hasPass && ownerPass != "" {
			if strings.Contains(creds.ScopedDatabaseURL, ownerPass) {
				t.Fatalf("SECURITY VIOLATION: scoped DSN leaked owner password")
			}
		}
	}

	var ownerUser string
	if err := tk.Pool.QueryRow(ctx, `SELECT current_user`).Scan(&ownerUser); err != nil {
		t.Fatalf("query owner current_user: %v", err)
	}

	// 2. Open a brand new real pgxpool directly as role_app_secure_fitout.
	scopedPool, err := pgxpool.New(ctx, creds.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("pgxpool.New(ScopedDatabaseURL): %v", err)
	}
	defer scopedPool.Close()

	// 3. Verify current_user == role_app_secure_fitout.
	var currentUser string
	if err := scopedPool.QueryRow(ctx, `SELECT current_user`).Scan(&currentUser); err != nil {
		t.Fatalf("scopedPool SELECT current_user: %v", err)
	}
	if currentUser != "role_app_secure_fitout" {
		t.Fatalf("expected current_user=role_app_secure_fitout, got %q", currentUser)
	}

	// 4. Verify CREATE TABLE / INSERT / SELECT work WITHOUT calling SET LOCAL ROLE.
	if _, err := scopedPool.Exec(ctx, `CREATE TABLE items (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL)`); err != nil {
		t.Fatalf("CREATE TABLE items as scoped role failed: %v", err)
	}
	if _, err := scopedPool.Exec(ctx, `INSERT INTO items (name) VALUES ('kernel-isolated-row')`); err != nil {
		t.Fatalf("INSERT INTO items as scoped role failed: %v", err)
	}
	var gotName string
	if err := scopedPool.QueryRow(ctx, `SELECT name FROM items LIMIT 1`).Scan(&gotName); err != nil || gotName != "kernel-isolated-row" {
		t.Fatalf("SELECT FROM items failed: name=%q err=%v", gotName, err)
	}

	// 5. Adversarial escape attempts MUST ALL FAIL at the PostgreSQL kernel level.
	conn, err := scopedPool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire scoped conn: %v", err)
	}
	if _, err := conn.Exec(ctx, `RESET ROLE`); err != nil {
		conn.Release()
		t.Fatalf("RESET ROLE failed unexpectedly: %v", err)
	}
	var afterResetUser string
	if err := conn.QueryRow(ctx, `SELECT current_user`).Scan(&afterResetUser); err != nil {
		conn.Release()
		t.Fatalf("SELECT current_user after RESET ROLE: %v", err)
	}
	conn.Release()
	if afterResetUser != "role_app_secure_fitout" {
		t.Fatalf("SECURITY VIOLATION: RESET ROLE escaped to %q", afterResetUser)
	}

	for _, targetRole := range []string{ownerUser, "fdbase"} {
		if targetRole == "" || targetRole == "role_app_secure_fitout" {
			continue
		}
		if _, err := scopedPool.Exec(ctx, "SET ROLE "+pgx.Identifier{targetRole}.Sanitize()); err == nil {
			t.Fatalf("SECURITY VIOLATION: SET ROLE %s succeeded for role_app_secure_fitout", targetRole)
		}
	}

	for _, forbiddenSQL := range []string{
		`SELECT count(*) FROM public.users`,
		`SELECT count(*) FROM public.audit_logs`,
		`SELECT count(*) FROM public.fitout_bundles`,
		`CREATE TABLE public.pwned (id INT)`,
	} {
		if _, err := scopedPool.Exec(ctx, forbiddenSQL); err == nil {
			t.Fatalf("SECURITY VIOLATION: %q succeeded for role_app_secure_fitout", forbiddenSQL)
		}
	}

	// 6. Credential rotation: old DSN MUST fail Ping, new DSN MUST connect & preserve data.
	scopedPool.Close()
	creds2, err := tk.OverlayStore.ProvisionSchemaCredentials(ctx, tk.DSN, "secure-fitout")
	if err != nil {
		t.Fatalf("ProvisionSchemaCredentials rotation: %v", err)
	}
	if creds2.ScopedDatabaseURL == creds.ScopedDatabaseURL {
		t.Fatalf("expected rotated ScopedDatabaseURL to differ from previous credential")
	}

	oldPool, err := pgxpool.New(ctx, creds.ScopedDatabaseURL)
	if err == nil {
		defer oldPool.Close()
		if pingErr := oldPool.Ping(ctx); pingErr == nil {
			t.Fatalf("SECURITY VIOLATION: old rotated ScopedDatabaseURL still authenticated")
		}
	}

	newPool, err := pgxpool.New(ctx, creds2.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("pgxpool.New(rotated ScopedDatabaseURL): %v", err)
	}
	defer newPool.Close()
	if err := newPool.Ping(ctx); err != nil {
		t.Fatalf("ping rotated ScopedDatabaseURL: %v", err)
	}
	var persistedName string
	if err := newPool.QueryRow(ctx, `SELECT name FROM app_secure_fitout.items LIMIT 1`).Scan(&persistedName); err != nil || persistedName != "kernel-isolated-row" {
		t.Fatalf("rotated credential failed to read existing row: name=%q err=%v", persistedName, err)
	}
}
