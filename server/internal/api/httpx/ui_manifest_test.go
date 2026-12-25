package httpx

import (
	"context"
	"sync"
	"testing"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestValidateUIEntryURL(t *testing.T) {
	allowed := []string{
		"/apps/quote-calc/",
		"/apps/crm/index.html",
		"/api/v1/ext/my-ext/ui/index.html",
		"/api/v1/ext/ext-demo/view?tab=main",
	}
	for _, u := range allowed {
		if _, ok := ValidateUIEntryURL(u); !ok {
			t.Fatalf("expected ValidateUIEntryURL(%q) to succeed", u)
		}
	}

	blocked := []string{
		"javascript:alert(1)",
		"JAVASCRIPT:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"blob:https://example.com/1234",
		"vbscript:msgbox(1)",
		"file:///etc/passwd",
		"//evil.example.com/pwn.html",
		"/apps/../etc/passwd",
		"/apps/%2e%2e/secret",
		"/ext/unallowlisted/index.html",
		"http://evil.example.com/app/",
		"https://evil.example.com/app/",
		"/apps/ok\nEvil",
	}
	for _, u := range blocked {
		if _, ok := ValidateUIEntryURL(u); ok {
			t.Fatalf("expected ValidateUIEntryURL(%q) to reject unsafe URL", u)
		}
	}

	if _, ok := ValidateUIEntryURL("https://plugins.corp.example/crm/index.html", "https://plugins.corp.example"); !ok {
		t.Fatalf("expected allowlisted HTTPS origin to succeed")
	}
	if _, ok := ValidateUIEntryURL("https://evil.example/crm/index.html", "https://plugins.corp.example"); ok {
		t.Fatalf("expected non-allowlisted HTTPS origin to be rejected")
	}
}

type fakeUnsafeUIPlugin struct {
	slug  string
	slots []extsdk.UISlotContribution
}

func (p *fakeUnsafeUIPlugin) Manifest() extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + p.slug,
		Slug:          p.slug,
		Version:       "2.0.0",
		Name:          map[string]string{"en": p.slug},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
	}
}

func (p *fakeUnsafeUIPlugin) Apply(s *extruntime.Scope) error {
	for _, slot := range p.slots {
		s.RegisterUISlot(slot)
	}
	return nil
}

func TestBuildUIManifest_RejectsUnsafeEntryURL(t *testing.T) {
	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	err := c.Register(&fakeUnsafeUIPlugin{
		slug: "ext-test-ui",
		slots: []extsdk.UISlotContribution{
			{
				ID:    "slot-safe",
				Slot:  "view.route",
				Title: map[string]string{"en": "Safe App"},
				Entry: "/apps/safe-app/index.html",
				Props: map[string]any{"nav_key": "safe_app", "render_tier": "l2_iframe"},
			},
			{
				ID:    "slot-xss",
				Slot:  "view.route",
				Title: map[string]string{"en": "XSS App"},
				Entry: "javascript:alert(document.cookie)",
				Props: map[string]any{"nav_key": "xss_app", "render_tier": "l2_iframe"},
			},
			{
				ID:    "slot-data",
				Slot:  "view.route",
				Title: map[string]string{"en": "Data App"},
				Entry: "data:text/html,<script>alert(1)</script>",
				Props: map[string]any{"nav_key": "data_app", "render_tier": "l2_iframe"},
			},
			{
				ID:    "slot-external",
				Slot:  "view.route",
				Title: map[string]string{"en": "External App"},
				Entry: "https://attacker.example/exploit.html",
				Props: map[string]any{"nav_key": "ext_app", "render_tier": "l2_iframe"},
			},
		},
	})
	if err != nil {
		t.Fatalf("register plugin: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-test-ui"); err != nil {
		t.Fatalf("activate plugin: %v", err)
	}

	manifest := BuildUIManifest(ctx, UIManifestOptions{
		Profile:   "enterprise",
		Container: c,
		Principal: extsdk.Principal{Role: "owner", Scopes: []string{"*"}},
	})

	if len(manifest.Slots) != 1 {
		t.Fatalf("expected only 1 safe slot in manifest, got %d: %+v", len(manifest.Slots), manifest.Slots)
	}
	if manifest.Slots[0].ID != "slot-safe" || manifest.Slots[0].EntryURL != "/apps/safe-app/index.html" {
		t.Fatalf("unexpected surviving slot: %+v", manifest.Slots[0])
	}
}

func TestBuildUIManifest_MobilePluginContractDerivationAndSecurity(t *testing.T) {
	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	err := c.Register(&fakeUnsafeUIPlugin{
		slug: "ext-pm",
		slots: []extsdk.UISlotContribution{
			{
				ID:    "pm-drawer-iframe-inferred",
				Slot:  extsdk.UISlotResourceDrawer,
				Title: map[string]string{"en": "Work Item Detail", "zh-CN": "任务详情"},
				Entry: "/apps/ext-pm/index.html",
				Props: map[string]any{
					"render_mode":      "iframe",
					"platforms":        []string{"web", "desktop"},
					"mobile_fallback":  "summary_card",
					"tone_ir_endpoint": "/api/v1/ext/routes/ext-pm/mobile/summary",
				},
			},
			{
				ID:    "pm-apps-entry-inferred",
				Slot:  extsdk.UISlotViewRoute,
				Title: map[string]string{"en": "Apps Route"},
				Entry: "/apps/ext-pm/board.html",
				Props: map[string]any{
					"mobile_fallback": "link",
				},
			},
			{
				ID:    "pm-l1-milestones",
				Slot:  extsdk.UISlotViewRoute,
				Title: map[string]string{"en": "Milestones"},
				Props: map[string]any{
					"tone_ir_endpoint": "/api/v1/ext/routes/ext-pm/mobile/milestones",
				},
			},
			{
				ID:    "pm-cross-plugin-endpoint",
				Slot:  extsdk.UISlotViewRoute,
				Title: map[string]string{"en": "Cross Plugin Attempt"},
				Entry: "/apps/ext-pm/index.html",
				Props: map[string]any{
					"render_tier":      "l2_iframe",
					"mobile_fallback":  "summary_card",
					"tone_ir_endpoint": "/api/v1/ext/routes/workspace-calendar/mobile/summary",
				},
			},
			{
				ID:    "pm-ssrf-endpoint",
				Slot:  extsdk.UISlotViewRoute,
				Title: map[string]string{"en": "SSRF Attempt"},
				Props: map[string]any{
					"render_tier":      "l1_block",
					"tone_ir_endpoint": "https://169.254.169.254/latest/meta-data",
					"mobile_fallback":  "webview",
				},
			},
			{
				ID:    "pm-traversal-endpoint",
				Slot:  extsdk.UISlotViewRoute,
				Title: map[string]string{"en": "Traversal Attempt"},
				Props: map[string]any{
					"render_tier":      "l1_block",
					"tone_ir_endpoint": "/api/v1/ext/routes/ext-pm/../secret/summary",
					"mobile_fallback":  map[string]any{"mode": "eval"},
				},
			},
			{
				ID:    "pm-proto-relative-and-ctrl",
				Slot:  extsdk.UISlotViewRoute,
				Title: map[string]string{"en": "Proto Relative"},
				Props: map[string]any{
					"render_tier":      "l1_block",
					"tone_ir_endpoint": "//evil.example/api/v1/ext/routes/ext-pm/mobile/summary",
					"mobile_fallback":  "hidden",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("register ext-pm plugin: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-pm"); err != nil {
		t.Fatalf("activate ext-pm plugin: %v", err)
	}

	opts := UIManifestOptions{
		Profile:   "enterprise",
		Container: c,
		Principal: extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	}

	// Verify concurrent BuildUIManifest calls are race-free and produce identical deterministic ETags.
	var wg sync.WaitGroup
	manifests := make([]UIManifestPayload, 6)
	for i := range manifests {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			manifests[idx] = BuildUIManifest(ctx, opts)
		}(i)
	}
	wg.Wait()
	for i := 1; i < len(manifests); i++ {
		if manifests[i].ETag != manifests[0].ETag {
			t.Fatalf("non-deterministic ETag across concurrent builds: %q vs %q", manifests[0].ETag, manifests[i].ETag)
		}
	}

	byID := make(map[string]UIManifestSlotContribution, len(manifests[0].Slots))
	for _, s := range manifests[0].Slots {
		byID[s.ID] = s
	}

	// 1. render_mode=="iframe" without explicit render_tier -> derived l2_iframe + preserved entry_url + valid tone_ir_endpoint.
	drawer := byID["pm-drawer-iframe-inferred"]
	if drawer.RenderTier != extsdk.RenderTierL2Iframe {
		t.Fatalf("pm-drawer-iframe-inferred RenderTier = %q, want l2_iframe", drawer.RenderTier)
	}
	if drawer.EntryURL != "/apps/ext-pm/index.html" {
		t.Fatalf("pm-drawer-iframe-inferred EntryURL = %q, want /apps/ext-pm/index.html", drawer.EntryURL)
	}
	if drawer.ToneIREndpoint != "/api/v1/ext/routes/ext-pm/mobile/summary" {
		t.Fatalf("pm-drawer-iframe-inferred ToneIREndpoint = %q", drawer.ToneIREndpoint)
	}
	if drawer.Meta["render_tier"] != extsdk.RenderTierL2Iframe || drawer.Meta["mobile_fallback"] != "summary_card" || drawer.Meta["tone_ir_endpoint"] != "/api/v1/ext/routes/ext-pm/mobile/summary" {
		t.Fatalf("unexpected drawer meta: %+v", drawer.Meta)
	}

	// 2. /apps/... entry without render_tier or render_mode -> derived l2_iframe + bidirectional render_mode="iframe".
	appsSlot := byID["pm-apps-entry-inferred"]
	if appsSlot.RenderTier != extsdk.RenderTierL2Iframe || appsSlot.EntryURL != "/apps/ext-pm/board.html" {
		t.Fatalf("pm-apps-entry-inferred = %+v", appsSlot)
	}
	if appsSlot.Meta["render_mode"] != extsdk.PreviewRenderModeIframe || appsSlot.Meta["mobile_fallback"] != "link" {
		t.Fatalf("pm-apps-entry-inferred meta = %+v", appsSlot.Meta)
	}

	// 3. Valid tone_ir_endpoint without explicit render_tier -> derived l1_block.
	milestones := byID["pm-l1-milestones"]
	if milestones.RenderTier != extsdk.RenderTierL1Block || milestones.ToneIREndpoint != "/api/v1/ext/routes/ext-pm/mobile/milestones" {
		t.Fatalf("pm-l1-milestones = %+v", milestones)
	}

	// 4. Cross-plugin / SSRF / traversal / protocol-relative tone_ir_endpoint MUST be stripped fail-closed.
	for _, id := range []string{"pm-cross-plugin-endpoint", "pm-ssrf-endpoint", "pm-traversal-endpoint", "pm-proto-relative-and-ctrl"} {
		s := byID[id]
		if s.ToneIREndpoint != "" {
			t.Fatalf("SECURITY: %s leaked unsafe ToneIREndpoint %q", id, s.ToneIREndpoint)
		}
		if _, exists := s.Meta["tone_ir_endpoint"]; exists {
			t.Fatalf("SECURITY: %s leaked unsafe meta.tone_ir_endpoint: %+v", id, s.Meta)
		}
	}

	// 5. Invalid mobile_fallback values ("webview", {"mode":"eval"}) MUST be stripped fail-closed, while "hidden" is preserved.
	if _, exists := byID["pm-ssrf-endpoint"].Meta["mobile_fallback"]; exists {
		t.Fatalf("SECURITY: invalid mobile_fallback 'webview' was not stripped: %+v", byID["pm-ssrf-endpoint"].Meta)
	}
	if _, exists := byID["pm-traversal-endpoint"].Meta["mobile_fallback"]; exists {
		t.Fatalf("SECURITY: invalid mobile_fallback {mode:eval} was not stripped: %+v", byID["pm-traversal-endpoint"].Meta)
	}
	if byID["pm-proto-relative-and-ctrl"].Meta["mobile_fallback"] != "hidden" {
		t.Fatalf("expected valid mobile_fallback 'hidden' preserved, got %+v", byID["pm-proto-relative-and-ctrl"].Meta)
	}
	// Bidirectional: explicit l2_iframe without render_mode gets meta.render_mode = "iframe".
	if byID["pm-cross-plugin-endpoint"].Meta["render_mode"] != extsdk.PreviewRenderModeIframe {
		t.Fatalf("expected bidirectional render_mode=iframe for l2_iframe slot, got %+v", byID["pm-cross-plugin-endpoint"].Meta)
	}
}
