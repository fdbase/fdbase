package overlay_test

import (
	"fmt"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
)

var (
	benchMapSink  map[string]any
	benchKeysSink []string
	benchEffSink  overlay.EffectiveResult
)

func buildRealisticFitoutBase() map[string]any {
	panels := make(map[string]any, 8)
	for i := 0; i < 8; i++ {
		panels[fmt.Sprintf("panel_%d", i)] = map[string]any{
			"enabled": true,
			"order":   float64(i * 10),
			"slot":    "workspace.sidebar",
			"layout": map[string]any{
				"columns":     float64(3),
				"collapsible": true,
				"density":     "comfortable",
			},
			"filters": []any{"active", "priority:high", "owner:me"},
		}
	}
	return map[string]any{
		"locale":   "zh-CN",
		"timezone": "Asia/Shanghai",
		"theme": map[string]any{
			"mode":    "light",
			"density": "comfortable",
			"tokens": map[string]any{
				"brand":  "acme-indigo",
				"radius": "md",
				"font":   "Inter",
			},
		},
		"prompts": map[string]any{
			"system":     "You are the Acme Fit-Out workspace assistant.",
			"greeting":   "Welcome to Acme CRM Fit-Out Workspace.",
			"escalation": "Escalate high-value renewals to the account director.",
			"guardrails": map[string]any{
				"max_tokens":       float64(4096),
				"require_citation": true,
				"forbidden_topics": []any{"competitor_pricing", "unreleased_roadmap"},
			},
		},
		"panels": panels,
		"workflows": map[string]any{
			"renewal_alert": map[string]any{
				"enabled":       true,
				"lead_days":     float64(30),
				"notify_roles":  []any{"owner", "admin"},
				"auto_escalate": false,
			},
			"lead_routing": map[string]any{
				"enabled": true,
				"mode":    "round_robin",
				"weights": map[string]any{
					"enterprise": float64(5),
					"midmarket":  float64(3),
					"smb":        float64(1),
				},
			},
		},
		"fields": []any{"lead_score", "deal_stage", "renewal_risk", "account_tier"},
	}
}

func buildRealisticTenantOverlay() map[string]any {
	panelOverrides := make(map[string]any, 6)
	for i := 0; i < 6; i++ {
		panelOverrides[fmt.Sprintf("panel_%d", i)] = map[string]any{
			"order": float64(100 + i),
			"layout": map[string]any{
				"columns": float64(2),
				"density": "compact",
			},
		}
	}
	return map[string]any{
		"theme": map[string]any{
			"mode": "dark",
			"tokens": map[string]any{
				"brand": "tenant-emerald",
			},
		},
		"prompts": map[string]any{
			"system": "Custom enterprise prompt for Tenant Org A.",
			"guardrails": map[string]any{
				"max_tokens": float64(8192),
			},
		},
		"panels": panelOverrides,
		"workflows": map[string]any{
			"renewal_alert": map[string]any{
				"lead_days":     float64(45),
				"auto_escalate": true,
			},
			"lead_routing": nil,
		},
		"fields": []any{"lead_score", "deal_stage", "custom_arr", "csm_owner"},
	}
}

func BenchmarkMergePatch(b *testing.B) {
	base := buildRealisticFitoutBase()
	patch := buildRealisticTenantOverlay()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchMapSink = overlay.MergePatch(base, patch)
	}
}

func BenchmarkNormalizeJSONMap(b *testing.B) {
	canonical := buildRealisticFitoutBase()

	b.Run("Canonical", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			m, err := overlay.NormalizeJSONMap(canonical)
			if err != nil {
				b.Fatal(err)
			}
			benchMapSink = m
		}
	})

	typed := map[string]any{
		"locale": "en",
		"count":  42,
		"tags":   []string{"a", "b", "c"},
		"nested": map[string]int{"x": 1, "y": 2},
	}
	b.Run("TypedFallback", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			m, err := overlay.NormalizeJSONMap(typed)
			if err != nil {
				b.Fatal(err)
			}
			benchMapSink = m
		}
	})
}

func BenchmarkComputeOverriddenKeys(b *testing.B) {
	tenantOverlay := buildRealisticTenantOverlay()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchKeysSink = overlay.ComputeOverriddenKeys(tenantOverlay)
	}
}

func BenchmarkComposeThreeLayer(b *testing.B) {
	base := buildRealisticFitoutBase()
	fitout := map[string]any{
		"theme": map[string]any{"density": "compact"},
		"prompts": map[string]any{
			"greeting": "Fit-Out v1.1 greeting",
		},
		"v11_panel": map[string]any{"enabled": true},
	}
	tenantOverlay := buildRealisticTenantOverlay()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchEffSink = overlay.ComposeThreeLayer(base, fitout, tenantOverlay)
	}
}
