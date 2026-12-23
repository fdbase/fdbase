package extsdk

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const (
	// ToneBlocksSchemaVersionV1 is the canonical schema version for L1 Tone Blocks IR documents.
	ToneBlocksSchemaVersionV1 = "tone.blocks/v1"

	// MaxToneBlockDepth caps Tone IR tree nesting depth across all Go/TS validators.
	MaxToneBlockDepth = 16

	// MaxToneBlockCount caps total Tone IR nodes per document across all Go/TS validators.
	MaxToneBlockCount = 200
)

// standard14ToneBlockTypes lists the exact 14 canonical L1 Tone Blocks IR types
// (SSOT shared across pkg/extsdk, devstudio/tone_blocks, api/httpx, fdbase-conformance, and Web Shell).
var standard14ToneBlockTypes = [...]string{
	"AppPage",
	"SplitMasterDetail",
	"TabsContainer",
	"PropertyDrawer",
	"MetricStrip",
	"ChartBlock",
	"DataGridBlock",
	"KanbanBlock",
	"FilterBarBlock",
	"FormBlock",
	"DiffReviewBlock",
	"ApprovalActionCard",
	"ExportDocButton",
	"RunAgentButton",
}

// standard9ToneChartTypes lists the exact 9 Tone UI L3 pure-SVG chart types.
var standard9ToneChartTypes = [...]string{
	"LineArea",
	"Bar",
	"Combo",
	"Donut",
	"Funnel",
	"Heatmap",
	"MatrixHeatmap",
	"RadialGauge",
	"BreakdownBar",
}

// StandardToneBlockTypes returns a fresh copy of the 14 canonical L1 Tone Blocks IR types.
func StandardToneBlockTypes() []string {
	out := make([]string, len(standard14ToneBlockTypes))
	copy(out, standard14ToneBlockTypes[:])
	return out
}

// IsAllowedToneBlockType reports whether widgetType is one of the 14 canonical L1 Tone Blocks IR types.
func IsAllowedToneBlockType(widgetType string) bool {
	switch widgetType {
	case "AppPage",
		"SplitMasterDetail",
		"TabsContainer",
		"PropertyDrawer",
		"MetricStrip",
		"ChartBlock",
		"DataGridBlock",
		"KanbanBlock",
		"FilterBarBlock",
		"FormBlock",
		"DiffReviewBlock",
		"ApprovalActionCard",
		"ExportDocButton",
		"RunAgentButton":
		return true
	default:
		return false
	}
}

// StandardToneChartTypes returns a fresh copy of the 9 canonical Tone UI L3 chart types.
func StandardToneChartTypes() []string {
	out := make([]string, len(standard9ToneChartTypes))
	copy(out, standard9ToneChartTypes[:])
	return out
}

// IsValidToneChartType reports whether chartType is one of the 9 canonical Tone UI L3 SVG chart types.
func IsValidToneChartType(chartType string) bool {
	switch chartType {
	case "LineArea",
		"Bar",
		"Combo",
		"Donut",
		"Funnel",
		"Heatmap",
		"MatrixHeatmap",
		"RadialGauge",
		"BreakdownBar":
		return true
	default:
		return false
	}
}

// IsValidFieldKey reports whether key satisfies the immutable `fld_*` identifier contract
// (`^fld_[a-zA-Z0-9_]{1,60}$`) with zero allocations.
func IsValidFieldKey(key string) bool {
	n := len(key)
	if n < 5 || n > 64 {
		return false
	}
	if key[0] != 'f' || key[1] != 'l' || key[2] != 'd' || key[3] != '_' {
		return false
	}
	for i := 4; i < n; i++ {
		c := key[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		if !isAlpha && !isDigit(c) && c != '_' {
			return false
		}
	}
	return true
}

var reToneIRInlineEventHandler = regexp.MustCompile(`(?i)(?:^|[\s"'</;])on[a-z]{2,24}\s*=`)

// HasUnsafeToneIRPayload reports whether s contains script/HTML/SVG/event-handler/scheme XSS payloads.
func HasUnsafeToneIRPayload(s string) bool {
	if len(s) < 4 {
		return false
	}
	if strings.IndexByte(s, '<') < 0 && strings.IndexByte(s, ':') < 0 && strings.IndexByte(s, '=') < 0 {
		return false
	}
	lower := strings.ToLower(s)
	if strings.Contains(lower, "<script") ||
		strings.Contains(lower, "<iframe") ||
		strings.Contains(lower, "<svg") ||
		strings.Contains(lower, "<object") ||
		strings.Contains(lower, "<embed") ||
		strings.Contains(lower, "javascript:") ||
		strings.Contains(lower, "vbscript:") ||
		strings.Contains(lower, "data:text/html") {
		return true
	}
	if strings.IndexByte(lower, '=') >= 0 && reToneIRInlineEventHandler.MatchString(lower) {
		return true
	}
	return false
}

// ValidateToneIRDocument parses and validates a raw L1 Tone IR JSON document (tree `root`
// format `tone.blocks/v1` and/or flat `blocks` array format) against the 14 canonical block types,
// 9 chart types, immutable `fld_*` bindings (including nested props), MaxToneBlockDepth/Count,
// and key+value zero-XSS rules. Returns the total validated block node count.
func ValidateToneIRDocument(raw []byte) (int, error) {
	if len(raw) == 0 {
		return 0, errors.New("tone ir document is empty")
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return 0, fmt.Errorf("invalid tone ir json: %w", err)
	}
	return ValidateToneIRProps(doc)
}

// ValidateToneIRProps validates an already-decoded L1 Tone IR map (`tone_ir`, `root`, or `blocks`).
// Returns the total validated block node count.
func ValidateToneIRProps(doc map[string]any) (int, error) {
	return validateToneIRPropsDepth(doc, 0)
}

func validateToneIRPropsDepth(doc map[string]any, unwrapDepth int) (int, error) {
	if doc == nil {
		return 0, errors.New("tone ir document is nil")
	}
	if unwrapDepth > 4 {
		return 0, errors.New("tone ir wrapper nesting exceeds limit")
	}
	if err := checkToneIRNoXSS(doc, 0); err != nil {
		return 0, err
	}
	if nested, ok := doc["tone_ir"]; ok {
		sub, ok := nested.(map[string]any)
		if !ok {
			return 0, errors.New("tone_ir must be a JSON object")
		}
		return validateToneIRPropsDepth(sub, unwrapDepth+1)
	}
	if sv, ok := doc["schema_version"].(string); ok && sv != "" && sv != ToneBlocksSchemaVersionV1 {
		return 0, fmt.Errorf("unsupported tone ir schema_version %q (expected %q)", sv, ToneBlocksSchemaVersionV1)
	}

	totalCount := 0
	hasAny := false

	if rootRaw, hasRoot := doc["root"]; hasRoot {
		hasAny = true
		rootObj, ok := rootRaw.(map[string]any)
		if !ok {
			return 0, errors.New("tone ir root must be an object")
		}
		if err := validateToneIRNode(rootObj, 1, &totalCount); err != nil {
			return 0, err
		}
	}
	if blocksRaw, hasBlocks := doc["blocks"]; hasBlocks {
		hasAny = true
		arr, ok := blocksRaw.([]any)
		if !ok || len(arr) == 0 {
			return 0, errors.New("tone ir blocks must be a non-empty array")
		}
		for i, item := range arr {
			obj, ok := item.(map[string]any)
			if !ok {
				return 0, fmt.Errorf("tone ir blocks[%d] must be an object", i)
			}
			if err := validateToneIRNode(obj, 1, &totalCount); err != nil {
				return 0, fmt.Errorf("tone ir blocks[%d]: %w", i, err)
			}
		}
	}
	if !hasAny {
		return 0, errors.New("tone ir document must define 'root' or 'blocks'")
	}
	return totalCount, nil
}

func validateToneIRNode(node map[string]any, depth int, totalCount *int) error {
	if depth > MaxToneBlockDepth {
		return fmt.Errorf("tone ir nesting depth exceeds %d", MaxToneBlockDepth)
	}
	*totalCount++
	if *totalCount > MaxToneBlockCount {
		return fmt.Errorf("tone ir total block count exceeds limit %d", MaxToneBlockCount)
	}

	typ, _ := node["type"].(string)
	if !IsAllowedToneBlockType(typ) {
		return fmt.Errorf("disallowed tone ir widget type %q", typ)
	}

	if binding, ok := node["binding"].(map[string]any); ok {
		if err := validateToneIRBindings(binding); err != nil {
			return err
		}
	}
	if action, ok := node["action"].(map[string]any); ok {
		if err := validateToneIRBindings(action); err != nil {
			return err
		}
		if paper, ok := action["paper_size"].(string); ok && paper != "" && paper != "A4" && paper != "Letter" {
			return fmt.Errorf("tone ir action.paper_size %q must be A4 or Letter", paper)
		}
	}
	if chartObj, ok := node["chart"].(map[string]any); ok {
		if ct, ok := chartObj["chart_type"].(string); ok && strings.TrimSpace(ct) != "" {
			if !IsValidToneChartType(ct) {
				return fmt.Errorf("tone ir unsupported chart_type %q", ct)
			}
		}
	}
	if props, ok := node["props"].(map[string]any); ok {
		if err := validateToneIRPropsNested("", props, 0); err != nil {
			return err
		}
	}

	if childrenRaw, hasChildren := node["children"]; hasChildren {
		children, ok := childrenRaw.([]any)
		if !ok {
			return errors.New("tone ir children must be an array")
		}
		for i, ch := range children {
			chObj, ok := ch.(map[string]any)
			if !ok {
				return fmt.Errorf("tone ir children[%d] must be an object", i)
			}
			if err := validateToneIRNode(chObj, depth+1, totalCount); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateToneIRBindings(obj map[string]any) error {
	for k, v := range obj {
		lk := strings.ToLower(k)
		switch {
		case strings.HasSuffix(lk, "field_key") || lk == "fieldkey":
			if s, ok := v.(string); ok && s != "" && !IsValidFieldKey(s) {
				return fmt.Errorf("tone ir %s %q must use immutable fld_* key", k, s)
			}
		case lk == "filter_fields" || lk == "context_fields" || lk == "field_keys" || lk == "fieldkeys":
			if arr, ok := v.([]any); ok {
				for _, item := range arr {
					s, ok := item.(string)
					if !ok || (s != "" && !IsValidFieldKey(s)) {
						return fmt.Errorf("tone ir %s entry %v must use immutable fld_* key", k, item)
					}
				}
			}
		case lk == "columns" || lk == "metrics" || lk == "form_fields":
			if arr, ok := v.([]any); ok {
				for _, item := range arr {
					if m, ok := item.(map[string]any); ok {
						if fk, ok := m["field_key"].(string); ok && fk != "" && !IsValidFieldKey(fk) {
							return fmt.Errorf("tone ir %s field_key %q must use immutable fld_* key", k, fk)
						}
					}
				}
			}
		}
	}
	return nil
}

func validateToneIRPropsNested(prefix string, v any, depth int) error {
	if depth > MaxToneBlockDepth+8 {
		return errors.New("tone ir props nesting exceeds limit")
	}
	switch val := v.(type) {
	case map[string]any:
		for k, child := range val {
			lk := strings.ToLower(k)
			path := k
			if prefix != "" {
				path = prefix + "." + k
			}
			switch lk {
			case "field_key", "fieldkey", "group_by_field_key", "x_field_key", "y_field_key", "value_field_key":
				s, ok := child.(string)
				if !ok || !IsValidFieldKey(s) {
					return fmt.Errorf("tone ir props.%s %v must use immutable fld_* key", path, child)
				}
				continue
			case "field_keys", "fieldkeys", "filter_fields", "context_fields":
				arr, ok := child.([]any)
				if !ok {
					return fmt.Errorf("tone ir props.%s must be an array of fld_* keys", path)
				}
				for idx, item := range arr {
					s, ok := item.(string)
					if !ok || !IsValidFieldKey(s) {
						return fmt.Errorf("tone ir props.%s[%d] %v must use immutable fld_* key", path, idx, item)
					}
				}
				continue
			case "chart_type", "charttype":
				if s, ok := child.(string); ok && strings.TrimSpace(s) != "" && !IsValidToneChartType(s) {
					return fmt.Errorf("tone ir props.%s unsupported chart_type %q", path, s)
				}
				continue
			}
			if err := validateToneIRPropsNested(path, child, depth+1); err != nil {
				return err
			}
		}
	case []any:
		for idx, item := range val {
			if err := validateToneIRPropsNested(fmt.Sprintf("%s[%d]", prefix, idx), item, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkToneIRNoXSS(v any, depth int) error {
	if depth > MaxToneBlockDepth+8 {
		return errors.New("tone ir depth limit exceeded")
	}
	switch x := v.(type) {
	case string:
		if HasUnsafeToneIRPayload(x) {
			return errors.New("tone ir contains disallowed script/XSS payload")
		}
	case map[string]any:
		for mk, mv := range x {
			if HasUnsafeToneIRPayload(mk) {
				return errors.New("tone ir contains disallowed script/XSS payload in object key")
			}
			if err := checkToneIRNoXSS(mv, depth+1); err != nil {
				return err
			}
		}
	case []any:
		for _, av := range x {
			if err := checkToneIRNoXSS(av, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}
