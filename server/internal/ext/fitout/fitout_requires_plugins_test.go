package fitout

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestParseSpec_RequiresPluginsValidationAndCompat(t *testing.T) {
	// 1. Canonical snake_case requires_plugins parses, deduplicates, and serializes cleanly.
	raw := []byte(`{
		"schema_version": "fdbase.fitout/v1",
		"slug": "project-delivery-starter",
		"version": "1.0.0",
		"name": {"en": "Project Delivery", "zh-CN": "项目交付"},
		"required_capabilities": ["tables", "workflows"],
		"requires_plugins": ["ext-pm", "ext-approval-flow", "ext-pm"]
	}`)
	spec, err := ParseSpec(raw)
	if err != nil {
		t.Fatalf("ParseSpec valid snake_case: %v", err)
	}
	if len(spec.RequiresPlugins) != 2 || spec.RequiresPlugins[0] != "ext-pm" || spec.RequiresPlugins[1] != "ext-approval-flow" {
		t.Fatalf("unexpected RequiresPlugins: %v", spec.RequiresPlugins)
	}
	if len(spec.RequiredCapabilities) != 2 {
		t.Fatalf("expected RequiredCapabilities preserved, got %v", spec.RequiredCapabilities)
	}
	outBytes, err := json.Marshal(spec)
	if err != nil {
		t.Fatalf("marshal spec: %v", err)
	}
	if !strings.Contains(string(outBytes), `"requires_plugins":["ext-pm","ext-approval-flow"]`) {
		t.Fatalf("expected requires_plugins in serialized spec, got %s", string(outBytes))
	}

	// 2. CamelCase requiresPlugins alias is also accepted on parse.
	rawCamel := []byte(`{
		"schema_version": "fdbase.fitout/v1",
		"slug": "project-delivery-starter",
		"version": "1.0.0",
		"name": {"en": "Project Delivery"},
		"requiresPlugins": ["ext-pm"]
	}`)
	specCamel, err := ParseSpec(rawCamel)
	if err != nil {
		t.Fatalf("ParseSpec camelCase: %v", err)
	}
	if len(specCamel.RequiresPlugins) != 1 || specCamel.RequiresPlugins[0] != "ext-pm" {
		t.Fatalf("expected [ext-pm] from camelCase alias, got %v", specCamel.RequiresPlugins)
	}

	// 3. Invalid slug in requires_plugins fails validation with ErrInvalidSpec.
	rawBadSlug := []byte(`{
		"schema_version": "fdbase.fitout/v1",
		"slug": "demo-pack",
		"version": "1.0.0",
		"name": {"en": "Demo"},
		"requires_plugins": ["../evil"]
	}`)
	if _, err := ParseSpec(rawBadSlug); !errors.Is(err, ErrInvalidSpec) {
		t.Fatalf("expected ErrInvalidSpec for bad slug, got %v", err)
	}

	// 4. Self-dependency fails validation with ErrInvalidSpec.
	rawSelf := []byte(`{
		"schema_version": "fdbase.fitout/v1",
		"slug": "demo-pack",
		"version": "1.0.0",
		"name": {"en": "Demo"},
		"requires_plugins": ["demo-pack"]
	}`)
	if _, err := ParseSpec(rawSelf); !errors.Is(err, ErrInvalidSpec) {
		t.Fatalf("expected ErrInvalidSpec for self-dependency, got %v", err)
	}
}

func TestCheckCompatibility_RequiresPluginsAndLegacyCapabilities(t *testing.T) {
	caps := map[string]bool{
		"tables":    true,
		"workflows": true,
	}

	// Missing required plugin fails closed with ErrIncompatibleBundle.
	err := CheckCompatibility("0.9.0", caps, CompatibilityInput{
		RequiresCoreVersion:  ">=0.8.0",
		RequiredCapabilities: []string{"tables"},
		RequiresPlugins:      []string{"ext-pm"},
	})
	if !errors.Is(err, ErrIncompatibleBundle) || !strings.Contains(err.Error(), "ext-pm") {
		t.Fatalf("expected ErrIncompatibleBundle mentioning ext-pm, got %v", err)
	}

	// Satisfied via ActivePlugins passes alongside RequiredCapabilities.
	if err := CheckCompatibility("0.9.0", caps, CompatibilityInput{
		RequiresCoreVersion:  ">=0.8.0",
		RequiredCapabilities: []string{"tables", "workflows"},
		RequiresPlugins:      []string{"ext-pm"},
		ActivePlugins:        map[string]bool{"ext-pm": true},
	}); err != nil {
		t.Fatalf("expected compatibility pass when ActivePlugins provides ext-pm, got %v", err)
	}

	// Satisfied via activeCapabilities also passes (backwards compat with ResolveActiveCapabilities).
	capsWithPlugin := map[string]bool{
		"tables": true,
		"ext-pm": true,
	}
	if err := CheckCompatibility("0.9.0", capsWithPlugin, CompatibilityInput{
		RequiredCapabilities: []string{"tables"},
		RequiresPlugins:      []string{"ext-pm"},
	}); err != nil {
		t.Fatalf("expected compatibility pass when activeCapabilities includes ext-pm, got %v", err)
	}
}
