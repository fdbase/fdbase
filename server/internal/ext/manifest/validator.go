package manifest

import (
	"fmt"
	"reflect"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// SecretField describes a configuration schema property annotated with "x-secret": true.
type SecretField struct {
	Path  string `json:"path"`  // Dot-separated property path, e.g. "oauth.client_secret"
	Key   string `json:"key"`   // Leaf property name, e.g. "client_secret"
	Type  string `json:"type"`  // JSON Schema type, e.g. "string"
	Title string `json:"title"` // Optional human-readable label
}

var schemaCombinators = [...]string{"allOf", "anyOf", "oneOf"}

// ValidateBytes parses and validates an fdbase-extension.json v2 payload with both
// SDK contract checks and microkernel server-side guardrails.
func ValidateBytes(data []byte) (*extsdk.ManifestV2, error) {
	m, err := extsdk.ParseManifestV2(data)
	if err != nil {
		return nil, err
	}
	if err := ValidateManifest(m); err != nil {
		return nil, err
	}
	return m, nil
}

// ValidateManifest enforces microkernel-level manifest invariants on top of extsdk.ManifestV2.Validate.
func ValidateManifest(m *extsdk.ManifestV2) error {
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

	// Ensure external source capability tokens referencing ext:<slug> belong to the extension's own slug.
	for i, prov := range m.Provides {
		if strings.HasPrefix(prov, "ext:") {
			rest := prov[4:]
			if idx := strings.IndexAny(rest, ".:/"); idx > 0 {
				rest = rest[:idx]
			}
			if rest != "" && rest != m.Slug {
				return fmt.Errorf("provides[%d] %q must match own provider %q", i, prov, "ext:"+m.Slug)
			}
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

// invalidSecretSchemaType validates that an x-secret JSON Schema node uses type "string"
// (or a nullable string type array like ["string", "null"]). Returns the offending type description
// if invalid, or "" when valid/unspecified.
func invalidSecretSchemaType(node map[string]any) string {
	rawType, ok := node["type"]
	if !ok || rawType == nil {
		return ""
	}
	switch tv := rawType.(type) {
	case string:
		if tv != "" && tv != "string" {
			return tv
		}
		return ""
	case []any:
		if len(tv) == 0 {
			return "[]"
		}
		hasString := false
		for _, item := range tv {
			s, ok := item.(string)
			if !ok {
				return fmt.Sprint(tv)
			}
			if s == "string" {
				hasString = true
				continue
			}
			if s == "null" {
				continue
			}
			return s
		}
		if !hasString {
			return fmt.Sprint(tv)
		}
		return ""
	case []string:
		if len(tv) == 0 {
			return "[]"
		}
		hasString := false
		for _, s := range tv {
			if s == "string" {
				hasString = true
				continue
			}
			if s == "null" {
				continue
			}
			return s
		}
		if !hasString {
			return fmt.Sprint(tv)
		}
		return ""
	default:
		return fmt.Sprint(rawType)
	}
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
				if bad := invalidSecretSchemaType(child); bad != "" {
					return key, bad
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
		if isSecretNode(items) {
			if bad := invalidSecretSchemaType(items); bad != "" {
				return "[]", bad
			}
		}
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
	sort.SliceStable(out, func(i, j int) bool {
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

	// Inspect array item schemas (e.g., accounts[].api_key or api_keys[]).
	if items, ok := node["items"].(map[string]any); ok {
		itemPrefix := "[]"
		if prefix != "" {
			itemPrefix = prefix + "[]"
		}
		if isSecretNode(items) {
			typ, _ := items["type"].(string)
			title, _ := items["title"].(string)
			*out = append(*out, SecretField{
				Path:  itemPrefix,
				Key:   "[]",
				Type:  typ,
				Title: title,
			})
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
		if isSecretNode(items) {
			secretSet[itemPrefix] = struct{}{}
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
		dst[k] = redactValue(p, v, secretSet)
	}
	return dst
}

func redactValue(path string, v any, secretSet map[string]struct{}) any {
	hasSecrets := len(secretSet) > 0
	if hasSecrets {
		if _, isSec := secretSet[path]; isSec {
			return "[REDACTED]"
		}
	}
	switch typed := v.(type) {
	case map[string]any:
		return redactMap(path, typed, secretSet)
	case []any:
		arr := make([]any, len(typed))
		elemPath := ""
		if hasSecrets {
			elemPath = path + "[]"
		}
		for i, elem := range typed {
			arr[i] = redactValue(elemPath, elem, secretSet)
		}
		return arr
	case []string:
		arr := make([]string, len(typed))
		elemPath := ""
		if hasSecrets {
			elemPath = path + "[]"
		}
		_, elemIsSec := secretSet[elemPath]
		if hasSecrets && elemIsSec {
			for i := range arr {
				arr[i] = "[REDACTED]"
			}
		} else {
			copy(arr, typed)
		}
		return arr
	case []map[string]any:
		arr := make([]map[string]any, len(typed))
		elemPath := ""
		if hasSecrets {
			elemPath = path + "[]"
		}
		for i, elem := range typed {
			if elem == nil {
				continue
			}
			arr[i] = redactMap(elemPath, elem, secretSet)
		}
		return arr
	default:
		if v == nil {
			return nil
		}
		rv := reflect.ValueOf(v)
		if rv.Kind() == reflect.Slice {
			elemPath := ""
			if hasSecrets {
				elemPath = path + "[]"
			}
			arr := make([]any, rv.Len())
			for i := 0; i < rv.Len(); i++ {
				arr[i] = redactValue(elemPath, rv.Index(i).Interface(), secretSet)
			}
			return arr
		}
		return v
	}
}
