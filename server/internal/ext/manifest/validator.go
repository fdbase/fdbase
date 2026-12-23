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

var schemaCombinators = [...]string{"allOf", "anyOf", "oneOf"}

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
	if len(m.ConfigSchema) > 0 {
		if badPath, badType := findInvalidSecretFieldType(m.ConfigSchema); badType != "" {
			return fmt.Errorf("configSchema secret field %q must have type \"string\", got %q", badPath, badType)
		}
	}

	// Ensure app_schema schemaName aligns with slug when both are declared.
	if m.Storage != nil && m.Storage.PGIsolation == extsdk.IsolationAppSchema && m.Storage.SchemaName != "" {
		if !matchesAppSchemaName(m.Storage.SchemaName, m.Slug) {
			expected := "app_" + strings.ReplaceAll(m.Slug, "-", "_")
			return fmt.Errorf("storage.schemaName %q does not match slug %q (expected %q)", m.Storage.SchemaName, m.Slug, expected)
		}
	}

	// Ensure external source providers belong to the extension's own namespace ("ext:<slug>")
	// when running outside builtin core providers.
	for i := range m.Contributes.Sources {
		prov := m.Contributes.Sources[i].Provider
		if strings.HasPrefix(prov, "ext:") && prov[4:] != m.Slug {
			return fmt.Errorf("contributes.sources[%d].provider %q must match own provider %q", i, prov, "ext:"+m.Slug)
		}
	}

	return nil
}

func matchesAppSchemaName(schemaName, slug string) bool {
	if len(schemaName) != 4+len(slug) || !strings.HasPrefix(schemaName, "app_") {
		return false
	}
	for i := 0; i < len(slug); i++ {
		want := slug[i]
		if want == '-' {
			want = '_'
		}
		if schemaName[4+i] != want {
			return false
		}
	}
	return true
}

// findInvalidSecretFieldType walks a JSON Schema with zero allocations on the valid path,
// constructing the dotted field path lazily only when an invalid non-string x-secret is found.
func findInvalidSecretFieldType(node map[string]any) (badPath, badType string) {
	if len(node) == 0 {
		return "", ""
	}
	if props, ok := node["properties"].(map[string]any); ok {
		for key, rawChild := range props {
			child, ok := rawChild.(map[string]any)
			if !ok {
				continue
			}
			if isSecretNode(child) {
				if typ, _ := child["type"].(string); typ != "" && typ != "string" {
					return key, typ
				}
			}
			if subPath, typ := findInvalidSecretFieldType(child); typ != "" {
				if strings.HasPrefix(subPath, "[]") {
					return key + subPath, typ
				}
				return key + "." + subPath, typ
			}
		}
	}
	if items, ok := node["items"].(map[string]any); ok {
		if subPath, typ := findInvalidSecretFieldType(items); typ != "" {
			if strings.HasPrefix(subPath, "[]") {
				return "[]" + subPath, typ
			}
			return "[]." + subPath, typ
		}
	}
	for _, comb := range schemaCombinators {
		list, ok := node[comb].([]any)
		if !ok {
			continue
		}
		for _, item := range list {
			if sub, ok := item.(map[string]any); ok {
				if subPath, typ := findInvalidSecretFieldType(sub); typ != "" {
					return subPath, typ
				}
			}
		}
	}
	return "", ""
}

// ExtractSecretFields recursively inspects a JSON Schema object and returns every property
// marked with `"x-secret": true`, sorted deterministically by dotted path.
func ExtractSecretFields(configSchema map[string]any) []SecretField {
	if len(configSchema) == 0 {
		return nil
	}
	var out []SecretField
	walkSchemaSlice("", configSchema, &out)
	if len(out) <= 1 {
		return out
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Path < out[j].Path
	})
	// Deduplicate by Path (last write wins among combinators, deterministic order).
	n := 0
	for _, sf := range out {
		if n > 0 && out[n-1].Path == sf.Path {
			out[n-1] = sf
		} else {
			out[n] = sf
			n++
		}
	}
	return out[:n]
}

func walkSchemaSlice(prefix string, node map[string]any, out *[]SecretField) {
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
				*out = append(*out, SecretField{
					Path:  fullPath,
					Key:   key,
					Type:  typ,
					Title: title,
				})
			}
			walkSchemaSlice(fullPath, child, out)
		}
	}

	// Inspect array item schemas (e.g., accounts[].api_key).
	if items, ok := node["items"].(map[string]any); ok {
		itemPrefix := "[]"
		if prefix != "" {
			itemPrefix = prefix + "[]"
		}
		walkSchemaSlice(itemPrefix, items, out)
	}

	// Inspect JSON Schema combinators (allOf, anyOf, oneOf).
	for _, comb := range schemaCombinators {
		list, ok := node[comb].([]any)
		if !ok {
			continue
		}
		for _, item := range list {
			if sub, ok := item.(map[string]any); ok {
				walkSchemaSlice(prefix, sub, out)
			}
		}
	}
}

func collectSecretPaths(prefix string, node map[string]any, secretSet map[string]struct{}) {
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
				secretSet[fullPath] = struct{}{}
			}
			collectSecretPaths(fullPath, child, secretSet)
		}
	}
	if items, ok := node["items"].(map[string]any); ok {
		itemPrefix := "[]"
		if prefix != "" {
			itemPrefix = prefix + "[]"
		}
		collectSecretPaths(itemPrefix, items, secretSet)
	}
	for _, comb := range schemaCombinators {
		list, ok := node[comb].([]any)
		if !ok {
			continue
		}
		for _, item := range list {
			if sub, ok := item.(map[string]any); ok {
				collectSecretPaths(prefix, sub, secretSet)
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
	var secretSet map[string]struct{}
	if len(configSchema) > 0 {
		secretSet = make(map[string]struct{}, 4)
		collectSecretPaths("", configSchema, secretSet)
	}
	return redactMap("", config, secretSet)
}

func redactMap(prefix string, src map[string]any, secretSet map[string]struct{}) map[string]any {
	dst := make(map[string]any, len(src))
	hasSecrets := len(secretSet) > 0
	for k, v := range src {
		p := k
		if hasSecrets && prefix != "" {
			p = prefix + "." + k
		}
		if hasSecrets {
			if _, isSec := secretSet[p]; isSec {
				dst[k] = "[REDACTED]"
				continue
			}
		}
		switch typed := v.(type) {
		case map[string]any:
			dst[k] = redactMap(p, typed, secretSet)
		case []any:
			arr := make([]any, len(typed))
			elemPrefix := ""
			if hasSecrets {
				elemPrefix = p + "[]"
			}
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
