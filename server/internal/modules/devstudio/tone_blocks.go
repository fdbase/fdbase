package devstudio

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// ToneBlockType identifies one of the 14 canonical L1 Tone Blocks IR component types.
type ToneBlockType string

const (
	// ToneBlocksSchemaVersionV1 is the canonical schema version for Tone Blocks IR documents.
	ToneBlocksSchemaVersionV1 = "tone.blocks/v1"

	// Shell & navigation blocks
	BlockAppPage           ToneBlockType = "AppPage"
	BlockSplitMasterDetail ToneBlockType = "SplitMasterDetail"
	BlockTabsContainer     ToneBlockType = "TabsContainer"
	BlockPropertyDrawer    ToneBlockType = "PropertyDrawer"

	// Data-bound blocks (100% bound to immutable fld_* field_keys)
	BlockMetricStrip    ToneBlockType = "MetricStrip"
	BlockChartBlock     ToneBlockType = "ChartBlock"
	BlockDataGridBlock  ToneBlockType = "DataGridBlock"
	BlockKanbanBlock    ToneBlockType = "KanbanBlock"
	BlockFilterBarBlock ToneBlockType = "FilterBarBlock"
	BlockFormBlock      ToneBlockType = "FormBlock"

	// Human-AI collaboration & action blocks
	BlockDiffReviewBlock    ToneBlockType = "DiffReviewBlock"
	BlockApprovalActionCard ToneBlockType = "ApprovalActionCard"
	BlockExportDocButton    ToneBlockType = "ExportDocButton"
	BlockRunAgentButton     ToneBlockType = "RunAgentButton"

	// Structural safety guardrails
	MaxToneBlockDepth = 16
	MaxToneBlockCount = 200
)

var (
	// AllToneBlockTypes lists all 14 canonical L1 Tone Blocks IR types.
	AllToneBlockTypes = []ToneBlockType{
		BlockAppPage,
		BlockSplitMasterDetail,
		BlockTabsContainer,
		BlockPropertyDrawer,
		BlockMetricStrip,
		BlockChartBlock,
		BlockDataGridBlock,
		BlockKanbanBlock,
		BlockFilterBarBlock,
		BlockFormBlock,
		BlockDiffReviewBlock,
		BlockApprovalActionCard,
		BlockExportDocButton,
		BlockRunAgentButton,
	}

	validToneBlockTypes = map[ToneBlockType]bool{
		BlockAppPage:            true,
		BlockSplitMasterDetail:  true,
		BlockTabsContainer:      true,
		BlockPropertyDrawer:     true,
		BlockMetricStrip:        true,
		BlockChartBlock:         true,
		BlockDataGridBlock:      true,
		BlockKanbanBlock:        true,
		BlockFilterBarBlock:     true,
		BlockFormBlock:          true,
		BlockDiffReviewBlock:    true,
		BlockApprovalActionCard: true,
		BlockExportDocButton:    true,
		BlockRunAgentButton:     true,
	}

	dataBoundBlockTypes = map[ToneBlockType]bool{
		BlockMetricStrip:    true,
		BlockChartBlock:     true,
		BlockDataGridBlock:  true,
		BlockKanbanBlock:    true,
		BlockFilterBarBlock: true,
		BlockFormBlock:      true,
	}

	// validToneChartKinds enumerates Tone UI L3 zero-dependency SVG chart types.
	validToneChartKinds = map[string]bool{
		"LineArea":      true,
		"Bar":           true,
		"Combo":         true,
		"Donut":         true,
		"Funnel":        true,
		"Heatmap":       true,
		"MatrixHeatmap": true,
		"RadialGauge":   true,
		"BreakdownBar":  true,
	}

	// reImmutableFieldKey enforces immutable table_fields.field_key identifiers (fld_*)
	// so renaming display columns in the underlying table never breaks L1 apps.
	reImmutableFieldKey = regexp.MustCompile(`^fld_[a-zA-Z0-9_]{1,60}$`)

	// reBlockID validates stable block identifiers.
	reBlockID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
)

// IsValidToneBlockType reports whether t is one of the 14 canonical Tone Blocks IR types.
func IsValidToneBlockType(t ToneBlockType) bool {
	return validToneBlockTypes[t]
}

// IsValidFieldKey reports whether key satisfies the immutable `fld_*` identifier contract.
func IsValidFieldKey(key string) bool {
	return reImmutableFieldKey.MatchString(key)
}

// ToneBlocksDocument is the root declarative L1 Tone Blocks IR payload.
type ToneBlocksDocument struct {
	SchemaVersion string         `json:"schema_version"`
	ID            string         `json:"id,omitempty"`
	Title         string         `json:"title"`
	Description   string         `json:"description,omitempty"`
	Root          *ToneBlockNode `json:"root,omitempty"`
	Blocks        []ToneBlockNode `json:"blocks,omitempty"`
}

// ToneBlockNode represents a single declarative component node in a Tone Blocks IR tree.
type ToneBlockNode struct {
	ID       string           `json:"id"`
	Type     ToneBlockType    `json:"type"`
	Title    string           `json:"title,omitempty"`
	Binding  *ToneDataBinding `json:"binding,omitempty"`
	Chart    *ToneChartSpec   `json:"chart,omitempty"`
	Action   *ToneActionSpec  `json:"action,omitempty"`
	Props    map[string]any   `json:"props,omitempty"`
	Children []ToneBlockNode  `json:"children,omitempty"`
}

// ToneFieldRef binds a UI slot (metric, column, form input) to an immutable `fld_*` field_key.
type ToneFieldRef struct {
	FieldKey  string `json:"field_key"`
	Label     string `json:"label,omitempty"`
	Aggregate string `json:"aggregate,omitempty"` // sum | avg | count | min | max | latest
	Format    string `json:"format,omitempty"`    // currency | percent | number | date | text
	Required  bool   `json:"required,omitempty"`
	ReadOnly  bool   `json:"read_only,omitempty"`
}

// ToneDataBinding declaratively binds a data block to a table/view using immutable `fld_*` keys.
type ToneDataBinding struct {
	TableID         string         `json:"table_id,omitempty"`
	ViewID          string         `json:"view_id,omitempty"`
	RowFilterExpr   string         `json:"row_filter_expr,omitempty"`
	FieldKey        string         `json:"field_key,omitempty"`
	FieldKeys       []string       `json:"field_keys,omitempty"`
	GroupByFieldKey string         `json:"group_by_field_key,omitempty"`
	XFieldKey       string         `json:"x_field_key,omitempty"`
	YFieldKey       string         `json:"y_field_key,omitempty"`
	ValueFieldKey   string         `json:"value_field_key,omitempty"`
	Columns         []ToneFieldRef `json:"columns,omitempty"`
	Metrics         []ToneFieldRef `json:"metrics,omitempty"`
	FormFields      []ToneFieldRef `json:"form_fields,omitempty"`
	FilterFields    []string       `json:"filter_fields,omitempty"`
}

// ToneChartSpec configures a ChartBlock mapped directly to Tone UI L3 pure SVG charts.
type ToneChartSpec struct {
	ChartType string `json:"chart_type"` // LineArea | Bar | Combo | Donut | Funnel | Heatmap | MatrixHeatmap | RadialGauge | BreakdownBar
	Stacked   bool   `json:"stacked,omitempty"`
	ShowGrid  bool   `json:"show_grid,omitempty"`
}

// ToneActionSpec configures collaboration / action blocks (DiffReview, Approval, ExportDoc, RunAgent).
type ToneActionSpec struct {
	ApprovalKind   string   `json:"approval_kind,omitempty"`
	TemplateSlug   string   `json:"template_slug,omitempty"`
	PaperSize      string   `json:"paper_size,omitempty"` // A4 | Letter
	AgentProfile   string   `json:"agent_profile,omitempty"`
	PromptTemplate string   `json:"prompt_template,omitempty"`
	ContextFields  []string `json:"context_fields,omitempty"`
}

// ToneRenderModel is the normalized, validated representation produced for the Tone UI renderer.
type ToneRenderModel struct {
	SchemaVersion       string          `json:"schema_version"`
	Title               string          `json:"title"`
	BlockCount          int             `json:"block_count"`
	ReferencedTableIDs  []string        `json:"referenced_table_ids"`
	ReferencedFieldKeys []string        `json:"referenced_field_keys"`
	BlockTypesUsed      []ToneBlockType `json:"block_types_used"`
	Tree                []ToneBlockNode `json:"tree"`
}

// ParseAndValidateToneBlocksIR parses JSON into a ToneBlocksDocument and enforces all IR invariants.
func ParseAndValidateToneBlocksIR(raw []byte) (*ToneBlocksDocument, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: empty Tone Blocks IR payload", ErrInvalidToneBlocks)
	}
	var doc ToneBlocksDocument
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("%w: invalid JSON: %v", ErrInvalidToneBlocks, err)
	}
	if err := doc.Validate(); err != nil {
		return nil, err
	}
	return &doc, nil
}

// ValidateToneBlocksMap validates a generic JSON map representation (e.g., from app manifest_json).
func ValidateToneBlocksMap(m map[string]any) (*ToneBlocksDocument, error) {
	raw, err := json.Marshal(m)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal tone blocks map: %v", ErrInvalidToneBlocks, err)
	}
	return ParseAndValidateToneBlocksIR(raw)
}

// Validate checks every structural, type, chart, and immutable `fld_*` field_key invariant.
func (d *ToneBlocksDocument) Validate() error {
	_, err := BuildToneRenderModel(d)
	return err
}

// BuildToneRenderModel validates the document and compiles a normalized ToneRenderModel.
func BuildToneRenderModel(d *ToneBlocksDocument) (*ToneRenderModel, error) {
	if d == nil {
		return nil, fmt.Errorf("%w: document is nil", ErrInvalidToneBlocks)
	}

	schemaVer := strings.TrimSpace(d.SchemaVersion)
	if schemaVer == "" {
		schemaVer = ToneBlocksSchemaVersionV1
	} else if schemaVer != ToneBlocksSchemaVersionV1 {
		return nil, fmt.Errorf("%w: unsupported schema_version %q (expected %q)", ErrInvalidToneBlocks, schemaVer, ToneBlocksSchemaVersionV1)
	}

	var roots []ToneBlockNode
	if d.Root != nil {
		roots = append(roots, *d.Root)
	}
	if len(d.Blocks) > 0 {
		roots = append(roots, d.Blocks...)
	}
	if len(roots) == 0 {
		return nil, fmt.Errorf("%w: document must declare a root block or at least one block", ErrInvalidToneBlocks)
	}

	seenIDs := make(map[string]bool)
	tableSet := make(map[string]bool)
	fieldSet := make(map[string]bool)
	typeSet := make(map[ToneBlockType]bool)
	totalCount := 0

	var walk func(node *ToneBlockNode, depth int) error
	walk = func(node *ToneBlockNode, depth int) error {
		if depth > MaxToneBlockDepth {
			return fmt.Errorf("%w: block nesting exceeds max depth %d", ErrInvalidToneBlocks, MaxToneBlockDepth)
		}
		totalCount++
		if totalCount > MaxToneBlockCount {
			return fmt.Errorf("%w: total blocks exceed limit %d", ErrInvalidToneBlocks, MaxToneBlockCount)
		}

		id := strings.TrimSpace(node.ID)
		if id == "" || !reBlockID.MatchString(id) {
			return fmt.Errorf("%w: invalid block id %q", ErrInvalidToneBlocks, node.ID)
		}
		if seenIDs[id] {
			return fmt.Errorf("%w: duplicate block id %q", ErrInvalidToneBlocks, id)
		}
		seenIDs[id] = true

		if !IsValidToneBlockType(node.Type) {
			return fmt.Errorf("%w: block %q uses unsupported block type %q", ErrInvalidToneBlocks, id, node.Type)
		}
		typeSet[node.Type] = true

		// Validate data bindings and immutable field_key contract.
		boundKeys, err := validateNodeBinding(id, node)
		if err != nil {
			return err
		}
		for _, fk := range boundKeys {
			fieldSet[fk] = true
		}
		if node.Binding != nil && strings.TrimSpace(node.Binding.TableID) != "" {
			tableSet[strings.TrimSpace(node.Binding.TableID)] = true
		}

		// Validate any field_key references placed inside generic props so callers cannot bypass fld_* rules.
		propKeys, err := validatePropsFieldKeys(id, node.Props)
		if err != nil {
			return err
		}
		for _, fk := range propKeys {
			fieldSet[fk] = true
		}

		// Block-specific structural validation.
		switch node.Type {
		case BlockChartBlock:
			if node.Chart != nil && strings.TrimSpace(node.Chart.ChartType) != "" {
				if !validToneChartKinds[node.Chart.ChartType] {
					return fmt.Errorf("%w: block %q uses unsupported Tone L3 chart_type %q", ErrInvalidToneBlocks, id, node.Chart.ChartType)
				}
			}
		case BlockExportDocButton:
			if node.Action != nil && node.Action.PaperSize != "" {
				if node.Action.PaperSize != "A4" && node.Action.PaperSize != "Letter" {
					return fmt.Errorf("%w: block %q paper_size %q must be A4 or Letter", ErrInvalidToneBlocks, id, node.Action.PaperSize)
				}
			}
		}

		if node.Action != nil {
			for _, fk := range node.Action.ContextFields {
				if !IsValidFieldKey(fk) {
					return fmt.Errorf("%w: block %q action.context_fields entry %q must be an immutable field_key (fld_*)", ErrInvalidToneBlocks, id, fk)
				}
				fieldSet[fk] = true
			}
		}

		for i := range node.Children {
			if err := walk(&node.Children[i], depth+1); err != nil {
				return err
			}
		}
		return nil
	}

	for i := range roots {
		if err := walk(&roots[i], 1); err != nil {
			return nil, err
		}
	}

	tableIDs := make([]string, 0, len(tableSet))
	for k := range tableSet {
		tableIDs = append(tableIDs, k)
	}
	sort.Strings(tableIDs)

	fieldKeys := make([]string, 0, len(fieldSet))
	for k := range fieldSet {
		fieldKeys = append(fieldKeys, k)
	}
	sort.Strings(fieldKeys)

	typesUsed := make([]ToneBlockType, 0, len(typeSet))
	for k := range typeSet {
		typesUsed = append(typesUsed, k)
	}
	sort.Slice(typesUsed, func(i, j int) bool { return typesUsed[i] < typesUsed[j] })

	return &ToneRenderModel{
		SchemaVersion:       schemaVer,
		Title:               strings.TrimSpace(d.Title),
		BlockCount:          totalCount,
		ReferencedTableIDs:  tableIDs,
		ReferencedFieldKeys: fieldKeys,
		BlockTypesUsed:      typesUsed,
		Tree:                roots,
	}, nil
}

func validateNodeBinding(blockID string, node *ToneBlockNode) ([]string, error) {
	b := node.Binding
	if b == nil {
		if dataBoundBlockTypes[node.Type] {
			return nil, fmt.Errorf("%w: data block %q (%s) requires a binding with immutable fld_* field_key(s)", ErrInvalidToneBlocks, blockID, node.Type)
		}
		return nil, nil
	}

	var keys []string
	checkKey := func(slot, key string) error {
		if key == "" {
			return nil
		}
		if !IsValidFieldKey(key) {
			return fmt.Errorf("%w: block %q %s %q must use immutable field_key format fld_* (display names are forbidden)", ErrInvalidToneBlocks, blockID, slot, key)
		}
		keys = append(keys, key)
		return nil
	}

	if err := checkKey("binding.field_key", b.FieldKey); err != nil {
		return nil, err
	}
	if err := checkKey("binding.group_by_field_key", b.GroupByFieldKey); err != nil {
		return nil, err
	}
	if err := checkKey("binding.x_field_key", b.XFieldKey); err != nil {
		return nil, err
	}
	if err := checkKey("binding.y_field_key", b.YFieldKey); err != nil {
		return nil, err
	}
	if err := checkKey("binding.value_field_key", b.ValueFieldKey); err != nil {
		return nil, err
	}
	for i, fk := range b.FieldKeys {
		if !IsValidFieldKey(fk) {
			return nil, fmt.Errorf("%w: block %q binding.field_keys[%d] %q must use immutable field_key format fld_*", ErrInvalidToneBlocks, blockID, i, fk)
		}
		keys = append(keys, fk)
	}
	for i, fk := range b.FilterFields {
		if !IsValidFieldKey(fk) {
			return nil, fmt.Errorf("%w: block %q binding.filter_fields[%d] %q must use immutable field_key format fld_*", ErrInvalidToneBlocks, blockID, i, fk)
		}
		keys = append(keys, fk)
	}
	for i, col := range b.Columns {
		if !IsValidFieldKey(col.FieldKey) {
			return nil, fmt.Errorf("%w: block %q binding.columns[%d].field_key %q must use immutable field_key format fld_*", ErrInvalidToneBlocks, blockID, i, col.FieldKey)
		}
		keys = append(keys, col.FieldKey)
	}
	for i, m := range b.Metrics {
		if !IsValidFieldKey(m.FieldKey) {
			return nil, fmt.Errorf("%w: block %q binding.metrics[%d].field_key %q must use immutable field_key format fld_*", ErrInvalidToneBlocks, blockID, i, m.FieldKey)
		}
		keys = append(keys, m.FieldKey)
	}
	for i, ff := range b.FormFields {
		if !IsValidFieldKey(ff.FieldKey) {
			return nil, fmt.Errorf("%w: block %q binding.form_fields[%d].field_key %q must use immutable field_key format fld_*", ErrInvalidToneBlocks, blockID, i, ff.FieldKey)
		}
		keys = append(keys, ff.FieldKey)
	}

	if dataBoundBlockTypes[node.Type] && len(keys) == 0 {
		return nil, fmt.Errorf("%w: data block %q (%s) must bind at least one immutable fld_* field_key", ErrInvalidToneBlocks, blockID, node.Type)
	}

	// Specific block invariants:
	if node.Type == BlockKanbanBlock && b.GroupByFieldKey == "" {
		return nil, fmt.Errorf("%w: KanbanBlock %q requires binding.group_by_field_key (fld_*)", ErrInvalidToneBlocks, blockID)
	}

	return keys, nil
}

// validatePropsFieldKeys catches any field_key / fieldKey / field_keys placed directly in node.Props.
func validatePropsFieldKeys(blockID string, props map[string]any) ([]string, error) {
	if len(props) == 0 {
		return nil, nil
	}
	var keys []string
	var inspect func(prefix string, v any) error
	inspect = func(prefix string, v any) error {
		switch val := v.(type) {
		case map[string]any:
			for k, child := range val {
				lk := strings.ToLower(k)
				path := k
				if prefix != "" {
					path = prefix + "." + k
				}
				if lk == "field_key" || lk == "fieldkey" || lk == "group_by_field_key" || lk == "x_field_key" || lk == "y_field_key" || lk == "value_field_key" {
					s, ok := child.(string)
					if !ok || !IsValidFieldKey(s) {
						return fmt.Errorf("%w: block %q props.%s %v must use immutable field_key format fld_*", ErrInvalidToneBlocks, blockID, path, child)
					}
					keys = append(keys, s)
					continue
				}
				if lk == "field_keys" || lk == "fieldkeys" || lk == "filter_fields" {
					arr, ok := child.([]any)
					if !ok {
						return fmt.Errorf("%w: block %q props.%s must be an array of fld_* keys", ErrInvalidToneBlocks, blockID, path)
					}
					for idx, item := range arr {
						s, ok := item.(string)
						if !ok || !IsValidFieldKey(s) {
							return fmt.Errorf("%w: block %q props.%s[%d] %v must use immutable field_key format fld_*", ErrInvalidToneBlocks, blockID, path, idx, item)
						}
						keys = append(keys, s)
					}
					continue
				}
				if err := inspect(path, child); err != nil {
					return err
				}
			}
		case []any:
			for idx, item := range val {
				if err := inspect(fmt.Sprintf("%s[%d]", prefix, idx), item); err != nil {
					return err
				}
			}
		}
		return nil
	}

	if err := inspect("", props); err != nil {
		return nil, err
	}
	return keys, nil
}
