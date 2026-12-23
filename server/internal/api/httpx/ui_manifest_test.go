package httpx

import (
	"context"
	"testing"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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
