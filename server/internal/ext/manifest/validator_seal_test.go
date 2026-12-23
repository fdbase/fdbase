package manifest

import (
	"reflect"
	"testing"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestValidator_SecretArrayTypes_PrimitiveSecretArrays_TypedSlices_AndStableSort(t *testing.T) {
	// 1. findInvalidSecretFieldType rejects JSON Schema array types containing non-string non-null types.
	badManifest := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "com.test.bad-array-type",
		Slug:          "bad-array-type",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Bad"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		ConfigSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"pin": map[string]any{
					"type":     []any{"integer", "null"},
					"x-secret": true,
				},
			},
		},
	}
	if err := ValidateManifest(badManifest); err == nil {
		t.Fatal("expected ValidateManifest to reject x-secret with array type [integer, null]")
	}

	// Valid nullable string ["string", "null"] must be accepted.
	okManifest := *badManifest
	okManifest.Slug = "ok-nullable-secret"
	okManifest.ID = "com.test.ok-nullable"
	okManifest.ConfigSchema = map[string]any{
		"type": "object",
		"properties": map[string]any{
			"token": map[string]any{
				"type":     []any{"string", "null"},
				"x-secret": true,
			},
		},
	}
	if err := ValidateManifest(&okManifest); err != nil {
		t.Fatalf("expected nullable string x-secret to pass, got %v", err)
	}

	// Non-string item x-secret inside array items must also be rejected.
	badItemManifest := *badManifest
	badItemManifest.Slug = "bad-item-secret"
	badItemManifest.ID = "com.test.bad-item"
	badItemManifest.ConfigSchema = map[string]any{
		"type": "object",
		"properties": map[string]any{
			"pins": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type":     "integer",
					"x-secret": true,
				},
			},
		},
	}
	if err := ValidateManifest(&badItemManifest); err == nil {
		t.Fatal("expected ValidateManifest to reject non-string x-secret in array items")
	}

	// 2. RedactConfig redacts primitive secret arrays, nested slices, and Go typed slices ([]string, []map[string]any).
	schema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"api_keys": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type":     "string",
					"x-secret": true,
				},
			},
			"nested_keys": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "array",
					"items": map[string]any{
						"type":     "string",
						"x-secret": true,
					},
				},
			},
			"accounts": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"name":  map[string]any{"type": "string"},
						"token": map[string]any{"type": "string", "x-secret": true},
					},
				},
			},
			"typed_keys": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type":     "string",
					"x-secret": true,
				},
			},
		},
	}
	origTypedKeys := []string{"sec-1", "sec-2"}
	cfg := map[string]any{
		"api_keys":    []any{"k1", "k2"},
		"nested_keys": []any{[]any{"nk1"}, []any{"nk2"}},
		"accounts": []map[string]any{
			{"name": "a1", "token": "tok-1"},
		},
		"typed_keys": origTypedKeys,
	}
	redacted := RedactConfig(cfg, schema)

	if got := redacted["api_keys"]; !reflect.DeepEqual(got, []any{"[REDACTED]", "[REDACTED]"}) {
		t.Fatalf("primitive secret array not redacted: got %#v", got)
	}
	if got := redacted["nested_keys"]; !reflect.DeepEqual(got, []any{[]any{"[REDACTED]"}, []any{"[REDACTED]"}}) {
		t.Fatalf("nested secret array not redacted: got %#v", got)
	}
	accts, ok := redacted["accounts"].([]map[string]any)
	if !ok || len(accts) != 1 || accts[0]["token"] != "[REDACTED]" || accts[0]["name"] != "a1" {
		t.Fatalf("typed []map[string]any secret not redacted: got %#v", redacted["accounts"])
	}
	tk, ok := redacted["typed_keys"].([]string)
	if !ok || !reflect.DeepEqual(tk, []string{"[REDACTED]", "[REDACTED]"}) {
		t.Fatalf("typed []string secret array not redacted: got %#v", redacted["typed_keys"])
	}
	// Original slice must not be mutated in place.
	if origTypedKeys[0] != "sec-1" {
		t.Fatalf("origTypedKeys mutated in place: %v", origTypedKeys)
	}

	// 3. ExtractSecretFields deterministic stable combinator order (last combinator wins).
	combSchema := map[string]any{
		"allOf": []any{
			map[string]any{"properties": map[string]any{"secret": map[string]any{"type": "string", "title": "First", "x-secret": true}}},
			map[string]any{"properties": map[string]any{"secret": map[string]any{"type": "string", "title": "Second", "x-secret": true}}},
		},
	}
	for i := 0; i < 15; i++ {
		fields := ExtractSecretFields(combSchema)
		if len(fields) != 1 || fields[0].Title != "Second" {
			t.Fatalf("ExtractSecretFields combinator stability broken: %+v", fields)
		}
	}
}
