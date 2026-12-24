package extensions_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func TestFitoutOverlayHTTPAPI_LifecycleAndRBAC(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	member := tk.CreateUser(t, "fitoutmember", "fitoutmember@testkernel.local", "MemberPass!2026", "member")

	// 1. Unauthenticated request blocked (401).
	resp, _ := tk.DoRequest(t, http.MethodGet, "/api/v1/extensions/fitouts", nil, "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauthenticated, got %d", resp.StatusCode)
	}

	// 2. Non-admin member cannot list or install bundles (403).
	resp, _ = tk.AuthRequest(t, member, http.MethodGet, "/api/v1/extensions/fitouts", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for member bundle list, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, member, http.MethodPut, "/api/v1/extensions/fitouts/acme-fitout", map[string]any{
		"version": "v1.0",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for member bundle install, got %d", resp.StatusCode)
	}

	// 3. Owner installs Fit-Out v1.0 with schema provisioning.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/extensions/fitouts/acme-fitout", map[string]any{
		"version":          "v1.0",
		"display_name":     "Acme Fit-Out",
		"provision_schema": true,
		"base_defaults":    map[string]any{"locale": "en"},
		"bundle_config": map[string]any{
			"theme":  map[string]any{"accent": "#0044aa"},
			"prompt": "Acme v1.0 prompt",
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT fitout v1.0 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var bundle overlay.FitoutBundle
	if err := json.Unmarshal(raw, &bundle); err != nil {
		t.Fatalf("decode bundle: %v", err)
	}
	if bundle.SchemaName != "app_acme_fitout" || bundle.Version != "v1.0" {
		t.Fatalf("unexpected bundle: %+v", bundle)
	}

	// 4. Owner applies Tenant Overlay via PUT + PATCH.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/extensions/fitouts/acme-fitout/overlay", map[string]any{
		"patch": map[string]any{
			"prompt": "Org Custom Prompt",
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT overlay expected 200, got %d: %s", resp.StatusCode, raw)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/extensions/fitouts/acme-fitout/overlay", map[string]any{
		"patch": map[string]any{
			"theme": map[string]any{"accent": "#ff4400"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH overlay expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 5. Upgrade Fit-Out v1.0 -> v1.1.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/extensions/fitouts/acme-fitout", map[string]any{
		"version":       "v1.1",
		"display_name":  "Acme Fit-Out v1.1",
		"base_defaults": map[string]any{"locale": "en"},
		"bundle_config": map[string]any{
			"theme":       map[string]any{"accent": "#0066cc"},
			"prompt":      "Acme v1.1 prompt",
			"new_v11_key": "available-in-v1.1",
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT fitout v1.1 expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Verify PUT routed through LifecycleStore and recorded immutable fitout_releases audit revisions (rev 2, rev 1).
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/fitouts/acme-fitout/releases", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET releases after PUT upgrades expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var putRels struct {
		Items []struct {
			Revision int    `json:"revision"`
			Version  string `json:"version"`
		} `json:"items"`
	}
	if err := json.Unmarshal(raw, &putRels); err != nil {
		t.Fatalf("decode releases: %v", err)
	}
	if len(putRels.Items) != 2 || putRels.Items[0].Revision != 2 || putRels.Items[0].Version != "v1.1" || putRels.Items[1].Revision != 1 || putRels.Items[1].Version != "v1.0" {
		t.Fatalf("expected PUT to record immutable fitout_releases ledger (v1.0 -> v1.1), got %+v", putRels.Items)
	}

	// 6. Member can read effective config: sees v1.1 new key + preserved Org overlay!
	resp, raw = tk.AuthRequest(t, member, http.MethodGet, "/api/v1/extensions/fitouts/acme-fitout/effective", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET effective expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var eff overlay.EffectiveConfig
	if err := json.Unmarshal(raw, &eff); err != nil {
		t.Fatalf("decode effective: %v", err)
	}
	if eff.Version != "v1.1" || !eff.OverlayActive {
		t.Fatalf("expected v1.1 + overlay active, got %+v", eff)
	}
	if eff.Effective["prompt"] != "Org Custom Prompt" || eff.Effective["new_v11_key"] != "available-in-v1.1" {
		t.Fatalf("unexpected effective config after v1.1 upgrade: %#v", eff.Effective)
	}

	// 7. 1-click reset via DELETE .../overlay reverts to v1.1 defaults.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/extensions/fitouts/acme-fitout/overlay", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE overlay expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var resetOut struct {
		Reset     bool                    `json:"reset"`
		Effective overlay.EffectiveConfig `json:"effective"`
	}
	if err := json.Unmarshal(raw, &resetOut); err != nil {
		t.Fatalf("decode reset response: %v", err)
	}
	if !resetOut.Reset || resetOut.Effective.OverlayActive {
		t.Fatalf("expected reset=true, overlay_active=false, got %+v", resetOut)
	}
	if resetOut.Effective.Effective["prompt"] != "Acme v1.1 prompt" {
		t.Fatalf("expected prompt reverted to v1.1 default, got %#v", resetOut.Effective.Effective)
	}

	// 8. Space-scoped effective config enforces Space ACL (member without access to private space gets 403).
	privSpace := tk.CreateSpace(t, "private-fitout-space", "Private Fit-Out Space")
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut,
		"/api/v1/extensions/fitouts/acme-fitout/overlay?space_id="+privSpace.ID,
		map[string]any{"patch": map[string]any{"prompt": "Private Space Prompt"}},
	)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT space-scoped overlay expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Member without read permission on privSpace MUST get 403 Forbidden.
	resp, raw = tk.AuthRequest(t, member, http.MethodGet,
		"/api/v1/extensions/fitouts/acme-fitout/effective?space_id="+privSpace.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden for unauthorized member on private space effective config, got %d: %s", resp.StatusCode, raw)
	}

	// Owner (with access) succeeds and sees space-scoped overlay.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet,
		"/api/v1/extensions/fitouts/acme-fitout/effective?space_id="+privSpace.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner GET space-scoped effective expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var spaceEff overlay.EffectiveConfig
	if err := json.Unmarshal(raw, &spaceEff); err != nil {
		t.Fatalf("decode space effective: %v", err)
	}
	if spaceEff.Effective["prompt"] != "Private Space Prompt" {
		t.Fatalf("expected private space overlay prompt, got %#v", spaceEff.Effective)
	}
}
