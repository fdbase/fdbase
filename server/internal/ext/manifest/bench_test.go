package manifest_test

import (
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/manifest"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func sampleBenchmarkManifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "com.example.erp-connector",
		Slug:          "erp-connector",
		Version:       "1.2.3",
		Name:          map[string]string{"en": "ERP Connector", "zh-CN": "ERP 连接器"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:        extsdk.TierSidecar,
			Transport:   extsdk.TransportReverseWS,
			Endpoint:    "wss://erp.example.com/ws",
			Healthcheck: "/healthz",
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation: extsdk.IsolationAppSchema,
			SchemaName:  "app_erp_connector",
		},
		ConfigSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"base_url": map[string]any{"type": "string", "title": "Base URL"},
				"oauth": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"client_id":     map[string]any{"type": "string"},
						"client_secret": map[string]any{"type": "string", "x-secret": true, "title": "Client Secret"},
					},
				},
				"accounts": map[string]any{
					"type": "array",
					"items": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"name":    map[string]any{"type": "string"},
							"api_key": map[string]any{"type": "string", "x-secret": true},
						},
					},
				},
			},
		},
		Contributes: extsdk.Contributes{
			Sources: []extsdk.SourceContribution{
				{Provider: "ext:erp-connector", Kinds: []string{"order", "invoice"}},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{"resource.upserted", "vfs.*"},
			Emits:      []string{"erp.order.synced"},
		},
		Permissions: extsdk.Permissions{
			RequiredRole:  extsdk.RoleMember,
			Scopes:        []string{"erp:read", "space:read"},
			EgressDomains: []string{"api.erp.example.com"},
		},
	}
}

func BenchmarkValidateManifest(b *testing.B) {
	m := sampleBenchmarkManifest()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := manifest.ValidateManifest(m); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkExtractSecretFields(b *testing.B) {
	schema := sampleBenchmarkManifest().ConfigSchema
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		fields := manifest.ExtractSecretFields(schema)
		if len(fields) != 2 {
			b.Fatalf("expected 2 secret fields, got %d", len(fields))
		}
	}
}

func BenchmarkRedactConfig(b *testing.B) {
	schema := sampleBenchmarkManifest().ConfigSchema
	cfg := map[string]any{
		"base_url": "https://erp.example.com",
		"oauth": map[string]any{
			"client_id":     "cid-1",
			"client_secret": "super-secret-value",
		},
		"accounts": []any{
			map[string]any{"name": "primary", "api_key": "sk-secret-1"},
			map[string]any{"name": "backup", "api_key": "sk-secret-2"},
		},
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		redacted := manifest.RedactConfig(cfg, schema)
		if redacted["base_url"] != "https://erp.example.com" {
			b.Fatal("unexpected base_url")
		}
	}
}

func TestValidatorOptimizedEdgePaths(t *testing.T) {
	// Nested non-string x-secret in items and combinators.
	m1 := sampleBenchmarkManifest()
	m1.ConfigSchema = map[string]any{
		"type": "object",
		"properties": map[string]any{
			"bad_non_map": "ignored",
			"items_list": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"token_num": map[string]any{"type": "integer", "x-secret": true},
					},
				},
			},
		},
	}
	if err := manifest.ValidateManifest(m1); err == nil {
		t.Fatal("expected error for non-string x-secret inside array items")
	}

	m2 := sampleBenchmarkManifest()
	m2.ConfigSchema = map[string]any{
		"allOf": []any{
			map[string]any{
				"type": "object",
				"properties": map[string]any{
					"nested": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"sec": map[string]any{"type": "boolean", "x-secret": true},
						},
					},
				},
			},
		},
	}
	if err := manifest.ValidateManifest(m2); err == nil {
		t.Fatal("expected error for non-string x-secret inside allOf")
	}

	// Root items schema with non-string secret.
	m3 := sampleBenchmarkManifest()
	m3.ConfigSchema = map[string]any{
		"items": map[string]any{
			"items": map[string]any{
				"properties": map[string]any{
					"k": map[string]any{"type": "number", "x-secret": true},
				},
			},
		},
	}
	if err := manifest.ValidateManifest(m3); err == nil {
		t.Fatal("expected error for nested root items secret")
	}

	// Deduplication in ExtractSecretFields across combinators.
	dupSchema := map[string]any{
		"properties": map[string]any{
			"api_key": map[string]any{"type": "string", "x-secret": true, "title": "First"},
		},
		"anyOf": []any{
			map[string]any{
				"properties": map[string]any{
					"api_key": map[string]any{"type": "string", "x-secret": true, "title": "Second"},
				},
			},
		},
	}
	fields := manifest.ExtractSecretFields(dupSchema)
	if len(fields) != 1 || fields[0].Path != "api_key" {
		t.Fatalf("expected 1 deduplicated secret field, got %+v", fields)
	}

	// matchesAppSchemaName mismatch (same length, different char).
	mBadSchema := sampleBenchmarkManifest()
	mBadSchema.Storage.SchemaName = "app_erp_connectox"
	if err := manifest.ValidateManifest(mBadSchema); err == nil {
		t.Fatal("expected schemaName mismatch error")
	}
}
