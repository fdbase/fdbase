package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Takeover & Shadow Diff constants.
const (
	EventBaseTableCutover = "base.table.cutover"

	SettingsKeyTakeoverLastReconcile = "takeover_last_reconcile"
	SettingsKeyTakeoverAudit         = "takeover_audit"

	DiffDimensionRowParity           = "row_parity"
	DiffDimensionRelationIntegrity   = "relation_integrity"
	DiffDimensionFormulaHealth       = "formula_health"
	DiffDimensionAttachmentIntegrity = "attachment_integrity"

	DiffStatusPass = "pass"
	DiffStatusWarn = "warn"
	DiffStatusFail = "fail"

	TakeoverDiscoverStatusDiscovered = "discovered"
	TakeoverDiscoverStatusPreflight  = "preflight_only"

	CutoverStatusCompleted     = "cutover_completed"
	CutoverStatusAlreadyNative = "already_native"

	DefaultFeishuConnectorSlug    = "ext-conn-feishu-bitable"
	DefaultTakeoverSampleLimit    = 500
	MaxTakeoverSampleLimit        = 2000
	DefaultTakeoverMaxSampleDiffs = 20
	MaxTakeoverMaxSampleDiffs     = 100
	MinCutoverReadinessScore      = 95
)

// Sentinel takeover errors.
var (
	ErrTakeoverNotReady           = errors.New("tables: table is not ready for cutover")
	ErrTakeoverSidecarUnavailable = errors.New("tables: takeover connector sidecar unavailable")
)

// TakeoverNotReadyError wraps ErrTakeoverNotReady with the latest ShadowDiffReport details.
type TakeoverNotReadyError struct {
	ReadinessScore int               `json:"readiness_score"`
	Report         *ShadowDiffReport `json:"report,omitempty"`
	Message        string            `json:"message"`
}

func (e *TakeoverNotReadyError) Error() string {
	if e == nil {
		return ErrTakeoverNotReady.Error()
	}
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return fmt.Sprintf("%s (readiness_score=%d)", ErrTakeoverNotReady.Error(), e.ReadinessScore)
}

func (e *TakeoverNotReadyError) Unwrap() error { return ErrTakeoverNotReady }

// TakeoverSourceStats is the shared SSOT statistics contract between external connector sidecars
// (e.g. ext-conn-feishu-bitable `shadow_stats` / `connector.reconcile_stats`), the Shadow Diff
// reconcile engine, and the Web Takeover Wizard.
type TakeoverSourceStats struct {
	RecordCount          int64  `json:"record_count"`
	FieldCount           int    `json:"field_count,omitempty"`
	RelationFieldCount   int    `json:"relation_field_count,omitempty"`
	FormulaFieldCount    int    `json:"formula_field_count,omitempty"`
	AttachmentCount      int64  `json:"attachment_count,omitempty"`
	SampledRows          int    `json:"sampled_rows,omitempty"`
	SampleChecksumSHA256 string `json:"sample_checksum_sha256,omitempty"`
	SourceAppToken       string `json:"source_app_token,omitempty"`
	SourceTableID        string `json:"source_table_id,omitempty"`
	CollectedAt          string `json:"collected_at,omitempty"`
}

// ParsedFeishuURLRef describes a read-only statically parsed Feishu/Lark Bitable or Wiki URL.
type ParsedFeishuURLRef struct {
	Kind      string `json:"kind"` // "base" | "wiki"
	AppToken  string `json:"app_token,omitempty"`
	WikiToken string `json:"wiki_token,omitempty"`
	TableID   string `json:"table_id,omitempty"`
	ViewID    string `json:"view_id,omitempty"`
	Host      string `json:"host,omitempty"`
}

// TakeoverDiscoveredField describes one external field normalized to FDBase canonical field types.
type TakeoverDiscoveredField struct {
	FieldKey      string                         `json:"field_key"`
	SourceFieldID string                         `json:"source_field_id,omitempty"`
	Name          string                         `json:"name"`
	Type          string                         `json:"type"`
	SourceType    string                         `json:"source_type,omitempty"`
	Required      bool                           `json:"required,omitempty"`
	Primary       bool                           `json:"primary,omitempty"`
	ReadOnly      bool                           `json:"read_only,omitempty"`
	Description   string                         `json:"description,omitempty"`
	Options       []extsdk.FieldOptionDescriptor `json:"options,omitempty"`
	Relation      *extsdk.FieldRelationMeta      `json:"relation,omitempty"`
	CurrencyCode  string                         `json:"currency_code,omitempty"`
	Precision     int                            `json:"precision,omitempty"`
}

// TakeoverSuggestedView recommends one of FDBase's 7 canonical views based on discovered fields.
type TakeoverSuggestedView struct {
	Name        string         `json:"name"`
	Kind        string         `json:"kind"`
	Recommended bool           `json:"recommended"`
	Reason      string         `json:"reason,omitempty"`
	Config      map[string]any `json:"config,omitempty"`
}

// TakeoverDiscoveredTable holds a normalized table descriptor returned by schema discovery.
type TakeoverDiscoveredTable struct {
	SourceTable     string                    `json:"source_table"`
	SourceAppID     string                    `json:"source_app_id,omitempty"`
	Name            string                    `json:"name"`
	Description     string                    `json:"description,omitempty"`
	PrimaryKeyField string                    `json:"primary_key_field,omitempty"`
	CursorField     string                    `json:"cursor_field,omitempty"`
	EstimatedRows   int64                     `json:"estimated_rows"`
	Fields          []TakeoverDiscoveredField `json:"fields"`
	SuggestedViews  []TakeoverSuggestedView   `json:"suggested_views"`
	ShadowStats     *TakeoverSourceStats      `json:"shadow_stats,omitempty"`
}

// DiscoverTakeoverResult is the structured output of POST /api/v1/tables/takeover/discover.
type DiscoverTakeoverResult struct {
	Status              string                    `json:"status"`
	SourceSystem        string                    `json:"source_system"`
	ConnectorInstanceID string                    `json:"connector_instance_id,omitempty"`
	ConnectorSlug       string                    `json:"connector_slug,omitempty"`
	SourceAppID         string                    `json:"source_app_id,omitempty"`
	SidecarAvailable    bool                      `json:"sidecar_available"`
	SidecarError        string                    `json:"sidecar_error,omitempty"`
	ParsedRef           *ParsedFeishuURLRef       `json:"parsed_ref,omitempty"`
	Tables              []TakeoverDiscoveredTable `json:"tables"`
	Fields              []TakeoverDiscoveredField `json:"fields"`
	SuggestedViews      []TakeoverSuggestedView   `json:"suggested_views"`
	EstimatedRows       int64                     `json:"estimated_rows"`
	ShadowStats         *TakeoverSourceStats      `json:"shadow_stats,omitempty"`
	DiscoveredAt        time.Time                 `json:"discovered_at"`
}

// TakeoverDiscoveryRequest is the decoupled request passed to TakeoverSchemaDiscoverer.
type TakeoverDiscoveryRequest struct {
	OrgID               string           `json:"org_id,omitempty"`
	SpaceID             string           `json:"space_id,omitempty"`
	SpaceSlug           string           `json:"space_slug,omitempty"`
	ConnectorInstanceID string           `json:"connector_instance_id,omitempty"`
	ConnectorSlug       string           `json:"connector_slug,omitempty"`
	SourceURL           string           `json:"source_url,omitempty"`
	SourceTable         string           `json:"source_table,omitempty"`
	IncludeViews        bool             `json:"include_views,omitempty"`
	Config              map[string]any   `json:"config,omitempty"`
	Principal           extsdk.Principal `json:"-"`
}

// TakeoverSchemaDiscoverer decouples tables from connectors/Vault/wire sidecars.
// Implementations MUST decrypt Vault secrets strictly in memory, never echo them, and scrub errors.
type TakeoverSchemaDiscoverer interface {
	DiscoverSchema(ctx context.Context, req TakeoverDiscoveryRequest) (*extsdk.DiscoverSchemaResponse, error)
}

// TakeoverSchemaDiscovererFunc adapts a function into a TakeoverSchemaDiscoverer.
type TakeoverSchemaDiscovererFunc func(ctx context.Context, req TakeoverDiscoveryRequest) (*extsdk.DiscoverSchemaResponse, error)

// DiscoverSchema invokes fn or returns ErrTakeoverSidecarUnavailable if nil.
func (fn TakeoverSchemaDiscovererFunc) DiscoverSchema(ctx context.Context, req TakeoverDiscoveryRequest) (*extsdk.DiscoverSchemaResponse, error) {
	if fn == nil {
		return nil, ErrTakeoverSidecarUnavailable
	}
	return fn(ctx, req)
}

var storeTakeoverDiscoverers sync.Map // map[*Store]TakeoverSchemaDiscoverer

// SetTakeoverSchemaDiscoverer attaches (or detaches when nil) a TakeoverSchemaDiscoverer on s.
func (s *Store) SetTakeoverSchemaDiscoverer(d TakeoverSchemaDiscoverer) {
	if s == nil {
		return
	}
	if d == nil {
		storeTakeoverDiscoverers.Delete(s)
		return
	}
	storeTakeoverDiscoverers.Store(s, d)
}

// TakeoverSchemaDiscoverer returns the attached TakeoverSchemaDiscoverer on s, or nil if unset.
func (s *Store) TakeoverSchemaDiscoverer() TakeoverSchemaDiscoverer {
	if s == nil {
		return nil
	}
	if v, ok := storeTakeoverDiscoverers.Load(s); ok {
		if d, ok := v.(TakeoverSchemaDiscoverer); ok {
			return d
		}
	}
	return nil
}

// ShadowDiffSample identifies one concrete discrepancy observed during a Shadow Diff check.
type ShadowDiffSample struct {
	RecordID string `json:"record_id,omitempty"`
	FieldKey string `json:"field_key,omitempty"`
	Reason   string `json:"reason"`
	Expected any    `json:"expected,omitempty"`
	Actual   any    `json:"actual,omitempty"`
}

// ShadowDiffCheck captures the score, counts, and sample anomalies for one reconciliation dimension.
type ShadowDiffCheck struct {
	Dimension   string             `json:"dimension"`
	Status      string             `json:"status"`
	Score       int                `json:"score"`
	Expected    int64              `json:"expected"`
	Actual      int64              `json:"actual"`
	Message     string             `json:"message"`
	SampleDiffs []ShadowDiffSample `json:"sample_diffs,omitempty"`
}

// ShadowDiffReport is the structured 4-dimension reconciliation output for zero-downtime takeover.
type ShadowDiffReport struct {
	TableID         string               `json:"table_id"`
	BackingMode     string               `json:"backing_mode"`
	StorageTier     string               `json:"storage_tier,omitempty"`
	ReadinessScore  int                  `json:"readiness_score"`
	ReadyForCutover bool                 `json:"ready_for_cutover"`
	CheckedAt       time.Time            `json:"checked_at"`
	SourceStats     *TakeoverSourceStats `json:"source_stats,omitempty"`
	Checks          []ShadowDiffCheck    `json:"checks"`
	Summary         string               `json:"summary"`
}

// ReconcileTakeoverInput configures Store.ReconcileTableTakeover.
type ReconcileTakeoverInput struct {
	SourceStats    *TakeoverSourceStats `json:"source_stats,omitempty"`
	SampleLimit    int                  `json:"sample_limit,omitempty"`
	MaxSampleDiffs int                  `json:"max_sample_diffs,omitempty"`
}

// TakeoverAuditSnapshot is durably persisted in table Settings["takeover_audit"] upon cutover.
type TakeoverAuditSnapshot struct {
	CutoverAt             time.Time `json:"cutover_at"`
	PreviousBackingMode   string    `json:"previous_backing_mode"`
	PreviousConnectorSlug string    `json:"previous_connector_slug"`
	ReconcileScore        int       `json:"reconcile_score"`
	ReadyForCutover       bool      `json:"ready_for_cutover"`
	Forced                bool      `json:"forced,omitempty"`
	ForceReason           string    `json:"force_reason,omitempty"`
	ActorID               string    `json:"actor_id"`
	ActorType             string    `json:"actor_type,omitempty"`
}

// CutoverTableInput configures Store.CutoverTableToNative.
type CutoverTableInput struct {
	Force         bool                 `json:"force,omitempty"`
	Reason        string               `json:"reason,omitempty"`
	ConnectorSlug string               `json:"connector_slug,omitempty"`
	SourceStats   *TakeoverSourceStats `json:"source_stats,omitempty"`
}

// CutoverTableResult is returned by Store.CutoverTableToNative.
type CutoverTableResult struct {
	TableID       string                 `json:"table_id"`
	Status        string                 `json:"status"`
	AlreadyNative bool                   `json:"already_native"`
	BackingMode   string                 `json:"backing_mode"`
	Audit         *TakeoverAuditSnapshot `json:"audit,omitempty"`
	Table         Table                  `json:"table"`
	Message       string                 `json:"message"`
}

var forbiddenTakeoverConfigKeys = map[string]bool{
	"password": true, "passwd": true, "basic_password": true,
	"api_key": true, "apikey": true, "app_secret": true,
	"bearer_token": true, "access_token": true, "tenant_access_token": true,
	"refresh_token": true, "client_secret": true, "secret": true,
	"secret_key": true, "secret_access_key": true, "aws_secret_access_key": true,
	"session_token": true, "private_key": true, "token": true, "dsn": true,
}

// RejectPlaintextTakeoverConfigSecrets blocks callers from smuggling raw credentials inside config maps.
func RejectPlaintextTakeoverConfigSecrets(cfg map[string]any) error {
	for k := range cfg {
		if forbiddenTakeoverConfigKeys[strings.ToLower(strings.TrimSpace(k))] {
			return fmt.Errorf("%w: config key %q is a secret and must be stored in connector Vault secrets, not request config", ErrInvalid, k)
		}
	}
	return nil
}

// ParseFeishuTakeoverURL safely performs a read-only parse of a Feishu/Lark Bitable or Wiki URL,
// rejecting non-HTTPS schemes, embedded credentials, IP/private hosts, and non-official domains.
func ParseFeishuTakeoverURL(rawURL string) (ParsedFeishuURLRef, error) {
	s := strings.TrimSpace(rawURL)
	if s == "" || len(s) > 2048 {
		return ParsedFeishuURLRef{}, fmt.Errorf("%w: source_url must be 1..2048 bytes", ErrInvalid)
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return ParsedFeishuURLRef{}, fmt.Errorf("%w: source_url contains control characters", ErrInvalid)
		}
	}
	u, err := url.Parse(s)
	if err != nil || u.Hostname() == "" {
		return ParsedFeishuURLRef{}, fmt.Errorf("%w: invalid source_url", ErrInvalid)
	}
	if u.User != nil {
		return ParsedFeishuURLRef{}, fmt.Errorf("%w: source_url must not contain embedded credentials", ErrInvalid)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return ParsedFeishuURLRef{}, fmt.Errorf("%w: feishu/lark URL must use https:// scheme", ErrInvalid)
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if net.ParseIP(host) != nil || !isAllowedFeishuHost(host) {
		return ParsedFeishuURLRef{}, fmt.Errorf("%w: host %q is not an official feishu.cn or larksuite.com domain", ErrInvalid, host)
	}

	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	q := u.Query()
	tableID, viewID := strings.TrimSpace(q.Get("table")), strings.TrimSpace(q.Get("view"))
	for i := 0; i < len(parts)-1; i++ {
		seg, tok := strings.ToLower(strings.TrimSpace(parts[i])), strings.TrimSpace(parts[i+1])
		if tok == "" {
			continue
		}
		if seg == "base" {
			return ParsedFeishuURLRef{Kind: "base", AppToken: tok, TableID: tableID, ViewID: viewID, Host: host}, nil
		}
		if seg == "wiki" {
			return ParsedFeishuURLRef{Kind: "wiki", WikiToken: tok, TableID: tableID, ViewID: viewID, Host: host}, nil
		}
	}
	return ParsedFeishuURLRef{}, fmt.Errorf("%w: URL path %q must contain /base/{app_token} or /wiki/{wiki_token}", ErrInvalid, u.Path)
}

func isAllowedFeishuHost(host string) bool {
	return host == "feishu.cn" || strings.HasSuffix(host, ".feishu.cn") ||
		host == "larksuite.com" || strings.HasSuffix(host, ".larksuite.com")
}

// BuildSuggestedSevenViews generates a complete 7-view configuration tailored to the discovered fields.
func BuildSuggestedSevenViews(fields []TakeoverDiscoveredField) []TakeoverSuggestedView {
	var firstSelect, firstDate, secondDate, firstAttachment, firstNumeric string
	for _, f := range fields {
		switch NormalizeFieldType(f.Type) {
		case FieldTypeSingleSelect:
			if firstSelect == "" {
				firstSelect = f.FieldKey
			}
		case FieldTypeDate, FieldTypeDateTime:
			if firstDate == "" {
				firstDate = f.FieldKey
			} else if secondDate == "" {
				secondDate = f.FieldKey
			}
		case FieldTypeAttachment:
			if firstAttachment == "" {
				firstAttachment = f.FieldKey
			}
		case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent:
			if firstNumeric == "" {
				firstNumeric = f.FieldKey
			}
		}
	}

	optMap := func(k, v string) map[string]any {
		m := map[string]any{}
		if v != "" {
			m[k] = v
		}
		return m
	}
	ganttCfg := map[string]any{}
	if firstDate != "" {
		ganttCfg["start_field"] = firstDate
		ganttCfg["end_field"] = firstDate
		if secondDate != "" {
			ganttCfg["end_field"] = secondDate
		}
	}
	dashCfg := map[string]any{"metric": "count"}
	if firstNumeric != "" {
		dashCfg["metric"] = "sum"
		dashCfg["metric_field"] = firstNumeric
	}
	if firstSelect != "" {
		dashCfg["group_by_field"] = firstSelect
	}

	return []TakeoverSuggestedView{
		{Name: "Default Grid", Kind: ViewKindGrid, Recommended: true, Reason: "Full spreadsheet view with inline editing, filters, and formulas", Config: map[string]any{}},
		{Name: "Kanban Board", Kind: ViewKindKanban, Recommended: firstSelect != "", Reason: pickStr(firstSelect != "", "Grouped by select field "+firstSelect, "Add a single_select status field to group cards"), Config: optMap("group_by_field", firstSelect)},
		{Name: "Calendar Schedule", Kind: ViewKindCalendar, Recommended: firstDate != "", Reason: pickStr(firstDate != "", "Mapped to date field "+firstDate, "Add a date/datetime field to plot records on calendar"), Config: optMap("date_field", firstDate)},
		{Name: "Gallery Cards", Kind: ViewKindGallery, Recommended: firstAttachment != "", Reason: pickStr(firstAttachment != "", "Visual cards backed by attachment field "+firstAttachment, "Visual card layout for browsing records"), Config: optMap("cover_field", firstAttachment)},
		{Name: "Intake Form", Kind: ViewKindForm, Recommended: len(fields) > 0, Reason: "Collect new submissions directly into the native table", Config: map[string]any{}},
		{Name: "Gantt Timeline", Kind: ViewKindGantt, Recommended: firstDate != "", Reason: pickStr(firstDate != "", "Timeline scheduled from "+firstDate, "Add start/end date fields to activate Gantt bars"), Config: ganttCfg},
		{Name: "KPI Dashboard", Kind: ViewKindDashboard, Recommended: firstNumeric != "" || firstSelect != "", Reason: pickStr(firstNumeric != "", "Live KPI rollups over "+firstNumeric, "Overview metrics and group distribution"), Config: dashCfg},
	}
}

func pickStr(cond bool, whenTrue, whenFalse string) string {
	if cond {
		return whenTrue
	}
	return whenFalse
}

// NormalizeDiscoveredSchema converts a raw sidecar DiscoverSchemaResponse into the canonical
// DiscoverTakeoverResult with NormalizeFieldType mapping, 7-view suggestions, and shadow_stats.
func NormalizeDiscoveredSchema(
	raw *extsdk.DiscoverSchemaResponse,
	parsed *ParsedFeishuURLRef,
	connectorInstanceID, connectorSlug string,
) DiscoverTakeoverResult {
	out := DiscoverTakeoverResult{
		Status:              TakeoverDiscoverStatusDiscovered,
		ConnectorInstanceID: strings.TrimSpace(connectorInstanceID),
		ConnectorSlug:       strings.TrimSpace(connectorSlug),
		SidecarAvailable:    true,
		ParsedRef:           parsed,
		Tables:              []TakeoverDiscoveredTable{},
		Fields:              []TakeoverDiscoveredField{},
		SuggestedViews:      BuildSuggestedSevenViews(nil),
		DiscoveredAt:        time.Now().UTC(),
	}
	if raw == nil {
		return out
	}
	out.SourceSystem = strings.TrimSpace(raw.SourceSystem)
	out.SourceAppID = strings.TrimSpace(raw.SourceAppID)
	if !raw.DiscoveredAt.IsZero() {
		out.DiscoveredAt = raw.DiscoveredAt.UTC()
	}

	out.Tables = make([]TakeoverDiscoveredTable, 0, len(raw.Tables))
	for _, tbl := range raw.Tables {
		normFields := make([]TakeoverDiscoveredField, 0, len(tbl.Fields))
		relCount, formulaCount := 0, 0
		for _, f := range tbl.Fields {
			canonType := NormalizeFieldType(f.Type)
			if !IsValidFieldType(canonType) {
				canonType = FieldTypeText
			}
			if canonType == FieldTypeLink {
				relCount++
			}
			if IsComputedFieldType(canonType) {
				formulaCount++
			}
			normFields = append(normFields, TakeoverDiscoveredField{
				FieldKey: strings.TrimSpace(f.Key), SourceFieldID: strings.TrimSpace(f.SourceFieldID),
				Name: strings.TrimSpace(f.Name), Type: canonType, SourceType: strings.TrimSpace(f.SourceType),
				Required: f.Required, Primary: f.Primary, ReadOnly: f.ReadOnly, Description: strings.TrimSpace(f.Description),
				Options: f.Options, Relation: f.Relation, CurrencyCode: strings.TrimSpace(f.CurrencyCode), Precision: f.Precision,
			})
		}

		stats := extractShadowStatsFromMetadata(tbl.Metadata, len(normFields), relCount, formulaCount, tbl.SourceAppID, tbl.SourceTable)
		estRows := int64(0)
		if stats != nil && stats.RecordCount > 0 {
			estRows = stats.RecordCount
		}
		out.Tables = append(out.Tables, TakeoverDiscoveredTable{
			SourceTable: strings.TrimSpace(tbl.SourceTable), SourceAppID: strings.TrimSpace(tbl.SourceAppID),
			Name: strings.TrimSpace(tbl.Name), Description: strings.TrimSpace(tbl.Description),
			PrimaryKeyField: strings.TrimSpace(tbl.PrimaryKeyField), CursorField: strings.TrimSpace(tbl.CursorField),
			EstimatedRows: estRows, Fields: normFields, SuggestedViews: BuildSuggestedSevenViews(normFields), ShadowStats: stats,
		})
	}
	if len(out.Tables) > 0 {
		p := out.Tables[0]
		out.Fields, out.SuggestedViews, out.EstimatedRows, out.ShadowStats = p.Fields, p.SuggestedViews, p.EstimatedRows, p.ShadowStats
		if out.SourceAppID == "" {
			out.SourceAppID = p.SourceAppID
		}
	}
	return out
}

func extractShadowStatsFromMetadata(meta map[string]any, fieldCount, relCount, formulaCount int, appID, tableID string) *TakeoverSourceStats {
	stats := &TakeoverSourceStats{
		FieldCount: fieldCount, RelationFieldCount: relCount, FormulaFieldCount: formulaCount,
		SourceAppToken: strings.TrimSpace(appID), SourceTableID: strings.TrimSpace(tableID),
	}
	if len(meta) == 0 {
		return stats
	}
	if rawSS, ok := meta["shadow_stats"]; ok && rawSS != nil {
		if b, err := json.Marshal(rawSS); err == nil {
			var decoded TakeoverSourceStats
			if err := json.Unmarshal(b, &decoded); err == nil {
				if decoded.FieldCount == 0 {
					decoded.FieldCount = fieldCount
				}
				if decoded.RelationFieldCount == 0 {
					decoded.RelationFieldCount = relCount
				}
				if decoded.FormulaFieldCount == 0 {
					decoded.FormulaFieldCount = formulaCount
				}
				if decoded.SourceAppToken == "" {
					decoded.SourceAppToken = strings.TrimSpace(appID)
				}
				if decoded.SourceTableID == "" {
					decoded.SourceTableID = strings.TrimSpace(tableID)
				}
				return &decoded
			}
		}
	}
	for _, k := range []string{"record_count", "estimated_rows", "row_count"} {
		if n, ok := anyToInt64(meta[k]); ok && n >= 0 {
			stats.RecordCount = n
			break
		}
	}
	if n, ok := anyToInt64(meta["attachment_count"]); ok && n >= 0 {
		stats.AttachmentCount = n
	}
	if v, ok := meta["sample_checksum_sha256"].(string); ok {
		stats.SampleChecksumSHA256 = strings.TrimSpace(v)
	}
	if n, ok := anyToInt64(meta["sampled_rows"]); ok && n >= 0 {
		stats.SampledRows = int(n)
	}
	return stats
}

// GetTableSettings reads the persisted table-level settings map (including takeover_last_reconcile
// and takeover_audit) from the table's views configuration.
func (s *Store) GetTableSettings(ctx context.Context, tableID string) (map[string]any, error) {
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return nil, err
	}
	return extractTableSettings(schema.Views), nil
}

func extractTableSettings(views []View) map[string]any {
	out := make(map[string]any)
	for _, v := range views {
		if sub, ok := v.Config["settings"].(map[string]any); ok {
			for k, val := range sub {
				if _, exists := out[k]; !exists {
					out[k] = val
				}
			}
		}
	}
	return out
}

func patchTableSettingsTx(ctx context.Context, tx pgx.Tx, tableID string, patch map[string]any) error {
	if len(patch) == 0 {
		return nil
	}
	var viewID string
	var rawCfg []byte
	err := tx.QueryRow(ctx, `
		SELECT id::text, config FROM table_views
		WHERE table_id = $1::uuid ORDER BY position ASC, created_at ASC LIMIT 1 FOR UPDATE
	`, tableID).Scan(&viewID, &rawCfg)
	if errors.Is(err, pgx.ErrNoRows) {
		_, insErr := insertViewTx(ctx, tx, tableID, "Default Grid", ViewKindGrid, map[string]any{"settings": cloneMap(patch)}, 0)
		return insErr
	}
	if err != nil {
		return mapPGError(err)
	}
	cfg := decodeJSONMap(rawCfg)
	settings, _ := cfg["settings"].(map[string]any)
	if settings == nil {
		settings = make(map[string]any)
	}
	for k, v := range patch {
		settings[k] = v
	}
	cfg["settings"] = settings
	cfgBytes, err := json.Marshal(cfg)
	if err != nil {
		return fmt.Errorf("marshal table settings: %w", err)
	}
	_, err = tx.Exec(ctx, `UPDATE table_views SET config = $1::jsonb, updated_at = now() WHERE id = $2::uuid`, cfgBytes, viewID)
	return mapPGError(err)
}

// ReconcileTableTakeover executes the 4-dimension Shadow Diff reconciliation engine across
// row_parity, relation_integrity, formula_health, and attachment_integrity (supporting both
// Tier-1 JSONB and Tier-2 physical tables) and persists the summary in Settings["takeover_last_reconcile"].
func (s *Store) ReconcileTableTakeover(ctx context.Context, tableID string, in ReconcileTakeoverInput) (ShadowDiffReport, error) {
	if s == nil || s.pooled == nil {
		return ShadowDiffReport{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return ShadowDiffReport{}, err
	}
	sampleLimit := clampInt(in.SampleLimit, DefaultTakeoverSampleLimit, MaxTakeoverSampleLimit)
	maxDiffs := clampInt(in.MaxSampleDiffs, DefaultTakeoverMaxSampleDiffs, MaxTakeoverMaxSampleDiffs)

	activeRows, sampledRows, err := s.loadTakeoverSampleRows(ctx, schema, sampleLimit)
	if err != nil {
		return ShadowDiffReport{}, err
	}

	rowCheck := evaluateRowParity(activeRows, in.SourceStats, maxDiffs)
	relCheck, err := s.evaluateRelationIntegrity(ctx, schema, sampledRows, maxDiffs)
	if err != nil {
		return ShadowDiffReport{}, err
	}
	formulaCheck := evaluateFormulaHealth(schema, sampledRows, maxDiffs)
	attachCheck := evaluateAttachmentIntegrity(schema, sampledRows, activeRows, in.SourceStats, maxDiffs)

	checks := []ShadowDiffCheck{rowCheck, relCheck, formulaCheck, attachCheck}
	scoreSum, hasFail := 0, false
	var failDims, warnDims []string
	for _, c := range checks {
		scoreSum += c.Score
		if c.Status == DiffStatusFail {
			hasFail = true
			failDims = append(failDims, c.Dimension)
		} else if c.Status == DiffStatusWarn {
			warnDims = append(warnDims, c.Dimension)
		}
	}
	readinessScore := int(math.Round(float64(scoreSum) / float64(len(checks))))
	if readinessScore < 0 {
		readinessScore = 0
	} else if readinessScore > 100 {
		readinessScore = 100
	}
	readyForCutover := !hasFail && readinessScore >= MinCutoverReadinessScore

	report := ShadowDiffReport{
		TableID:         schema.Table.ID,
		BackingMode:     schema.Table.BackingMode,
		StorageTier:     schema.Table.StorageTier,
		ReadinessScore:  readinessScore,
		ReadyForCutover: readyForCutover,
		CheckedAt:       time.Now().UTC(),
		SourceStats:     in.SourceStats,
		Checks:          checks,
		Summary:         buildReconcileSummary(readinessScore, readyForCutover, activeRows, len(sampledRows), failDims, warnDims),
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return ShadowDiffReport{}, fmt.Errorf("begin takeover reconcile persist tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := patchTableSettingsTx(ctx, tx, schema.Table.ID, map[string]any{
		SettingsKeyTakeoverLastReconcile: buildPersistedReconcileSummary(report),
	}); err != nil {
		return ShadowDiffReport{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ShadowDiffReport{}, fmt.Errorf("commit takeover reconcile persist tx: %w", err)
	}
	s.InvalidateTableSchema(schema.Table.ID)
	return report, nil
}

func buildPersistedReconcileSummary(report ShadowDiffReport) map[string]any {
	compact := make([]map[string]any, 0, len(report.Checks))
	for _, c := range report.Checks {
		compact = append(compact, map[string]any{
			"dimension": c.Dimension, "status": c.Status, "score": c.Score,
			"expected": c.Expected, "actual": c.Actual, "message": c.Message,
		})
	}
	out := map[string]any{
		"table_id": report.TableID, "backing_mode": report.BackingMode,
		"readiness_score": report.ReadinessScore, "ready_for_cutover": report.ReadyForCutover,
		"checked_at": report.CheckedAt.UTC().Format(time.RFC3339), "checks": compact, "summary": report.Summary,
	}
	if report.SourceStats != nil {
		out["source_stats"] = report.SourceStats
	}
	return out
}

func (s *Store) loadTakeoverSampleRows(ctx context.Context, schema TableWithSchema, sampleLimit int) (int64, []Record, error) {
	drv, sysCtx := s.driverFor(schema.Table), WithSystemGovernanceBypass(ctx)
	collected := make([]Record, 0, minInt(sampleLimit, MaxQueryLimit))
	var total int64
	cursor, firstPage := "", true
	for len(collected) < sampleLimit {
		pageSize := minInt(sampleLimit-len(collected), MaxQueryLimit)
		res, err := drv.QueryRecords(sysCtx, schema, QueryRecordsInput{
			Limit: pageSize, Cursor: cursor, CanViewSensitive: true, SkipTotal: !firstPage,
		})
		if err != nil {
			return 0, nil, err
		}
		if firstPage {
			total, firstPage = res.Total, false
		}
		collected = append(collected, res.Items...)
		if res.NextCursor == "" || len(res.Items) < pageSize {
			break
		}
		cursor = res.NextCursor
	}
	return total, collected, nil
}

func evaluateRowParity(activeRows int64, sourceStats *TakeoverSourceStats, maxDiffs int) ShadowDiffCheck {
	check := ShadowDiffCheck{Dimension: DiffDimensionRowParity, Actual: activeRows}
	if sourceStats == nil || (sourceStats.RecordCount <= 0 && strings.TrimSpace(sourceStats.CollectedAt) == "") {
		check.Expected, check.Score, check.Status = activeRows, 100, DiffStatusPass
		check.Message = fmt.Sprintf("Using current synced baseline (%d active rows)", activeRows)
		return check
	}
	expected := maxInt64(sourceStats.RecordCount, 0)
	check.Expected = expected
	if expected == 0 {
		if activeRows == 0 {
			check.Score, check.Status, check.Message = 100, DiffStatusPass, "Source and FDBase both contain 0 active rows"
			return check
		}
		check.Score, check.Status = 0, DiffStatusFail
		check.Message = fmt.Sprintf("Expected 0 rows from source, found %d active rows in FDBase", activeRows)
		if maxDiffs > 0 {
			check.SampleDiffs = []ShadowDiffSample{{Reason: "row_count_mismatch", Expected: int64(0), Actual: activeRows}}
		}
		return check
	}
	diff := activeRows - expected
	if diff < 0 {
		diff = -diff
	}
	parity := math.Max(0, 1.0-float64(diff)/float64(expected))
	check.Score = int(math.Round(parity * 100))
	switch {
	case diff == 0:
		check.Status = DiffStatusPass
		check.Message = fmt.Sprintf("Row counts match exactly (%d/%d active rows)", activeRows, expected)
	case check.Score >= MinCutoverReadinessScore:
		check.Status = DiffStatusWarn
		check.Message = fmt.Sprintf("Row parity %d%% (%d/%d active rows; delta=%d)", check.Score, activeRows, expected, activeRows-expected)
		if maxDiffs > 0 {
			check.SampleDiffs = []ShadowDiffSample{{Reason: "row_count_drift", Expected: expected, Actual: activeRows}}
		}
	default:
		check.Status = DiffStatusFail
		check.Message = fmt.Sprintf("Row parity %d%% below cutover threshold (%d/%d active rows)", check.Score, activeRows, expected)
		if maxDiffs > 0 {
			check.SampleDiffs = []ShadowDiffSample{{Reason: "row_count_mismatch", Expected: expected, Actual: activeRows}}
		}
	}
	return check
}

type targetTableMeta struct {
	exists  bool
	spaceID string
	tier    string
}

func (s *Store) evaluateRelationIntegrity(ctx context.Context, schema TableWithSchema, rows []Record, maxDiffs int) (ShadowDiffCheck, error) {
	var linkFields []Field
	for _, f := range schema.Fields {
		if NormalizeFieldType(f.Type) == FieldTypeLink {
			linkFields = append(linkFields, f)
		}
	}
	if len(linkFields) == 0 {
		return ShadowDiffCheck{Dimension: DiffDimensionRelationIntegrity, Status: DiffStatusPass, Score: 100, Message: "No relation/link fields defined on table"}, nil
	}

	targetMetaCache := make(map[string]targetTableMeta)
	candidateIDsByTarget := make(map[string]map[string]struct{})
	type refOcc struct {
		recordID, fieldKey, targetTableID, rawTargetID string
		validUUID                                      bool
	}
	var occurrences []refOcc

	for _, f := range linkFields {
		targetTableID, _ := f.Options["target_table_id"].(string)
		targetTableID = strings.TrimSpace(targetTableID)
		if targetTableID != "" {
			if _, loaded := targetMetaCache[targetTableID]; !loaded {
				meta, err := s.lookupTargetTableMeta(ctx, targetTableID)
				if err != nil {
					return ShadowDiffCheck{}, err
				}
				targetMetaCache[targetTableID] = meta
			}
		}
		for _, rec := range rows {
			for _, id := range extractTakeoverLinkIDs(rec.Data[f.FieldKey]) {
				_, parseErr := uuid.Parse(id)
				occ := refOcc{rec.ID, f.FieldKey, targetTableID, id, parseErr == nil}
				occurrences = append(occurrences, occ)
				if occ.validUUID && targetTableID != "" {
					if candidateIDsByTarget[targetTableID] == nil {
						candidateIDsByTarget[targetTableID] = make(map[string]struct{})
					}
					candidateIDsByTarget[targetTableID][id] = struct{}{}
				}
			}
		}
	}
	if len(occurrences) == 0 {
		return ShadowDiffCheck{Dimension: DiffDimensionRelationIntegrity, Status: DiffStatusPass, Score: 100, Message: fmt.Sprintf("Checked %d relation field(s): no non-empty references in sampled rows", len(linkFields))}, nil
	}

	existingByTarget := make(map[string]map[string]struct{}, len(candidateIDsByTarget))
	for targetTableID, idSet := range candidateIDsByTarget {
		meta := targetMetaCache[targetTableID]
		if !meta.exists || meta.spaceID != schema.Table.SpaceID {
			continue
		}
		ids := make([]string, 0, len(idSet))
		for id := range idSet {
			ids = append(ids, id)
		}
		found, err := s.lookupExistingTargetRecordIDs(ctx, targetTableID, meta.tier, ids)
		if err != nil {
			return ShadowDiffCheck{}, err
		}
		existingByTarget[targetTableID] = found
	}

	var validRefs int64
	var diffs []ShadowDiffSample
	for _, occ := range occurrences {
		reason := ""
		switch {
		case occ.targetTableID == "":
			reason = "missing_target_table_id"
		case !targetMetaCache[occ.targetTableID].exists:
			reason = "target_table_not_found"
		case targetMetaCache[occ.targetTableID].spaceID != schema.Table.SpaceID:
			reason = "cross_space_target_table"
		case !occ.validUUID:
			reason = "invalid_target_record_uuid"
		default:
			if _, ok := existingByTarget[occ.targetTableID][occ.rawTargetID]; ok {
				validRefs++
				continue
			}
			reason = "dangling_target_record_id"
		}
		if len(diffs) < maxDiffs {
			diffs = append(diffs, ShadowDiffSample{RecordID: occ.recordID, FieldKey: occ.fieldKey, Reason: reason, Actual: occ.rawTargetID})
		}
	}
	totalRefs := int64(len(occurrences))
	score, status := scoreAndStatus(validRefs, totalRefs)
	return ShadowDiffCheck{
		Dimension: DiffDimensionRelationIntegrity, Status: status, Score: score,
		Expected: totalRefs, Actual: validRefs, SampleDiffs: diffs,
		Message: fmt.Sprintf("%d/%d relation references resolved cleanly (%d dangling)", validRefs, totalRefs, totalRefs-validRefs),
	}, nil
}

func (s *Store) lookupTargetTableMeta(ctx context.Context, targetTableID string) (targetTableMeta, error) {
	if _, err := uuid.Parse(targetTableID); err != nil {
		return targetTableMeta{}, nil
	}
	var spaceID, tier string
	err := s.pooled.QueryRow(ctx, `SELECT space_id::text, storage_tier FROM tables WHERE id = $1::uuid`, targetTableID).Scan(&spaceID, &tier)
	if errors.Is(err, pgx.ErrNoRows) {
		return targetTableMeta{}, nil
	}
	if err != nil {
		return targetTableMeta{}, mapPGError(err)
	}
	return targetTableMeta{exists: true, spaceID: spaceID, tier: tier}, nil
}

func (s *Store) lookupExistingTargetRecordIDs(ctx context.Context, targetTableID, targetTier string, ids []string) (map[string]struct{}, error) {
	found := make(map[string]struct{}, len(ids))
	if len(ids) == 0 {
		return found, nil
	}
	var rows pgx.Rows
	var err error
	if targetTier == StorageTierPhysical {
		physName, pErr := PhysicalTableName(targetTableID)
		if pErr != nil {
			return nil, pErr
		}
		rows, err = s.pooled.Query(ctx, fmt.Sprintf(`SELECT id::text FROM %s WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, physName), ids)
	} else {
		rows, err = s.pooled.Query(ctx, `SELECT id::text FROM table_records WHERE table_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL`, targetTableID, ids)
	}
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			found[id] = struct{}{}
		}
	}
	return found, rows.Err()
}

func extractTakeoverLinkIDs(v any) []string {
	extractMapID := func(m map[string]any) string {
		for _, k := range []string{"id", "record_id"} {
			if raw, ok := m[k].(string); ok && strings.TrimSpace(raw) != "" {
				return strings.TrimSpace(raw)
			}
		}
		return ""
	}
	switch x := v.(type) {
	case string:
		if s := strings.TrimSpace(x); s != "" {
			return []string{s}
		}
	case []string:
		var out []string
		for _, elem := range x {
			if s := strings.TrimSpace(elem); s != "" {
				out = append(out, s)
			}
		}
		return out
	case []any:
		var out []string
		for _, elem := range x {
			if s, ok := elem.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			} else if m, ok := elem.(map[string]any); ok {
				if id := extractMapID(m); id != "" {
					out = append(out, id)
				}
			}
		}
		return out
	case map[string]any:
		if id := extractMapID(x); id != "" {
			return []string{id}
		}
	}
	return nil
}

func evaluateFormulaHealth(schema TableWithSchema, rows []Record, maxDiffs int) ShadowDiffCheck {
	var computedFields []Field
	for _, f := range schema.Fields {
		if IsComputedFieldType(NormalizeFieldType(f.Type)) {
			computedFields = append(computedFields, f)
		}
	}
	if len(computedFields) == 0 {
		return ShadowDiffCheck{Dimension: DiffDimensionFormulaHealth, Status: DiffStatusPass, Score: 100, Message: "No formula/rollup/lookup fields defined on table"}
	}
	totalCells := int64(len(rows) * len(computedFields))
	if totalCells == 0 {
		return ShadowDiffCheck{Dimension: DiffDimensionFormulaHealth, Status: DiffStatusPass, Score: 100, Message: fmt.Sprintf("Checked %d computed field(s): 0 rows to evaluate", len(computedFields))}
	}
	var errorCells int64
	var diffs []ShadowDiffSample
	for _, rec := range rows {
		for _, f := range computedFields {
			val, hasComputed := rec.Computed[f.FieldKey]
			if !hasComputed {
				val = rec.Data[f.FieldKey]
			}
			if isErr, reason := detectFormulaCellError(val); isErr {
				errorCells++
				if len(diffs) < maxDiffs {
					diffs = append(diffs, ShadowDiffSample{RecordID: rec.ID, FieldKey: f.FieldKey, Reason: reason, Actual: val})
				}
			}
		}
	}
	healthyCells := totalCells - errorCells
	score, status := scoreAndStatus(healthyCells, totalCells)
	return ShadowDiffCheck{
		Dimension: DiffDimensionFormulaHealth, Status: status, Score: score,
		Expected: totalCells, Actual: healthyCells, SampleDiffs: diffs,
		Message: fmt.Sprintf("%d/%d formula/rollup/lookup cells evaluated cleanly (%d errors)", healthyCells, totalCells, errorCells),
	}
}

func detectFormulaCellError(val any) (bool, string) {
	switch v := val.(type) {
	case map[string]any:
		if isErr, ok := v["#error"].(bool); ok && isErr {
			code, _ := v["code"].(string)
			return true, pickStr(strings.TrimSpace(code) != "", strings.TrimSpace(code), "FORMULA_EVAL_ERROR")
		}
		if errMsg, ok := v["error"].(string); ok && strings.TrimSpace(errMsg) != "" {
			return true, "formula_error_object"
		}
	case string:
		upper := strings.ToUpper(strings.TrimSpace(v))
		for _, prefix := range []string{"#ERROR!", "#ERROR", "#ERR", "#DIV/0!", "#REF!", "#VALUE!", "#NAME?", "#CYCLE!", "#N/A"} {
			if strings.HasPrefix(upper, prefix) {
				return true, "formula_error_sentinel"
			}
		}
	}
	return false, ""
}

func evaluateAttachmentIntegrity(schema TableWithSchema, rows []Record, activeRows int64, sourceStats *TakeoverSourceStats, maxDiffs int) ShadowDiffCheck {
	var attachFields []Field
	for _, f := range schema.Fields {
		if NormalizeFieldType(f.Type) == FieldTypeAttachment {
			attachFields = append(attachFields, f)
		}
	}
	if len(attachFields) == 0 {
		return ShadowDiffCheck{Dimension: DiffDimensionAttachmentIntegrity, Status: DiffStatusPass, Score: 100, Message: "No attachment fields defined on table"}
	}

	var totalItems, validItems int64
	var diffs []ShadowDiffSample
	for _, rec := range rows {
		for _, f := range attachFields {
			for _, uri := range extractAttachmentURIs(rec.Data[f.FieldKey]) {
				totalItems++
				if isValidVFSAttachmentURI(uri) {
					validItems++
				} else if len(diffs) < maxDiffs {
					diffs = append(diffs, ShadowDiffSample{
						RecordID: rec.ID, FieldKey: f.FieldKey,
						Reason: "non_vfs_or_dangling_attachment_uri", Expected: "fdb://... or /api/v1/spaces/...", Actual: uri,
					})
				}
			}
		}
	}

	expected := totalItems
	if sourceStats != nil && sourceStats.AttachmentCount > expected && int64(len(rows)) >= activeRows {
		expected = sourceStats.AttachmentCount
		if len(diffs) < maxDiffs {
			diffs = append(diffs, ShadowDiffSample{Reason: "missing_migrated_attachments", Expected: sourceStats.AttachmentCount, Actual: totalItems})
		}
	}
	if expected == 0 {
		return ShadowDiffCheck{Dimension: DiffDimensionAttachmentIntegrity, Status: DiffStatusPass, Score: 100, Message: fmt.Sprintf("Checked %d attachment field(s): no attachment entries present", len(attachFields))}
	}
	score, status := scoreAndStatus(validItems, expected)
	return ShadowDiffCheck{
		Dimension: DiffDimensionAttachmentIntegrity, Status: status, Score: score,
		Expected: expected, Actual: validItems, SampleDiffs: diffs,
		Message: fmt.Sprintf("%d/%d attachments persisted in FDBase VFS (%d invalid/missing)", validItems, expected, expected-validItems),
	}
}

func extractAttachmentURIs(val any) []string {
	extractOne := func(item any) (string, bool) {
		switch x := item.(type) {
		case string:
			if s := strings.TrimSpace(x); s != "" {
				return s, true
			}
		case map[string]any:
			for _, k := range []string{"uri", "vfs_uri", "url", "src", "path"} {
				if raw, ok := x[k].(string); ok && strings.TrimSpace(raw) != "" {
					return strings.TrimSpace(raw), true
				}
			}
			if len(x) > 0 {
				return "", true
			}
		}
		return "", false
	}
	switch v := val.(type) {
	case string, map[string]any:
		if s, ok := extractOne(v); ok {
			return []string{s}
		}
	case []string:
		var out []string
		for _, elem := range v {
			if s, ok := extractOne(elem); ok {
				out = append(out, s)
			}
		}
		return out
	case []any:
		var out []string
		for _, elem := range v {
			if s, ok := extractOne(elem); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

func isValidVFSAttachmentURI(uri string) bool {
	u := strings.TrimSpace(uri)
	if u == "" || strings.Contains(u, "..") || strings.ContainsAny(u, "\r\n\t") {
		return false
	}
	if strings.HasPrefix(strings.ToLower(u), "fdb://") {
		rest := strings.TrimPrefix(u[len("fdb://"):], "/")
		if rest == "" || !strings.Contains(rest, "/") {
			return false
		}
		lr := strings.ToLower(rest)
		return !strings.HasPrefix(lr, "placeholder") && !strings.HasPrefix(lr, "pending") && !strings.HasPrefix(lr, "invalid")
	}
	if strings.HasPrefix(u, "/api/v1/spaces/") {
		rest := strings.TrimPrefix(u, "/api/v1/spaces/")
		return strings.TrimSpace(rest) != "" && strings.Contains(rest, "/")
	}
	return false
}

func scoreAndStatus(actual, expected int64) (int, string) {
	if expected <= 0 {
		return 100, DiffStatusPass
	}
	score := int(math.Round(float64(actual) / float64(expected) * 100))
	if actual >= expected {
		return 100, DiffStatusPass
	}
	if score >= MinCutoverReadinessScore {
		return score, DiffStatusWarn
	}
	return score, DiffStatusFail
}

func buildReconcileSummary(score int, ready bool, activeRows int64, sampled int, failDims, warnDims []string) string {
	if ready {
		if len(warnDims) == 0 {
			return fmt.Sprintf("Ready for cutover (score %d/100 across %d active rows, %d sampled): all 4 dimensions passed", score, activeRows, sampled)
		}
		return fmt.Sprintf("Ready for cutover with warnings (score %d/100; warn: %s)", score, strings.Join(warnDims, ", "))
	}
	return fmt.Sprintf("Not ready for cutover (score %d/100; failed: %s)", score, strings.Join(failDims, ", "))
}

// CutoverTableToNative atomically transitions a table's backing_mode from `external_projection`
// to `native_table`, preserving original connector metadata and persisting a durable audit
// snapshot in Settings["takeover_audit"]. Strictly idempotent if already `native_table`.
func (s *Store) CutoverTableToNative(ctx context.Context, tableID string, actor Actor, in CutoverTableInput) (CutoverTableResult, error) {
	if s == nil || s.pooled == nil {
		return CutoverTableResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if in.Force && strings.TrimSpace(in.Reason) == "" {
		return CutoverTableResult{}, fmt.Errorf("%w: force cutover requires a non-empty reason", ErrInvalid)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return CutoverTableResult{}, err
	}
	settings := extractTableSettings(schema.Views)
	if schema.Table.BackingMode == BackingModeNativeTable {
		return CutoverTableResult{
			TableID: schema.Table.ID, Status: CutoverStatusAlreadyNative, AlreadyNative: true,
			BackingMode: BackingModeNativeTable, Audit: decodeTakeoverAudit(settings[SettingsKeyTakeoverAudit]),
			Table: schema.Table, Message: "Table is already running in native_table backing_mode (idempotent no-op)",
		}, nil
	}

	lastReport := decodeShadowDiffReport(settings[SettingsKeyTakeoverLastReconcile])
	if lastReport == nil || in.SourceStats != nil {
		fresh, rErr := s.ReconcileTableTakeover(ctx, tableID, ReconcileTakeoverInput{SourceStats: in.SourceStats})
		if rErr != nil {
			return CutoverTableResult{}, rErr
		}
		lastReport = &fresh
	}
	if !in.Force && !lastReport.ReadyForCutover {
		return CutoverTableResult{}, &TakeoverNotReadyError{
			ReadinessScore: lastReport.ReadinessScore, Report: lastReport,
			Message: fmt.Sprintf("table %s is not ready for cutover (readiness_score=%d): %s", schema.Table.ID, lastReport.ReadinessScore, lastReport.Summary),
		}
	}

	prevConnectorSlug := strings.TrimSpace(in.ConnectorSlug)
	if prevConnectorSlug == "" {
		prevConnectorSlug = resolveExternalConnectorSlug(ctx, schema, tableApprovalPayload{})
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return CutoverTableResult{}, fmt.Errorf("begin cutover tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	lockedTbl, err := scanTable(tx.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id::text, slug, name, description,
		       primary_field_id::text, approval_lock_fields, storage_tier, backing_mode,
		       readonly_view_enabled, created_by::text, created_at, updated_at
		FROM tables WHERE id = $1::uuid FOR UPDATE
	`, schema.Table.ID))
	if errors.Is(err, pgx.ErrNoRows) {
		return CutoverTableResult{}, fmt.Errorf("%w: table %s", ErrNotFound, tableID)
	}
	if err != nil {
		return CutoverTableResult{}, mapPGError(err)
	}
	if lockedTbl.BackingMode == BackingModeNativeTable {
		views, _ := s.listViews(ctx, tx, lockedTbl.ID)
		_ = tx.Commit(ctx)
		return CutoverTableResult{
			TableID: lockedTbl.ID, Status: CutoverStatusAlreadyNative, AlreadyNative: true,
			BackingMode: BackingModeNativeTable, Audit: decodeTakeoverAudit(extractTableSettings(views)[SettingsKeyTakeoverAudit]),
			Table: lockedTbl, Message: "Table is already running in native_table backing_mode (idempotent no-op)",
		}, nil
	}

	updatedTbl, err := scanTable(tx.QueryRow(ctx, `
		UPDATE tables SET backing_mode = $1, updated_at = now() WHERE id = $2::uuid
		RETURNING id::text, org_id::text, space_id::text, slug, name, description,
		          primary_field_id::text, approval_lock_fields, storage_tier, backing_mode,
		          readonly_view_enabled, created_by::text, created_at, updated_at
	`, BackingModeNativeTable, lockedTbl.ID))
	if err != nil {
		return CutoverTableResult{}, mapPGError(err)
	}

	audit := TakeoverAuditSnapshot{
		CutoverAt: time.Now().UTC(), PreviousBackingMode: lockedTbl.BackingMode,
		PreviousConnectorSlug: prevConnectorSlug, ReconcileScore: lastReport.ReadinessScore,
		ReadyForCutover: lastReport.ReadyForCutover, Forced: in.Force, ForceReason: strings.TrimSpace(in.Reason),
		ActorID: strings.TrimSpace(actor.ID), ActorType: normalizeRecordActorType(actor.Type),
	}
	settingsPatch := map[string]any{SettingsKeyTakeoverAudit: audit}
	if prevConnectorSlug != "" {
		settingsPatch["previous_connector_slug"] = prevConnectorSlug
	}
	if err := patchTableSettingsTx(ctx, tx, lockedTbl.ID, settingsPatch); err != nil {
		return CutoverTableResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return CutoverTableResult{}, fmt.Errorf("commit cutover tx: %w", err)
	}
	s.InvalidateTableSchema(lockedTbl.ID)
	s.publishTableCutoverEvent(ctx, updatedTbl, audit)

	return CutoverTableResult{
		TableID: updatedTbl.ID, Status: CutoverStatusCompleted, AlreadyNative: false,
		BackingMode: updatedTbl.BackingMode, Audit: &audit, Table: updatedTbl,
		Message: fmt.Sprintf("Cutover completed: %s -> %s (reconcile_score=%d)", audit.PreviousBackingMode, updatedTbl.BackingMode, audit.ReconcileScore),
	}, nil
}

func (s *Store) publishTableCutoverEvent(ctx context.Context, tbl Table, audit TakeoverAuditSnapshot) {
	if s.bus != nil {
		spaceSlug := s.resolveSpaceSlug(ctx, tbl.SpaceID, "")
		subjectSpace := pickStr(spaceSlug != "", spaceSlug, tbl.SpaceID)
		subjectTable := pickStr(strings.TrimSpace(tbl.Slug) != "", strings.TrimSpace(tbl.Slug), tbl.ID)
		payload, _ := json.Marshal(map[string]any{
			"table_id": tbl.ID, "table_slug": tbl.Slug, "space_id": tbl.SpaceID, "space_slug": spaceSlug,
			"backing_mode": tbl.BackingMode, "previous_backing_mode": audit.PreviousBackingMode,
			"previous_connector_slug": audit.PreviousConnectorSlug, "reconcile_score": audit.ReconcileScore,
			"forced": audit.Forced, "force_reason": audit.ForceReason, "actor_id": audit.ActorID,
			"cutover_at": audit.CutoverAt.UTC().Format(time.RFC3339),
		})
		_ = s.bus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion, ID: uuid.NewString(), Source: "fdbase://core/tables",
			Type: EventBaseTableCutover, OrgID: tbl.OrgID, SpaceID: tbl.SpaceID,
			SubjectURI: fmt.Sprintf("fdb://%s/tables/%s", subjectSpace, subjectTable), Time: audit.CutoverAt, Data: payload,
		})
	}
	if hub := s.RealtimeHub(); hub != nil {
		hub.Publish(RealtimeEnvelope{
			EventID: uuid.NewString(), TableID: tbl.ID, Rev: hub.NextRev(tbl.ID),
			Op: RealtimeOpBatchInvalidation, ActorID: audit.ActorID,
			ChangedFields: map[string]any{
				"backing_mode": tbl.BackingMode, "previous_backing_mode": audit.PreviousBackingMode,
				"previous_connector_slug": audit.PreviousConnectorSlug, "cutover_at": audit.CutoverAt.UTC().Format(time.RFC3339),
			},
		})
	}
}

func decodeTakeoverAudit(raw any) *TakeoverAuditSnapshot {
	if raw == nil {
		return nil
	}
	b, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	var snap TakeoverAuditSnapshot
	if json.Unmarshal(b, &snap) != nil || (snap.CutoverAt.IsZero() && snap.PreviousBackingMode == "") {
		return nil
	}
	return &snap
}

func decodeShadowDiffReport(raw any) *ShadowDiffReport {
	if raw == nil {
		return nil
	}
	b, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	var rep ShadowDiffReport
	if json.Unmarshal(b, &rep) != nil || (rep.TableID == "" && len(rep.Checks) == 0) {
		return nil
	}
	return &rep
}

func anyToInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int32:
		return int64(n), true
	case int64:
		return n, true
	case uint:
		return int64(n), true
	case uint64:
		return int64(n), true
	case float64:
		return int64(n), true
	case float32:
		return int64(n), true
	case json.Number:
		i, err := n.Int64()
		return i, err == nil
	default:
		return 0, false
	}
}

func clampInt(v, fallback, maxVal int) int {
	if v <= 0 {
		return fallback
	}
	if v > maxVal {
		return maxVal
	}
	return v
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
