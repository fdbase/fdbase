package manifest

import (
	"strings"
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
// SKILL.md document using zero external dependencies. It returns the parsed
// metadata alongside the remaining Markdown body (with frontmatter stripped).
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

	fmLines := lines[:closingIdx]
	body := strings.TrimSpace(strings.Join(lines[closingIdx+1:], "\n"))

	fm := SkillFrontmatter{
		Raw: make(map[string]any),
	}

	var currentListKey string
	var currentList []string

	flushList := func() {
		if currentListKey == "" {
			return
		}
		if len(currentList) > 0 {
			copied := append([]string(nil), currentList...)
			assignFrontmatterList(&fm, currentListKey, copied)
		}
		currentListKey = ""
		currentList = nil
	}

	for _, rawLine := range fmLines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}

		// YAML block sequence item: "  - item"
		if strings.HasPrefix(trimmed, "- ") && currentListKey != "" {
			item := unquoteYAMLScalar(strings.TrimSpace(strings.TrimPrefix(trimmed, "- ")))
			if item != "" {
				currentList = append(currentList, item)
			}
			continue
		}

		// Key: value line
		colonIdx := strings.IndexByte(rawLine, ':')
		if colonIdx <= 0 {
			continue
		}
		flushList()

		key := strings.ToLower(strings.TrimSpace(rawLine[:colonIdx]))
		valRaw := strings.TrimSpace(rawLine[colonIdx+1:])
		if key == "" {
			continue
		}

		if valRaw == "" {
			// Potentially followed by indented "- item" lines.
			currentListKey = key
			continue
		}

		// Inline bracket list: [a, b, "c"]
		if strings.HasPrefix(valRaw, "[") && strings.HasSuffix(valRaw, "]") {
			inner := strings.TrimSpace(valRaw[1 : len(valRaw)-1])
			items := parseInlineYAMLList(inner)
			assignFrontmatterList(&fm, key, items)
			continue
		}

		scalar := unquoteYAMLScalar(valRaw)
		assignFrontmatterScalar(&fm, key, scalar)
	}
	flushList()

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
		items := splitCommaOrSpaceList(val)
		if len(items) > 0 {
			fm.Triggers = dedupeStrings(append(fm.Triggers, items...))
			fm.Raw[key] = fm.Triggers
		}
	case "allowed_tools", "allowed-tools", "tools":
		items := splitCommaOrSpaceList(val)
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

func parseInlineYAMLList(inner string) []string {
	if strings.TrimSpace(inner) == "" {
		return nil
	}
	parts := strings.Split(inner, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		v := unquoteYAMLScalar(strings.TrimSpace(p))
		if v != "" {
			out = append(out, v)
		}
	}
	return out
}

func splitCommaOrSpaceList(val string) []string {
	parts := strings.Split(val, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		item := unquoteYAMLScalar(strings.TrimSpace(p))
		if item != "" {
			out = append(out, item)
		}
	}
	return out
}

func unquoteYAMLScalar(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
			return strings.TrimSpace(s[1 : len(s)-1])
		}
	}
	// Strip unquoted trailing inline YAML comments ("value # comment").
	if idx := strings.Index(s, " #"); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	return s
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
