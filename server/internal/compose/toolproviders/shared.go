package toolproviders

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
)

// SpaceSlugResolver resolves the canonical space slug for a tool invocation.
type SpaceSlugResolver func(ctx context.Context, inv conversations.ToolInvocation) string

// CitationURINormalizer rewrites UUID-based vfs://file citations into readable rel_path URIs.
type CitationURINormalizer func(ctx context.Context, rawURI string, anchorMeta map[string]any) string

func resolveSlug(ctx context.Context, fn SpaceSlugResolver, inv conversations.ToolInvocation) string {
	if s := strings.TrimSpace(inv.SpaceSlug); s != "" {
		return s
	}
	if fn != nil {
		if s := strings.TrimSpace(fn(ctx, inv)); s != "" {
			return s
		}
	}
	return "org-all"
}

func normalizeCitation(ctx context.Context, fn CitationURINormalizer, rawURI string, anchorMeta map[string]any) string {
	if fn != nil {
		return fn(ctx, rawURI, anchorMeta)
	}
	return rawURI
}

func CollapseWhitespace(s string) string {
	return strings.TrimSpace(strings.Join(strings.Fields(s), " "))
}

func ClipRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}

func FormatRecordSummary(data, computed map[string]any, fields []tables.Field) string {
	if len(data) == 0 && len(computed) == 0 {
		return "{}"
	}
	fieldByKey := make(map[string]tables.Field, len(fields))
	orderedFields := make([]tables.Field, len(fields))
	copy(orderedFields, fields)
	sort.SliceStable(orderedFields, func(i, j int) bool {
		return orderedFields[i].Position < orderedFields[j].Position
	})
	for _, f := range orderedFields {
		fieldByKey[f.FieldKey] = f
	}
	lookupVal := func(key string) (any, bool) {
		if v, ok := data[key]; ok && v != nil {
			if s := strings.TrimSpace(fmt.Sprint(v)); s != "" {
				return v, true
			}
		}
		if v, ok := computed[key]; ok && v != nil {
			if s := strings.TrimSpace(fmt.Sprint(v)); s != "" {
				return v, true
			}
		}
		return nil, false
	}

	parts := make([]string, 0, 6)
	seen := make(map[string]struct{}, len(orderedFields))
	for _, f := range orderedFields {
		if f.Sensitive {
			seen[f.FieldKey] = struct{}{}
			continue
		}
		seen[f.FieldKey] = struct{}{}
		v, ok := lookupVal(f.FieldKey)
		if !ok {
			continue
		}
		label := strings.TrimSpace(f.Name)
		if label == "" {
			label = f.FieldKey
		}
		parts = append(parts, fmt.Sprintf("%s=%s", label, ClipRunes(fmt.Sprint(v), 60)))
		if len(parts) >= 6 {
			break
		}
	}
	if len(parts) < 6 {
		var extraKeys []string
		for k := range data {
			if _, ok := seen[k]; !ok {
				extraKeys = append(extraKeys, k)
			}
		}
		for k := range computed {
			if _, ok := seen[k]; !ok {
				if _, inData := data[k]; !inData {
					extraKeys = append(extraKeys, k)
				}
			}
		}
		sort.Strings(extraKeys)
		for _, k := range extraKeys {
			if f, ok := fieldByKey[k]; ok && f.Sensitive {
				continue
			}
			v, ok := lookupVal(k)
			if !ok {
				continue
			}
			label := k
			if f, ok := fieldByKey[k]; ok && strings.TrimSpace(f.Name) != "" {
				label = strings.TrimSpace(f.Name)
			}
			parts = append(parts, fmt.Sprintf("%s=%s", label, ClipRunes(fmt.Sprint(v), 60)))
			if len(parts) >= 6 {
				break
			}
		}
	}
	if len(parts) == 0 {
		return "{}"
	}
	return strings.Join(parts, ", ")
}
