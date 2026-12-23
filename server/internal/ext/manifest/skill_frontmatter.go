package manifest

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

// SkillFrontmatter holds structured metadata extracted from the optional YAML
// frontmatter block (`---\n...\n---`) at the top of a SKILL.md document.
type SkillFrontmatter struct {
	Name         string         `json:"name,omitempty"`
	Description  string         `json:"description,omitempty"`
	Version      string         `json:"version,omitempty"`
	Triggers     []string       `json:"triggers,omitempty"`
	AllowedTools []string       `json:"allowed_tools,omitempty"`
	Raw          map[string]any `json:"raw,omitempty"`
}

// SkillScanSummary combines static security scanning with parsed frontmatter
// and a concise Markdown body preview for dry-run inspection in the UI/API.
type SkillScanSummary struct {
	Safe        bool              `json:"safe"`
	Findings    []SecurityFinding `json:"findings,omitempty"`
	Frontmatter SkillFrontmatter  `json:"frontmatter"`
	BodyPreview string            `json:"body_preview,omitempty"`
}

// ParseSkillFrontmatter parses an optional leading YAML frontmatter block from a
// SKILL.md document using go.yaml.in/yaml/v3. It returns the parsed metadata
// alongside the remaining Markdown body (with frontmatter stripped).
func ParseSkillFrontmatter(content string) (SkillFrontmatter, string) {
	normalized := strings.TrimPrefix(content, "\ufeff")
	normalized = strings.ReplaceAll(normalized, "\r\n", "\n")
	trimmedLeading := strings.TrimLeft(normalized, " \t\n")
	if !strings.HasPrefix(trimmedLeading, "---\n") && trimmedLeading != "---" {
		return SkillFrontmatter{}, strings.TrimSpace(normalized)
	}

	rest := strings.TrimPrefix(trimmedLeading, "---\n")
	lines := strings.Split(rest, "\n")
	closingIdx := -1
	for i, line := range lines {
		t := strings.TrimSpace(line)
		if t == "---" || t == "..." {
			closingIdx = i
			break
		}
	}
	if closingIdx < 0 {
		return SkillFrontmatter{}, strings.TrimSpace(normalized)
	}

	fmYAML := strings.Join(lines[:closingIdx], "\n")
	body := strings.TrimSpace(strings.Join(lines[closingIdx+1:], "\n"))

	var decoded map[string]any
	if err := yaml.Unmarshal([]byte(fmYAML), &decoded); err != nil || len(decoded) == 0 {
		return SkillFrontmatter{}, body
	}

	fm := SkillFrontmatter{
		Raw: make(map[string]any, len(decoded)),
	}

	// Process keys deterministically so canonical keys ("name", "description")
	// take precedence over aliases ("title", "summary") regardless of map order.
	keys := make([]string, 0, len(decoded))
	for k := range decoded {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	for _, rawKey := range keys {
		key := strings.ToLower(strings.TrimSpace(rawKey))
		val := decoded[rawKey]
		if key == "" || val == nil {
			continue
		}

		if listItems, isList := yamlToStringSlice(val); isList {
			assignFrontmatterList(&fm, key, listItems)
			continue
		}
		if scalar, ok := yamlScalarToString(val); ok {
			assignFrontmatterScalar(&fm, key, scalar)
			continue
		}
		// Preserve nested maps or structured YAML values verbatim in Raw.
		fm.Raw[key] = val
	}

	if len(fm.Raw) == 0 {
		fm.Raw = nil
	}
	return fm, body
}

// ScanAndParseSkill runs static security analysis and extracts frontmatter metadata
// plus a truncated body preview for UI dry-run feedback.
func ScanAndParseSkill(content string) SkillScanSummary {
	report := ScanSkillMarkdown(content)
	fm, body := ParseSkillFrontmatter(content)
	return SkillScanSummary{
		Safe:        report.Safe,
		Findings:    report.Findings,
		Frontmatter: fm,
		BodyPreview: truncatePreviewRunes(body, 320),
	}
}

func assignFrontmatterScalar(fm *SkillFrontmatter, key, val string) {
	val = strings.TrimSpace(val)
	if val == "" {
		return
	}
	fm.Raw[key] = val
	switch key {
	case "name", "title":
		if fm.Name == "" || key == "name" {
			fm.Name = val
		}
	case "description", "summary":
		if fm.Description == "" || key == "description" {
			fm.Description = val
		}
	case "version":
		fm.Version = val
	case "triggers", "trigger", "keywords":
		items := splitCommaList(val)
		if len(items) > 0 {
			fm.Triggers = dedupeStrings(append(fm.Triggers, items...))
			fm.Raw[key] = fm.Triggers
		}
	case "allowed_tools", "allowed-tools", "tools":
		items := splitCommaList(val)
		if len(items) > 0 {
			fm.AllowedTools = dedupeStrings(append(fm.AllowedTools, items...))
			fm.Raw[key] = fm.AllowedTools
		}
	}
}

func assignFrontmatterList(fm *SkillFrontmatter, key string, items []string) {
	items = dedupeStrings(items)
	if len(items) == 0 {
		return
	}
	fm.Raw[key] = items
	switch key {
	case "triggers", "trigger", "keywords":
		fm.Triggers = dedupeStrings(append(fm.Triggers, items...))
	case "allowed_tools", "allowed-tools", "tools":
		fm.AllowedTools = dedupeStrings(append(fm.AllowedTools, items...))
	}
}

func yamlToStringSlice(v any) ([]string, bool) {
	slice, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(slice))
	for _, elem := range slice {
		if s, ok := yamlScalarToString(elem); ok && strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out, true
}

func yamlScalarToString(v any) (string, bool) {
	switch t := v.(type) {
	case string:
		return strings.TrimSpace(t), true
	case int, int64, uint64, float64, bool:
		return fmt.Sprint(t), true
	case time.Time:
		return t.Format(time.RFC3339), true
	default:
		return "", false
	}
}

func splitCommaList(val string) []string {
	parts := strings.Split(val, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if item := strings.TrimSpace(p); item != "" {
			out = append(out, item)
		}
	}
	return out
}

func dedupeStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, item := range in {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		key := strings.ToLower(item)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, item)
	}
	return out
}

func truncatePreviewRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return strings.TrimSpace(string(runes[:max])) + "…"
}
