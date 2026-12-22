package manifest

import (
	"fmt"
	"sort"
	"strings"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// SecretField describes a configuration schema property annotated with "x-secret": true.
type SecretField struct {
	Path  string `json:"path"`  // Dot-separated property path, e.g. "oauth.client_secret"
	Key   string `json:"key"`   // Leaf property name, e.g. "client_secret"
	Type  string `json:"type"`  // JSON Schema type, e.g. "string"
	Title string `json:"title"` // Optional human-readable label
}

// ValidateBytes parses and validates an fdbase-extension.json payload with both
// SDK contract checks and microkernel server-side guardrails.
func ValidateBytes(data []byte) (*extsdk.Manifest, error) {
	m, err := extsdk.ParseManifest(data)
	if err != nil {
		return nil, err
	}
	if err := ValidateManifest(m); err != nil {
		return nil, err
	}
	return m, nil
}

// ValidateManifest enforces microkernel-level manifest invariants on top of extsdk.Manifest.Validate.
func ValidateManifest(m *extsdk.Manifest) error {
	if err := m.Validate(); err != nil {
		return err
	}

	// Ensure x-secret fields use string schema type so the kernel can encrypt them as enc:v1:<kid>:...
	for _, sf := range ExtractSecretFields(m.ConfigSchema) {
		if sf.Type != "" && sf.Type != "string" {
			return fmt.Errorf("configSchema secret field %q must have type \"string\", got %q", sf.Path, sf.Type)
		}
	}

	// Ensure app_schema schemaName aligns with slug when both are declared.
	if m.Storage != nil && m.Storage.PGIsolation == extsdk.IsolationAppSchema && m.Storage.SchemaName != "" {
		expected := "app_" + strings.ReplaceAll(m.Slug, "-", "_")
		if m.Storage.SchemaName != expected {
			return fmt.Errorf("storage.schemaName %q does not match slug %q (expected %q)", m.Storage.SchemaName, m.Slug, expected)
		}
	}

	// Ensure external source providers belong to the extension's own namespace ("ext:<slug>")
	// when running outside builtin core providers.
	ownProvider := "ext:" + m.Slug
	for i, src := range m.Contributes.Sources {
		if strings.HasPrefix(src.Provider, "ext:") && src.Provider != ownProvider {
			return fmt.Errorf("contributes.sources[%d].provider %q must match own provider %q", i, src.Provider, ownProvider)
		}
	}

	return nil
}

// ExtractSecretFields recursively inspects a JSON Schema object and returns every property
// marked with `"x-secret": true`, sorted deterministically by dotted path.
func ExtractSecretFields(configSchema map[string]any) []SecretField {
	if len(configSchema) == 0 {
		return nil
	}
	seen := make(map[string]SecretField)
	walkSchema("", configSchema, seen)

	out := make([]SecretField, 0, len(seen))
	for _, sf := range seen {
		out = append(out, sf)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Path < out[j].Path
	})
	return out
}

func walkSchema(prefix string, node map[string]any, seen map[string]SecretField) {
	if len(node) == 0 {
		return
	}

	if props, ok := node["properties"].(map[string]any); ok {
		for key, rawChild := range props {
			child, ok := rawChild.(map[string]any)
			if !ok {
				continue
			}
			fullPath := key
			if prefix != "" {
				fullPath = prefix + "." + key
			}
			if isSecretNode(child) {
				typ, _ := child["type"].(string)
				title, _ := child["title"].(string)
				seen[fullPath] = SecretField{
					Path:  fullPath,
					Key:   key,
					Type:  typ,
					Title: title,
				}
			}
			walkSchema(fullPath, child, seen)
		}
	}

	// Inspect array item schemas (e.g., accounts[].api_key).
	if items, ok := node["items"].(map[string]any); ok {
		itemPrefix := prefix + "[]"
		if prefix == "" {
			itemPrefix = "[]"
		}
		walkSchema(itemPrefix, items, seen)
	}

	// Inspect JSON Schema combinators (allOf, anyOf, oneOf).
	for _, comb := range []string{"allOf", "anyOf", "oneOf"} {
		list, ok := node[comb].([]any)
		if !ok {
			continue
		}
		for _, item := range list {
			if sub, ok := item.(map[string]any); ok {
				walkSchema(prefix, sub, seen)
			}
		}
	}
}

func isSecretNode(node map[string]any) bool {
	val, ok := node["x-secret"]
	if !ok {
		return false
	}
	b, ok := val.(bool)
	return ok && b
}

// RedactConfig returns a deep copy of config with all x-secret fields replaced by "[REDACTED]".
func RedactConfig(config map[string]any, configSchema map[string]any) map[string]any {
	if config == nil {
		return nil
	}
	secrets := ExtractSecretFields(configSchema)
	secretSet := make(map[string]bool, len(secrets))
	for _, sf := range secrets {
		secretSet[sf.Path] = true
	}
	return redactMap("", config, secretSet)
}

func redactMap(prefix string, src map[string]any, secretSet map[string]bool) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		p := k
		if prefix != "" {
			p = prefix + "." + k
		}
		if secretSet[p] {
			dst[k] = "[REDACTED]"
			continue
		}
		switch typed := v.(type) {
		case map[string]any:
			dst[k] = redactMap(p, typed, secretSet)
		case []any:
			arr := make([]any, len(typed))
			elemPrefix := p + "[]"
			for i, elem := range typed {
				if m, ok := elem.(map[string]any); ok {
					arr[i] = redactMap(elemPrefix, m, secretSet)
				} else {
					arr[i] = elem
				}
			}
			dst[k] = arr
		default:
			dst[k] = v
		}
	}
	return dst
}
