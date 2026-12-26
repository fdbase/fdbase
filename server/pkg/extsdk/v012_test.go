package extsdk_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestManifestV2_V012_PublicRoutesResourcesEffectiveScopes(t *testing.T) {
	raw := `{
		"schemaVersion": "fdbase.ext/v2",
		"id": "fdbase.ext-external-portal",
		"slug": "ext-external-portal",
		"version": "0.12.0",
		"name": {"en": "External Portal", "zh-CN": "外部客户门户"},
		"license": "Apache-2.0",
		"runtime": {"tier": "sidecar", "transport": "unix_socket", "healthcheck": "/healthz"},
		"provides": ["ext:ext-external-portal"],
		"declaredScopes": ["cas:write", "portal:guest"],
		"permissions": {
			"requiredRole": "member",
			"scopes": ["cas:write", "kb:read"],
			"egressDomains": ["api.example.com"]
		},
		"publicRoutes": ["/portal", "/api/disputes", "/api/signoff"],
		"resources": {
			"cpuMillis": 500,
			"memoryMiB": 64,
			"maxPids": 32,
			"idleTimeoutSec": 300
		}
	}`
	m, err := extsdk.ParseManifestV2([]byte(raw))
	if err != nil {
		t.Fatalf("ParseManifestV2 failed: %v", err)
	}
	scopes := m.EffectiveScopes()
	wantScopes := []string{"cas:write", "kb:read", "portal:guest"}
	if strings.Join(scopes, ",") != strings.Join(wantScopes, ",") {
		t.Fatalf("EffectiveScopes() = %v, want %v", scopes, wantScopes)
	}
	if len(m.PublicRoutes) != 3 || m.Resources == nil || m.Resources.MemoryMiB != 64 {
		t.Fatalf("unexpected v0.12 fields: publicRoutes=%v resources=%+v", m.PublicRoutes, m.Resources)
	}

	// Reject bad publicRoutes and out-of-range resources.
	badManifest := *m
	badManifest.PublicRoutes = []string{"/portal/../admin"}
	if err := badManifest.Validate(); err == nil {
		t.Fatal("expected traversal publicRoute to fail validation")
	}
	badManifest = *m
	badManifest.PublicRoutes = []string{"relative/path"}
	if err := badManifest.Validate(); err == nil {
		t.Fatal("expected non-leading-slash publicRoute to fail validation")
	}
	badManifest = *m
	badManifest.Resources = &extsdk.ResourceQuotaSpec{MemoryMiB: -1}
	if err := badManifest.Validate(); err == nil {
		t.Fatal("expected negative memoryMiB to fail validation")
	}
}

func TestToneIRV2_DataQueryAndActionSubmit(t *testing.T) {
	doc := map[string]any{
		"schema_version": extsdk.ToneBlocksSchemaVersionV2,
		"root": map[string]any{
			"type": "AppPage",
			"children": []any{
				map[string]any{
					"type": "DataGridBlock",
					"data_query": map[string]any{
						"source":          "ontology://pm/work_item",
						"method":          "GET",
						"field_keys":      []any{"fld_title", "fld_status"},
						"refresh_seconds": 30,
					},
				},
				map[string]any{
					"type": "FormBlock",
					"action_submit": map[string]any{
						"target":          "action://pm/approve_item",
						"method":          "POST",
						"payload_fields":  []any{"fld_comment"},
						"confirm_message": "Confirm approval?",
						"requires_hitl":   true,
					},
				},
				map[string]any{
					"type": "MetricStrip",
					"data_query": map[string]any{
						"source": "/api/v1/ext/routes/ext-ceo-cockpit/kpis",
					},
				},
			},
		},
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal Tone IR v2: %v", err)
	}
	n, err := extsdk.ValidateToneIRDocument(raw)
	if err != nil {
		t.Fatalf("ValidateToneIRDocument v2 failed: %v", err)
	}
	if n != 4 {
		t.Fatalf("expected 4 nodes, got %d", n)
	}

	// Reject external URL in data_query.source
	badDQ := `{"schema_version":"tone.blocks/v2","blocks":[{"type":"DataGridBlock","data_query":{"source":"https://evil.example/data"}}]}`
	if _, err := extsdk.ValidateToneIRDocument([]byte(badDQ)); err == nil {
		t.Fatal("expected external URL in data_query.source to fail")
	}

	// Reject traversal in action_submit.target
	badAS := `{"schema_version":"tone.blocks/v2","blocks":[{"type":"FormBlock","action_submit":{"target":"/api/v1/ext/routes/foo/../../admin"}}]}`
	if _, err := extsdk.ValidateToneIRDocument([]byte(badAS)); err == nil {
		t.Fatal("expected traversal in action_submit.target to fail")
	}

	// Reject non-fld_* key in data_query.field_keys
	badFK := `{"schema_version":"tone.blocks/v2","blocks":[{"type":"DataGridBlock","data_query":{"source":"ontology://pm/work_item","field_keys":["title"]}}]}`
	if _, err := extsdk.ValidateToneIRDocument([]byte(badFK)); err == nil {
		t.Fatal("expected non-fld_* field_key in data_query to fail")
	}
}

func TestUISlotContract_TrustedESMAndToneIRCompact(t *testing.T) {
	if mode, ok := extsdk.ValidateMobileFallbackMode("tone_ir_compact"); !ok || mode != extsdk.MobileFallbackToneIRCompact {
		t.Fatalf("expected tone_ir_compact valid, got %q %v", mode, ok)
	}
	if tier := extsdk.DeriveSlotRenderTier("", "", extsdk.RenderModeTrustedESM, ""); tier != extsdk.RenderTierTrustedESM {
		t.Fatalf("expected trusted_esm tier, got %q", tier)
	}
}

func TestWireV2DataPlaneMethods(t *testing.T) {
	if got := len(extsdk.WireV2EcosystemMethods()); got != 13 {
		t.Fatalf("WireV2EcosystemMethods() must preserve 13 methods, got %d", got)
	}
	if got := len(extsdk.WireV2DataPlaneMethods()); got != 10 {
		t.Fatalf("WireV2DataPlaneMethods() expected 10 methods, got %d", got)
	}
}
