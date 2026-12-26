package extsdk

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

const (
	// ToneBlocksSchemaVersionV1 is the canonical schema version for L1 Tone Blocks IR v1 documents.
	ToneBlocksSchemaVersionV1 = "tone.blocks/v1"

	// ToneBlocksSchemaVersionV2 is the canonical schema version for Tone IR v2 documents
	// adding declarative `data_query` and `action_submit` bindings for cross-platform L2 apps.
	ToneBlocksSchemaVersionV2 = "tone.blocks/v2"

	// MaxToneBlockDepth caps Tone IR tree nesting depth across all Go/TS validators.
	MaxToneBlockDepth = 16

	// MaxToneBlockCount caps total Tone IR nodes per document across all Go/TS validators.
	MaxToneBlockCount = 200
)

// ToneDataQuery models a declarative Tone IR v2 `data_query` block binding that fetches
// live data from either an Ontology URI (`ontology://<ns>/<type>`) or a same-origin plugin route
// (`/api/v1/ext/routes/<slug>/...`) without bespoke client JavaScript.
type ToneDataQuery struct {
	Source         string         `json:"source"`
	Method         string         `json:"method,omitempty"`
	Params         map[string]any `json:"params,omitempty"`
	FieldKeys      []string       `json:"field_keys,omitempty"`
	RefreshSeconds int            `json:"refresh_seconds,omitempty"`
	CacheKey       string         `json:"cache_key,omitempty"`
}

// Validate checks ToneDataQuery invariants.
func (q ToneDataQuery) Validate() error {
	src := strings.TrimSpace(q.Source)
	if src == "" {
		return errors.New("tone ir data_query.source is required")
	}
	if !isValidToneDataSource(src) {
		return fmt.Errorf("tone ir data_query.source %q must be an ontology:// URI or safe same-origin /api/v1/ext/routes/ path", q.Source)
	}
	if m := strings.ToUpper(strings.TrimSpace(q.Method)); m != "" && m != "GET" && m != "POST" {
		return fmt.Errorf("tone ir data_query.method %q must be GET or POST", q.Method)
	}
	if q.RefreshSeconds < 0 || q.RefreshSeconds > 86400 {
		return fmt.Errorf("tone ir data_query.refresh_seconds %d must be between 0 and 86400", q.RefreshSeconds)
	}
	for i, fk := range q.FieldKeys {
		if fk != "" && !IsValidFieldKey(fk) {
			return fmt.Errorf("tone ir data_query.field_keys[%d] %q must use immutable fld_* key", i, fk)
		}
	}
	return nil
}

// ToneActionSubmit models a declarative Tone IR v2 `action_submit` block binding that executes
// either a governed Ontology Action (`action://<ns>/<action>`) or a same-origin plugin route
// (`/api/v1/ext/routes/<slug>/...`) with optional HITL confirmation and refresh targets.
type ToneActionSubmit struct {
	Target         string         `json:"target"`
	Method         string         `json:"method,omitempty"`
	ConfirmMessage string         `json:"confirm_message,omitempty"`
	PayloadFields  []string       `json:"payload_fields,omitempty"`
	StaticPayload  map[string]any `json:"static_payload,omitempty"`
	RefreshQueries []string       `json:"refresh_queries,omitempty"`
	RequiresHITL   bool           `json:"requires_hitl,omitempty"`
}

// Validate checks ToneActionSubmit invariants.
func (a ToneActionSubmit) Validate() error {
	tgt := strings.TrimSpace(a.Target)
	if tgt == "" {
		return errors.New("tone ir action_submit.target is required")
	}
	if !isValidToneActionTarget(tgt) {
		return fmt.Errorf("tone ir action_submit.target %q must be an action:// URI or safe same-origin /api/v1/ext/routes/ path", a.Target)
	}
	if m := strings.ToUpper(strings.TrimSpace(a.Method)); m != "" && m != "POST" && m != "PUT" && m != "PATCH" && m != "DELETE" {
		return fmt.Errorf("tone ir action_submit.method %q must be POST, PUT, PATCH, or DELETE", a.Method)
	}
	for i, fk := range a.PayloadFields {
		if fk != "" && !IsValidFieldKey(fk) {
			return fmt.Errorf("tone ir action_submit.payload_fields[%d] %q must use immutable fld_* key", i, fk)
		}
	}
	return nil
}

func isValidToneDataSource(src string) bool {
	if hasPrefixFoldASCII(src, 0, OntologyURIScheme) {
		return IsValidOntologyURI(src)
	}
	return isSafeToneRoutePath(src)
}

func isValidToneActionTarget(tgt string) bool {
	if hasPrefixFoldASCII(tgt, 0, ActionURIScheme) {
		return IsValidActionURI(tgt)
	}
	return isSafeToneRoutePath(tgt)
}

func isSafeToneRoutePath(raw string) bool {
	s, ok := ValidateUISlotSessionEndpoint(raw)
	if !ok {
		return false
	}
	return strings.HasPrefix(s, "/api/v1/ext/routes/") || strings.HasPrefix(s, "/public/ext/")
}

func isSupportedToneSchemaVersion(sv string) bool {
	return sv == "" || sv == ToneBlocksSchemaVersionV1 || sv == ToneBlocksSchemaVersionV2
}

type byteSeq interface {
	~string | ~[]byte
}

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
	return isValidFieldKeySeq(key)
}

func isValidFieldKeySeq[T byteSeq](key T) bool {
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

func isRE2Space(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f'
}

func isToneIREventBoundary(c byte) bool {
	return isRE2Space(c) || c == '"' || c == '\'' || c == '<' || c == '/' || c == ';'
}

func hasPrefixFoldASCII[T byteSeq](s T, start int, lowerLit string) bool {
	if start < 0 || start+len(lowerLit) > len(s) {
		return false
	}
	for i := 0; i < len(lowerLit); i++ {
		c := s[start+i]
		if c >= 'A' && c <= 'Z' {
			c += 32
		}
		if c != lowerLit[i] {
			return false
		}
	}
	return true
}

func equalFoldASCII[T byteSeq](s T, lowerLit string) bool {
	return len(s) == len(lowerLit) && hasPrefixFoldASCII(s, 0, lowerLit)
}

func hasSuffixFoldASCII[T byteSeq](s T, lowerSuffix string) bool {
	return len(s) >= len(lowerSuffix) && hasPrefixFoldASCII(s, len(s)-len(lowerSuffix), lowerSuffix)
}

// HasUnsafeToneIRPayload reports whether s contains script/HTML/SVG/event-handler/scheme XSS payloads.
// Zero-allocation single-pass ASCII scanner semantically identical to the canonical XSS rule set.
func HasUnsafeToneIRPayload(s string) bool {
	return hasUnsafeToneIRPayloadSeq(s)
}

func hasUnsafeToneIRPayloadSeq[T byteSeq](s T) bool {
	n := len(s)
	if n < 4 {
		return false
	}
	for i := 0; i < n; i++ {
		switch s[i] {
		case '<':
			if hasPrefixFoldASCII(s, i+1, "script") ||
				hasPrefixFoldASCII(s, i+1, "iframe") ||
				hasPrefixFoldASCII(s, i+1, "svg") ||
				hasPrefixFoldASCII(s, i+1, "object") ||
				hasPrefixFoldASCII(s, i+1, "embed") {
				return true
			}
		case ':':
			if hasPrefixFoldASCII(s, i-10, "javascript") ||
				hasPrefixFoldASCII(s, i-8, "vbscript") ||
				(hasPrefixFoldASCII(s, i-4, "data") && hasPrefixFoldASCII(s, i+1, "text/html")) {
				return true
			}
		case '=':
			// Exact zero-alloc match for (?i)(?:^|[\s"'</;])on[a-z]{2,24}\s*=
			j := i - 1
			for j >= 0 && isRE2Space(s[j]) {
				j--
			}
			end := j
			for j >= 0 && ((s[j] >= 'a' && s[j] <= 'z') || (s[j] >= 'A' && s[j] <= 'Z')) {
				j--
			}
			start := j + 1
			identLen := end - start + 1
			if identLen >= 4 && identLen <= 26 &&
				(s[start]|0x20) == 'o' && (s[start+1]|0x20) == 'n' &&
				(start == 0 || isToneIREventBoundary(s[start-1])) {
				return true
			}
		}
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
	if !json.Valid(raw) {
		var doc map[string]any
		err := json.Unmarshal(raw, &doc)
		return 0, fmt.Errorf("invalid tone ir json: %w", err)
	}
	n, err := validateToneIRJSONStream(raw)
	if err == errToneIRFallbackUnmarshal {
		var doc map[string]any
		if uErr := json.Unmarshal(raw, &doc); uErr != nil {
			return 0, fmt.Errorf("invalid tone ir json: %w", uErr)
		}
		return ValidateToneIRProps(doc)
	}
	return n, err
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
	if sv, ok := doc["schema_version"].(string); ok && !isSupportedToneSchemaVersion(sv) {
		return 0, fmt.Errorf("unsupported tone ir schema_version %q (expected %q or %q)", sv, ToneBlocksSchemaVersionV1, ToneBlocksSchemaVersionV2)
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
	if dqRaw, hasDQ := node["data_query"]; hasDQ && dqRaw != nil {
		dqObj, ok := dqRaw.(map[string]any)
		if !ok {
			return errors.New("tone ir data_query must be an object")
		}
		if err := validateToneDataQueryMap(dqObj); err != nil {
			return err
		}
	}
	if asRaw, hasAS := node["action_submit"]; hasAS && asRaw != nil {
		asObj, ok := asRaw.(map[string]any)
		if !ok {
			return errors.New("tone ir action_submit must be an object")
		}
		if err := validateToneActionSubmitMap(asObj); err != nil {
			return err
		}
	}
	if props, ok := node["props"].(map[string]any); ok && len(props) > 0 {
		var pathBuf [8]tonePropPathSeg
		if err := validateToneIRPropsNested(pathBuf[:0], props, 0); err != nil {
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

func validateToneDataQueryMap(obj map[string]any) error {
	src, _ := obj["source"].(string)
	method, _ := obj["method"].(string)
	cacheKey, _ := obj["cache_key"].(string)
	dq := ToneDataQuery{
		Source:   src,
		Method:   method,
		CacheKey: cacheKey,
	}
	if rawRefresh, ok := obj["refresh_seconds"]; ok && rawRefresh != nil {
		switch n := rawRefresh.(type) {
		case float64:
			dq.RefreshSeconds = int(n)
		case int:
			dq.RefreshSeconds = n
		default:
			return errors.New("tone ir data_query.refresh_seconds must be a number")
		}
	}
	if rawFK, ok := obj["field_keys"]; ok && rawFK != nil {
		arr, ok := toStringSlice(rawFK)
		if !ok {
			return errors.New("tone ir data_query.field_keys must be a string array")
		}
		dq.FieldKeys = arr
	}
	return dq.Validate()
}

func validateToneActionSubmitMap(obj map[string]any) error {
	tgt, _ := obj["target"].(string)
	method, _ := obj["method"].(string)
	confirm, _ := obj["confirm_message"].(string)
	requiresHITL, _ := obj["requires_hitl"].(bool)
	as := ToneActionSubmit{
		Target:         tgt,
		Method:         method,
		ConfirmMessage: confirm,
		RequiresHITL:   requiresHITL,
	}
	if rawPF, ok := obj["payload_fields"]; ok && rawPF != nil {
		arr, ok := toStringSlice(rawPF)
		if !ok {
			return errors.New("tone ir action_submit.payload_fields must be a string array")
		}
		as.PayloadFields = arr
	}
	return as.Validate()
}

func validateToneIRBindings(obj map[string]any) error {
	for k, v := range obj {
		switch {
		case hasSuffixFoldASCII(k, "field_key") || equalFoldASCII(k, "fieldkey"):
			if s, ok := v.(string); ok && s != "" && !IsValidFieldKey(s) {
				return fmt.Errorf("tone ir %s %q must use immutable fld_* key", k, s)
			}
		case equalFoldASCII(k, "filter_fields") || equalFoldASCII(k, "context_fields") ||
			equalFoldASCII(k, "field_keys") || equalFoldASCII(k, "fieldkeys"):
			if arr, ok := v.([]any); ok {
				for _, item := range arr {
					s, ok := item.(string)
					if !ok || (s != "" && !IsValidFieldKey(s)) {
						return fmt.Errorf("tone ir %s entry %v must use immutable fld_* key", k, item)
					}
				}
			}
		case equalFoldASCII(k, "ontology_uri") || equalFoldASCII(k, "ontologyuri"):
			s, ok := v.(string)
			if !ok || (s != "" && !IsValidOntologyURI(s)) {
				return fmt.Errorf("tone ir %s %v must use canonical ontology://<ns>/<object_type> URI", k, v)
			}
		case equalFoldASCII(k, "action_uri") || equalFoldASCII(k, "actionuri"):
			s, ok := v.(string)
			if !ok || (s != "" && !IsValidActionURI(s)) {
				return fmt.Errorf("tone ir %s %v must use canonical action://<ns>/<action_type> URI", k, v)
			}
		case equalFoldASCII(k, "source") || equalFoldASCII(k, "data_source") || equalFoldASCII(k, "datasource"):
			if s, ok := v.(string); ok && hasPrefixFoldASCII(s, 0, OntologyURIScheme) && !IsValidOntologyURI(s) {
				return fmt.Errorf("tone ir %s %q must use canonical ontology://<ns>/<object_type> URI", k, s)
			}
		case equalFoldASCII(k, "target") || equalFoldASCII(k, "action_target") || equalFoldASCII(k, "actiontarget"):
			if s, ok := v.(string); ok && hasPrefixFoldASCII(s, 0, ActionURIScheme) && !IsValidActionURI(s) {
				return fmt.Errorf("tone ir %s %q must use canonical action://<ns>/<action_type> URI", k, s)
			}
		case equalFoldASCII(k, "columns") || equalFoldASCII(k, "metrics") || equalFoldASCII(k, "form_fields"):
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

type tonePropPathSeg struct {
	key string
	idx int // >= 0 for array index, -1 for object key
}

func formatTonePropPath(segs []tonePropPathSeg) string {
	var b strings.Builder
	for i, seg := range segs {
		if seg.idx >= 0 {
			b.WriteByte('[')
			b.WriteString(strconv.Itoa(seg.idx))
			b.WriteByte(']')
		} else {
			if i > 0 {
				b.WriteByte('.')
			}
			b.WriteString(seg.key)
		}
	}
	return b.String()
}

func classifyTonePropKey[T byteSeq](k T) int {
	switch len(k) {
	case 8:
		if equalFoldASCII(k, "fieldkey") {
			return 1
		}
	case 9:
		if equalFoldASCII(k, "field_key") {
			return 1
		}
		if equalFoldASCII(k, "fieldkeys") {
			return 2
		}
		if equalFoldASCII(k, "charttype") {
			return 3
		}
		if equalFoldASCII(k, "actionuri") {
			return 5
		}
	case 10:
		if equalFoldASCII(k, "field_keys") {
			return 2
		}
		if equalFoldASCII(k, "chart_type") {
			return 3
		}
		if equalFoldASCII(k, "action_uri") {
			return 5
		}
	case 11:
		if equalFoldASCII(k, "x_field_key") || equalFoldASCII(k, "y_field_key") {
			return 1
		}
		if equalFoldASCII(k, "ontologyuri") {
			return 4
		}
	case 12:
		if equalFoldASCII(k, "ontology_uri") {
			return 4
		}
	case 13:
		if equalFoldASCII(k, "filter_fields") {
			return 2
		}
	case 14:
		if equalFoldASCII(k, "context_fields") {
			return 2
		}
	case 15:
		if equalFoldASCII(k, "value_field_key") {
			return 1
		}
	case 18:
		if equalFoldASCII(k, "group_by_field_key") {
			return 1
		}
	}
	return 0
}

func validateToneIRPropsNested(path []tonePropPathSeg, v any, depth int) error {
	if depth > MaxToneBlockDepth+8 {
		return errors.New("tone ir props nesting exceeds limit")
	}
	switch val := v.(type) {
	case map[string]any:
		for k, child := range val {
			nextPath := append(path, tonePropPathSeg{key: k, idx: -1})
			switch classifyTonePropKey(k) {
			case 1:
				s, ok := child.(string)
				if !ok || !IsValidFieldKey(s) {
					return fmt.Errorf("tone ir props.%s %v must use immutable fld_* key", formatTonePropPath(nextPath), child)
				}
				continue
			case 2:
				arr, ok := child.([]any)
				if !ok {
					return fmt.Errorf("tone ir props.%s must be an array of fld_* keys", formatTonePropPath(nextPath))
				}
				for idx, item := range arr {
					s, ok := item.(string)
					if !ok || !IsValidFieldKey(s) {
						return fmt.Errorf("tone ir props.%s[%d] %v must use immutable fld_* key", formatTonePropPath(nextPath), idx, item)
					}
				}
				continue
			case 3:
				if s, ok := child.(string); ok && strings.TrimSpace(s) != "" && !IsValidToneChartType(s) {
					return fmt.Errorf("tone ir props.%s unsupported chart_type %q", formatTonePropPath(nextPath), s)
				}
				continue
			case 4:
				s, ok := child.(string)
				if !ok || !IsValidOntologyURI(s) {
					return fmt.Errorf("tone ir props.%s %v must use canonical ontology://<ns>/<object_type> URI", formatTonePropPath(nextPath), child)
				}
				continue
			case 5:
				s, ok := child.(string)
				if !ok || !IsValidActionURI(s) {
					return fmt.Errorf("tone ir props.%s %v must use canonical action://<ns>/<action_type> URI", formatTonePropPath(nextPath), child)
				}
				continue
			}
			if err := validateToneIRPropsNested(nextPath, child, depth+1); err != nil {
				return err
			}
		}
	case []any:
		for idx, item := range val {
			nextPath := append(path, tonePropPathSeg{idx: idx})
			if err := validateToneIRPropsNested(nextPath, item, depth+1); err != nil {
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

// --- Zero-Allocation Streaming JSON Validator for ValidateToneIRDocument ---

var errToneIRFallbackUnmarshal = errors.New("tone ir fallback to json.Unmarshal")

type toneIRJSONParser struct {
	data []byte
	pos  int
}

func (p *toneIRJSONParser) skipWS() {
	for p.pos < len(p.data) {
		switch p.data[p.pos] {
		case ' ', '\t', '\n', '\r':
			p.pos++
		default:
			return
		}
	}
}

func (p *toneIRJSONParser) peek() byte {
	p.skipWS()
	return p.data[p.pos]
}

// readSafeString reads a JSON string (caller verified peek() == '"' on json.Valid input),
// returning errToneIRFallbackUnmarshal on backslash escapes and enforcing zero-XSS.
func (p *toneIRJSONParser) readSafeString(isKey bool) ([]byte, error) {
	p.skipWS()
	p.pos++ // opening '"'
	start := p.pos
	for p.pos < len(p.data) {
		c := p.data[p.pos]
		if c == '"' {
			tok := p.data[start:p.pos]
			p.pos++
			if hasUnsafeToneIRPayloadSeq(tok) {
				if isKey {
					return nil, errors.New("tone ir contains disallowed script/XSS payload in object key")
				}
				return nil, errors.New("tone ir contains disallowed script/XSS payload")
			}
			return tok, nil
		}
		if c == '\\' {
			return nil, errToneIRFallbackUnmarshal
		}
		p.pos++
	}
	return nil, errToneIRFallbackUnmarshal
}

func (p *toneIRJSONParser) skipPrimitive() {
	p.skipWS()
	for p.pos < len(p.data) {
		switch p.data[p.pos] {
		case ' ', '\t', '\n', '\r', ',', '}', ']':
			return
		default:
			p.pos++
		}
	}
}

func (p *toneIRJSONParser) walkObject(jsonDepth int, fn func(key []byte) error) error {
	if jsonDepth > MaxToneBlockDepth+8 {
		return errors.New("tone ir depth limit exceeded")
	}
	p.pos++ // '{'
	if p.peek() == '}' {
		p.pos++
		return nil
	}
	for {
		k, err := p.readSafeString(true)
		if err != nil {
			return err
		}
		p.skipWS()
		p.pos++ // ':'
		if err := fn(k); err != nil {
			return err
		}
		if p.peek() == ',' {
			p.pos++
			continue
		}
		p.pos++ // '}'
		return nil
	}
}

func (p *toneIRJSONParser) walkArray(jsonDepth int, fn func(idx int) error) (int, error) {
	if jsonDepth > MaxToneBlockDepth+8 {
		return 0, errors.New("tone ir depth limit exceeded")
	}
	p.pos++ // '['
	if p.peek() == ']' {
		p.pos++
		return 0, nil
	}
	idx := 0
	for {
		if err := fn(idx); err != nil {
			return idx, err
		}
		idx++
		if p.peek() == ',' {
			p.pos++
			continue
		}
		p.pos++ // ']'
		return idx, nil
	}
}

func (p *toneIRJSONParser) checkValueNoXSS(jsonDepth int) error {
	if jsonDepth > MaxToneBlockDepth+8 {
		return errors.New("tone ir depth limit exceeded")
	}
	switch p.peek() {
	case '"':
		_, err := p.readSafeString(false)
		return err
	case '{':
		return p.walkObject(jsonDepth, func(_ []byte) error {
			return p.checkValueNoXSS(jsonDepth + 1)
		})
	case '[':
		_, err := p.walkArray(jsonDepth, func(_ int) error {
			return p.checkValueNoXSS(jsonDepth + 1)
		})
		return err
	default:
		p.skipPrimitive()
		return nil
	}
}

func validateToneIRJSONStream(raw []byte) (int, error) {
	p := toneIRJSONParser{data: raw}
	switch p.peek() {
	case 'n': // null -> map[string]any is nil
		return 0, errors.New("tone ir document is nil")
	case '{':
		return p.validateDoc(0, 0)
	default:
		return 0, errToneIRFallbackUnmarshal
	}
}

func (p *toneIRJSONParser) validateDoc(unwrapDepth, jsonDepth int) (int, error) {
	if unwrapDepth > 4 {
		return 0, errors.New("tone ir wrapper nesting exceeds limit")
	}
	var seenMask uint8
	const (
		bitDocToneIR uint8 = 1 << iota
		bitDocSchemaVer
		bitDocRoot
		bitDocBlocks
	)

	totalCount := 0
	toneIRCount := 0
	hasToneIR := false
	hasAny := false
	var firstErr error
	recordErr := func(err error) {
		if firstErr == nil {
			firstErr = err
		}
	}

	err := p.walkObject(jsonDepth, func(k []byte) error {
		switch string(k) {
		case "tone_ir":
			if seenMask != 0 {
				return errToneIRFallbackUnmarshal
			}
			seenMask |= bitDocToneIR
			hasToneIR = true
			if p.peek() != '{' {
				if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
					return err
				}
				recordErr(errors.New("tone_ir must be a JSON object"))
				return nil
			}
			n, err := p.validateDoc(unwrapDepth+1, jsonDepth+1)
			if err != nil {
				if err == errToneIRFallbackUnmarshal {
					return err
				}
				recordErr(err)
				return nil
			}
			toneIRCount = n
		case "schema_version":
			if seenMask&bitDocSchemaVer != 0 || hasToneIR {
				return errToneIRFallbackUnmarshal
			}
			seenMask |= bitDocSchemaVer
			if p.peek() == '"' {
				sv, err := p.readSafeString(false)
				if err != nil {
					return err
				}
				if len(sv) > 0 && !isSupportedToneSchemaVersion(string(sv)) {
					recordErr(fmt.Errorf("unsupported tone ir schema_version %q (expected %q or %q)", string(sv), ToneBlocksSchemaVersionV1, ToneBlocksSchemaVersionV2))
				}
			} else {
				return p.checkValueNoXSS(jsonDepth + 1)
			}
		case "root":
			if seenMask&bitDocRoot != 0 || hasToneIR {
				return errToneIRFallbackUnmarshal
			}
			seenMask |= bitDocRoot
			hasAny = true
			if p.peek() != '{' {
				if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
					return err
				}
				recordErr(errors.New("tone ir root must be an object"))
				return nil
			}
			if err := p.validateNode(1, jsonDepth+1, &totalCount); err != nil {
				if err == errToneIRFallbackUnmarshal {
					return err
				}
				recordErr(err)
			}
		case "blocks":
			if seenMask&bitDocBlocks != 0 || hasToneIR {
				return errToneIRFallbackUnmarshal
			}
			seenMask |= bitDocBlocks
			hasAny = true
			if p.peek() != '[' {
				if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
					return err
				}
				recordErr(errors.New("tone ir blocks must be a non-empty array"))
				return nil
			}
			count, err := p.walkArray(jsonDepth+1, func(idx int) error {
				if p.peek() != '{' {
					if err := p.checkValueNoXSS(jsonDepth + 2); err != nil {
						return err
					}
					recordErr(fmt.Errorf("tone ir blocks[%d] must be an object", idx))
					return nil
				}
				if err := p.validateNode(1, jsonDepth+2, &totalCount); err != nil {
					if err == errToneIRFallbackUnmarshal {
						return err
					}
					recordErr(fmt.Errorf("tone ir blocks[%d]: %w", idx, err))
				}
				return nil
			})
			if err != nil {
				return err
			}
			if count == 0 {
				recordErr(errors.New("tone ir blocks must be a non-empty array"))
			}
		case "data_query", "action_submit":
			return errToneIRFallbackUnmarshal
		default:
			return p.checkValueNoXSS(jsonDepth + 1)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	if firstErr != nil {
		return 0, firstErr
	}
	if hasToneIR {
		return toneIRCount, nil
	}
	if !hasAny {
		return 0, errors.New("tone ir document must define 'root' or 'blocks'")
	}
	return totalCount, nil
}

func (p *toneIRJSONParser) validateNode(depth, jsonDepth int, totalCount *int) error {
	var nodeErr error
	recordErr := func(err error) {
		if nodeErr == nil {
			nodeErr = err
		}
	}
	if depth > MaxToneBlockDepth {
		recordErr(fmt.Errorf("tone ir nesting depth exceeds %d", MaxToneBlockDepth))
	}
	*totalCount++
	if *totalCount > MaxToneBlockCount {
		recordErr(fmt.Errorf("tone ir total block count exceeds limit %d", MaxToneBlockCount))
	}

	var seenMask uint8
	const (
		bitNodeType uint8 = 1 << iota
		bitNodeBinding
		bitNodeAction
		bitNodeChart
		bitNodeProps
		bitNodeChildren
	)
	sawType := false

	err := p.walkObject(jsonDepth, func(k []byte) error {
		switch string(k) {
		case "type":
			if seenMask&bitNodeType != 0 {
				return errToneIRFallbackUnmarshal
			}
			seenMask |= bitNodeType
			sawType = true
			if p.peek() == '"' {
				tv, err := p.readSafeString(false)
				if err != nil {
					return err
				}
				if !IsAllowedToneBlockType(string(tv)) {
					recordErr(fmt.Errorf("disallowed tone ir widget type %q", string(tv)))
				}
			} else {
				if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
					return err
				}
				recordErr(fmt.Errorf("disallowed tone ir widget type %q", ""))
			}
		case "binding", "action":
			isAction := k[0] == 'a'
			bit := bitNodeBinding
			if isAction {
				bit = bitNodeAction
			}
			if seenMask&bit != 0 {
				return errToneIRFallbackUnmarshal
			}
			seenMask |= bit
			if p.peek() == '{' {
				if err := p.validateBindingsObj(isAction, jsonDepth+1); err != nil {
					if err == errToneIRFallbackUnmarshal {
						return err
					}
					recordErr(err)
				}
			} else {
				return p.checkValueNoXSS(jsonDepth + 1)
			}
		case "chart":
			if seenMask&bitNodeChart != 0 {
				return errToneIRFallbackUnmarshal
			}
			seenMask |= bitNodeChart
			if p.peek() == '{' {
				if err := p.validateChartObj(jsonDepth + 1); err != nil {
					if err == errToneIRFallbackUnmarshal {
						return err
					}
					recordErr(err)
				}
			} else {
				return p.checkValueNoXSS(jsonDepth + 1)
			}
		case "props":
			if seenMask&bitNodeProps != 0 {
				return errToneIRFallbackUnmarshal
			}
			seenMask |= bitNodeProps
			if p.peek() == '{' {
				if err := p.validatePropsValue(0, jsonDepth+1); err != nil {
					if err == errToneIRFallbackUnmarshal {
						return err
					}
					recordErr(err)
				}
			} else {
				return p.checkValueNoXSS(jsonDepth + 1)
			}
		case "children":
			if seenMask&bitNodeChildren != 0 {
				return errToneIRFallbackUnmarshal
			}
			seenMask |= bitNodeChildren
			if p.peek() != '[' {
				if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
					return err
				}
				recordErr(errors.New("tone ir children must be an array"))
				return nil
			}
			_, err := p.walkArray(jsonDepth+1, func(idx int) error {
				if p.peek() != '{' {
					if err := p.checkValueNoXSS(jsonDepth + 2); err != nil {
						return err
					}
					recordErr(fmt.Errorf("tone ir children[%d] must be an object", idx))
					return nil
				}
				if err := p.validateNode(depth+1, jsonDepth+2, totalCount); err != nil {
					if err == errToneIRFallbackUnmarshal {
						return err
					}
					recordErr(err)
				}
				return nil
			})
			return err
		case "data_query", "action_submit":
			return errToneIRFallbackUnmarshal
		default:
			return p.checkValueNoXSS(jsonDepth + 1)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if !sawType {
		recordErr(fmt.Errorf("disallowed tone ir widget type %q", ""))
	}
	return nodeErr
}

func (p *toneIRJSONParser) validateBindingsObj(isAction bool, jsonDepth int) error {
	var bindErr error
	recordErr := func(err error) {
		if bindErr == nil {
			bindErr = err
		}
	}
	err := p.walkObject(jsonDepth, func(k []byte) error {
		switch {
		case isAction && string(k) == "paper_size":
			if p.peek() == '"' {
				pv, err := p.readSafeString(false)
				if err != nil {
					return err
				}
				if len(pv) > 0 && string(pv) != "A4" && string(pv) != "Letter" {
					recordErr(fmt.Errorf("tone ir action.paper_size %q must be A4 or Letter", string(pv)))
				}
				return nil
			}
		case hasSuffixFoldASCII(k, "field_key") || equalFoldASCII(k, "fieldkey"):
			if p.peek() == '"' {
				sv, err := p.readSafeString(false)
				if err != nil {
					return err
				}
				if len(sv) > 0 && !isValidFieldKeySeq(sv) {
					recordErr(fmt.Errorf("tone ir %s %q must use immutable fld_* key", string(k), string(sv)))
				}
				return nil
			}
		case equalFoldASCII(k, "filter_fields") || equalFoldASCII(k, "context_fields") ||
			equalFoldASCII(k, "field_keys") || equalFoldASCII(k, "fieldkeys"):
			if p.peek() == '[' {
				_, err := p.walkArray(jsonDepth+1, func(_ int) error {
					if p.peek() == '"' {
						if jsonDepth+2 > MaxToneBlockDepth+8 {
							return errors.New("tone ir depth limit exceeded")
						}
						sv, err := p.readSafeString(false)
						if err != nil {
							return err
						}
						if len(sv) > 0 && !isValidFieldKeySeq(sv) {
							recordErr(fmt.Errorf("tone ir %s entry %s must use immutable fld_* key", string(k), string(sv)))
						}
						return nil
					}
					if err := p.checkValueNoXSS(jsonDepth + 2); err != nil {
						return err
					}
					recordErr(fmt.Errorf("tone ir %s entry must use immutable fld_* key", string(k)))
					return nil
				})
				return err
			}
		case equalFoldASCII(k, "ontology_uri") || equalFoldASCII(k, "ontologyuri"):
			if p.peek() == '"' {
				sv, err := p.readSafeString(false)
				if err != nil {
					return err
				}
				if len(sv) > 0 && !isValidOntologyURISeq(sv) {
					recordErr(fmt.Errorf("tone ir %s %q must use canonical ontology://<ns>/<object_type> URI", string(k), string(sv)))
				}
				return nil
			}
			if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
				return err
			}
			recordErr(fmt.Errorf("tone ir %s must use canonical ontology://<ns>/<object_type> URI", string(k)))
			return nil
		case equalFoldASCII(k, "action_uri") || equalFoldASCII(k, "actionuri"):
			if p.peek() == '"' {
				sv, err := p.readSafeString(false)
				if err != nil {
					return err
				}
				if len(sv) > 0 && !isValidActionURISeq(sv) {
					recordErr(fmt.Errorf("tone ir %s %q must use canonical action://<ns>/<action_type> URI", string(k), string(sv)))
				}
				return nil
			}
			if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
				return err
			}
			recordErr(fmt.Errorf("tone ir %s must use canonical action://<ns>/<action_type> URI", string(k)))
			return nil
		case equalFoldASCII(k, "source") || equalFoldASCII(k, "data_source") || equalFoldASCII(k, "datasource"):
			if p.peek() == '"' {
				sv, err := p.readSafeString(false)
				if err != nil {
					return err
				}
				if hasPrefixFoldASCII(sv, 0, OntologyURIScheme) && !isValidOntologyURISeq(sv) {
					recordErr(fmt.Errorf("tone ir %s %q must use canonical ontology://<ns>/<object_type> URI", string(k), string(sv)))
				}
				return nil
			}
		case equalFoldASCII(k, "target") || equalFoldASCII(k, "action_target") || equalFoldASCII(k, "actiontarget"):
			if p.peek() == '"' {
				sv, err := p.readSafeString(false)
				if err != nil {
					return err
				}
				if hasPrefixFoldASCII(sv, 0, ActionURIScheme) && !isValidActionURISeq(sv) {
					recordErr(fmt.Errorf("tone ir %s %q must use canonical action://<ns>/<action_type> URI", string(k), string(sv)))
				}
				return nil
			}
		case equalFoldASCII(k, "columns") || equalFoldASCII(k, "metrics") || equalFoldASCII(k, "form_fields"):
			if p.peek() == '[' {
				_, err := p.walkArray(jsonDepth+1, func(_ int) error {
					if p.peek() != '{' {
						return p.checkValueNoXSS(jsonDepth + 2)
					}
					seenFK := false
					return p.walkObject(jsonDepth+2, func(ck []byte) error {
						if string(ck) == "field_key" {
							if seenFK {
								return errToneIRFallbackUnmarshal
							}
							seenFK = true
							if p.peek() == '"' {
								sv, err := p.readSafeString(false)
								if err != nil {
									return err
								}
								if len(sv) > 0 && !isValidFieldKeySeq(sv) {
									recordErr(fmt.Errorf("tone ir %s field_key %q must use immutable fld_* key", string(k), string(sv)))
								}
								return nil
							}
						}
						return p.checkValueNoXSS(jsonDepth + 3)
					})
				})
				return err
			}
		}
		return p.checkValueNoXSS(jsonDepth + 1)
	})
	if err != nil {
		return err
	}
	return bindErr
}

func (p *toneIRJSONParser) validateChartObj(jsonDepth int) error {
	var chartErr error
	seenCT := false
	err := p.walkObject(jsonDepth, func(k []byte) error {
		if string(k) == "chart_type" {
			if seenCT {
				return errToneIRFallbackUnmarshal
			}
			seenCT = true
			if p.peek() == '"' {
				sv, err := p.readSafeString(false)
				if err != nil {
					return err
				}
				if len(bytes.TrimSpace(sv)) > 0 && !IsValidToneChartType(string(sv)) && chartErr == nil {
					chartErr = fmt.Errorf("tone ir unsupported chart_type %q", string(sv))
				}
				return nil
			}
		}
		return p.checkValueNoXSS(jsonDepth + 1)
	})
	if err != nil {
		return err
	}
	return chartErr
}

func (p *toneIRJSONParser) validatePropsValue(propsDepth, jsonDepth int) error {
	if propsDepth > MaxToneBlockDepth+8 {
		return errors.New("tone ir props nesting exceeds limit")
	}
	switch p.peek() {
	case '{':
		var propErr error
		recordErr := func(err error) {
			if propErr == nil {
				propErr = err
			}
		}
		err := p.walkObject(jsonDepth, func(k []byte) error {
			switch classifyTonePropKey(k) {
			case 1:
				if p.peek() == '"' {
					sv, err := p.readSafeString(false)
					if err != nil {
						return err
					}
					if !isValidFieldKeySeq(sv) {
						recordErr(fmt.Errorf("tone ir props.%s %q must use immutable fld_* key", string(k), string(sv)))
					}
					return nil
				}
				if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
					return err
				}
				recordErr(fmt.Errorf("tone ir props.%s must use immutable fld_* key", string(k)))
				return nil
			case 2:
				if p.peek() != '[' {
					if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
						return err
					}
					recordErr(fmt.Errorf("tone ir props.%s must be an array of fld_* keys", string(k)))
					return nil
				}
				_, err := p.walkArray(jsonDepth+1, func(idx int) error {
					if p.peek() == '"' {
						if jsonDepth+2 > MaxToneBlockDepth+8 {
							return errors.New("tone ir depth limit exceeded")
						}
						sv, err := p.readSafeString(false)
						if err != nil {
							return err
						}
						if !isValidFieldKeySeq(sv) {
							recordErr(fmt.Errorf("tone ir props.%s[%d] %q must use immutable fld_* key", string(k), idx, string(sv)))
						}
						return nil
					}
					if err := p.checkValueNoXSS(jsonDepth + 2); err != nil {
						return err
					}
					recordErr(fmt.Errorf("tone ir props.%s[%d] must use immutable fld_* key", string(k), idx))
					return nil
				})
				return err
			case 3:
				if p.peek() == '"' {
					sv, err := p.readSafeString(false)
					if err != nil {
						return err
					}
					if len(bytes.TrimSpace(sv)) > 0 && !IsValidToneChartType(string(sv)) {
						recordErr(fmt.Errorf("tone ir props.%s unsupported chart_type %q", string(k), string(sv)))
					}
					return nil
				}
				return p.checkValueNoXSS(jsonDepth + 1)
			case 4:
				if p.peek() == '"' {
					sv, err := p.readSafeString(false)
					if err != nil {
						return err
					}
					if !isValidOntologyURISeq(sv) {
						recordErr(fmt.Errorf("tone ir props.%s %q must use canonical ontology://<ns>/<object_type> URI", string(k), string(sv)))
					}
					return nil
				}
				if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
					return err
				}
				recordErr(fmt.Errorf("tone ir props.%s must use canonical ontology://<ns>/<object_type> URI", string(k)))
				return nil
			case 5:
				if p.peek() == '"' {
					sv, err := p.readSafeString(false)
					if err != nil {
						return err
					}
					if !isValidActionURISeq(sv) {
						recordErr(fmt.Errorf("tone ir props.%s %q must use canonical action://<ns>/<action_type> URI", string(k), string(sv)))
					}
					return nil
				}
				if err := p.checkValueNoXSS(jsonDepth + 1); err != nil {
					return err
				}
				recordErr(fmt.Errorf("tone ir props.%s must use canonical action://<ns>/<action_type> URI", string(k)))
				return nil
			default:
				if err := p.validatePropsValue(propsDepth+1, jsonDepth+1); err != nil {
					if err == errToneIRFallbackUnmarshal {
						return err
					}
					recordErr(err)
				}
				return nil
			}
		})
		if err != nil {
			return err
		}
		return propErr
	case '[':
		var arrErr error
		_, err := p.walkArray(jsonDepth, func(_ int) error {
			if err := p.validatePropsValue(propsDepth+1, jsonDepth+1); err != nil {
				if err == errToneIRFallbackUnmarshal {
					return err
				}
				if arrErr == nil {
					arrErr = err
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		return arrErr
	default:
		return p.checkValueNoXSS(jsonDepth)
	}
}
