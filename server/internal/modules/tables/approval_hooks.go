package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

// ApprovalKindTableMutation is the canonical L1 core/approvals kind for HITL-gated mutations
// targeting tables.approval_lock_fields or Ontology TableGovernancePolicy.ApprovalRules.
const ApprovalKindTableMutation = "table.mutation"

const (
	extractModeApprovalLock              = "approval_lock"
	extractModeApprovalCommittedWritebck = "approval_committed_pending_writeback"
)

// ErrApprovalRequired is returned whenever a mutation touches approval_lock_fields or triggers
// an HITL approval rule without a verified approved execution context.
var ErrApprovalRequired = errors.New("tables: approval required for locked fields")

// ApprovalRequiredError carries structured HITL approval & staged batch identifiers for HTTP 202 responses.
type ApprovalRequiredError struct {
	ApprovalID   string   `json:"approval_id,omitempty"`
	BatchID      string   `json:"batch_id"`
	Status       string   `json:"status"`
	LockedFields []string `json:"locked_fields"`
	Message      string   `json:"message"`
}

func (e *ApprovalRequiredError) Error() string {
	return fmt.Sprintf("%s: fields [%s] staged as batch %s (approval_id=%s)",
		ErrApprovalRequired.Error(), strings.Join(e.LockedFields, ","), e.BatchID, e.ApprovalID)
}

func (e *ApprovalRequiredError) Unwrap() error {
	return ErrApprovalRequired
}

// TableApprovalRequest describes an HITL approval ticket emitted to L1 core/approvals.
type TableApprovalRequest struct {
	OrgID          string          `json:"org_id"`
	SpaceID        string          `json:"space_id"`
	SpaceSlug      string          `json:"space_slug,omitempty"`
	TableID        string          `json:"table_id"`
	TableSlug      string          `json:"table_slug,omitempty"`
	BatchID        string          `json:"batch_id"`
	Kind           string          `json:"kind"`
	Actor          Actor           `json:"actor"`
	LockedFields   []string        `json:"locked_fields"`
	Summary        string          `json:"summary"`
	ContextSummary json.RawMessage `json:"context_summary,omitempty"`
	Payload        json.RawMessage `json:"payload,omitempty"`
}

// ApprovalRequester abstracts L1 core/approvals ticket creation without importing core/approvals directly.
type ApprovalRequester interface {
	CreateTableApproval(ctx context.Context, req TableApprovalRequest) (approvalID string, status string, err error)
}

// ApprovalRequesterFunc adapts a plain function into an ApprovalRequester.
type ApprovalRequesterFunc func(ctx context.Context, req TableApprovalRequest) (string, string, error)

func (fn ApprovalRequesterFunc) CreateTableApproval(ctx context.Context, req TableApprovalRequest) (string, string, error) {
	if fn == nil {
		return "", "", nil
	}
	return fn(ctx, req)
}

type externalConnectorSlugCtxKey struct{}

// WithExternalConnectorSlug attaches an explicit connector slug override for external_projection writebacks.
func WithExternalConnectorSlug(ctx context.Context, slug string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, externalConnectorSlugCtxKey{}, strings.TrimSpace(slug))
}

func externalConnectorSlugFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	s, _ := ctx.Value(externalConnectorSlugCtxKey{}).(string)
	return strings.TrimSpace(s)
}

type tableApprovalPayload struct {
	TableID         string   `json:"table_id"`
	TableSlug       string   `json:"table_slug,omitempty"`
	SpaceID         string   `json:"space_id"`
	BatchID         string   `json:"batch_id"`
	Operation       string   `json:"operation,omitempty"` // "" / "upsert" | "delete" | "undo"
	ReplaceData     bool     `json:"replace_data,omitempty"`
	DeleteRecordIDs []string `json:"delete_record_ids,omitempty"`
	UndoBatchID     string   `json:"undo_batch_id,omitempty"`
	ConnectorSlug   string   `json:"connector_slug,omitempty"`
	LockedFields    []string `json:"locked_fields,omitempty"`
	ActorID         string   `json:"actor_id,omitempty"`
	ActorType       string   `json:"actor_type,omitempty"`
	ActorRunID      string   `json:"actor_run_id,omitempty"`
	RowCount        int      `json:"row_count,omitempty"`
}

type approvalMutationOptions struct {
	ReplaceData     bool
	Operation       string
	DeleteRecordIDs []string
	UndoBatchID     string
}

// resolveExternalConnectorSlug resolves the target connector slug for external_projection writebacks,
// preferring explicit external_connector_slug metadata over falling back to schema.Table.Slug.
func resolveExternalConnectorSlug(ctx context.Context, schema TableWithSchema, payload tableApprovalPayload) string {
	if s := strings.TrimSpace(payload.ConnectorSlug); s != "" {
		return s
	}
	if s := externalConnectorSlugFromContext(ctx); s != "" {
		return s
	}
	extractFromMap := func(m map[string]any) string {
		if len(m) == 0 {
			return ""
		}
		for _, k := range []string{"external_connector_slug", "connector_slug"} {
			if raw, ok := m[k].(string); ok && strings.TrimSpace(raw) != "" {
				return strings.TrimSpace(raw)
			}
		}
		for _, nestedKey := range []string{"external_config", "settings"} {
			if sub, ok := m[nestedKey].(map[string]any); ok {
				for _, k := range []string{"external_connector_slug", "connector_slug"} {
					if raw, ok := sub[k].(string); ok && strings.TrimSpace(raw) != "" {
						return strings.TrimSpace(raw)
					}
				}
			}
		}
		return ""
	}
	for _, v := range schema.Views {
		if s := extractFromMap(v.Config); s != "" {
			return s
		}
	}
	for _, f := range schema.Fields {
		if s := extractFromMap(f.Options); s != "" {
			return s
		}
	}
	return schema.Table.Slug
}

func collectTableApprovalPolicy(
	schema TableWithSchema,
	govPol *contracts.TableGovernancePolicy,
) (map[string]struct{}, []contracts.TableApprovalRule) {
	lockSet := make(map[string]struct{}, len(schema.Table.ApprovalLockFields))
	for _, f := range schema.Table.ApprovalLockFields {
		if fk := strings.TrimSpace(f); fk != "" {
			lockSet[fk] = struct{}{}
		}
	}
	var approvalRules []contracts.TableApprovalRule
	if govPol != nil {
		for _, f := range govPol.ApprovalLockFields {
			if fk := strings.TrimSpace(f); fk != "" {
				lockSet[fk] = struct{}{}
			}
		}
		approvalRules = govPol.ApprovalRules
	}
	return lockSet, approvalRules
}

func evaluateApprovalHits(
	lockSet map[string]struct{},
	approvalRules []contracts.TableApprovalRule,
	principal extsdk.Principal,
	changedKeys map[string]struct{},
	mergedRow map[string]any,
	hitSet map[string]struct{},
) {
	if len(changedKeys) == 0 {
		return
	}
	for k := range changedKeys {
		if _, locked := lockSet[k]; locked {
			hitSet[k] = struct{}{}
		}
	}
	for _, rule := range approvalRules {
		matchedKeys := matchApprovalRuleFields(rule, changedKeys)
		if len(matchedKeys) == 0 {
			continue
		}
		if rule.AlwaysRequire {
			for _, k := range matchedKeys {
				hitSet[k] = struct{}{}
			}
			continue
		}
		if expr := strings.TrimSpace(rule.RequireApprovalWhen); expr != "" {
			triggered, err := evalApprovalRuleWhen(expr, principal, mergedRow)
			// Fail-closed: malformed approval predicate still triggers HITL gate.
			if err != nil || triggered {
				for _, k := range matchedKeys {
					hitSet[k] = struct{}{}
				}
			}
		}
	}
}

// checkAndStageApprovalIfRequired intercepts mutations on UpsertRecord, PatchRecordCells,
// BulkRecords, CommitBatch, and CommitImport whenever any modified field hits
// tables.approval_lock_fields or bound TableGovernancePolicy.ApprovalLockFields / ApprovalRules.
func (s *Store) checkAndStageApprovalIfRequired(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	rows []BatchRowInput,
) error {
	return s.checkAndStageApproval(ctx, schema, actor, rows, approvalMutationOptions{})
}

func (s *Store) checkAndStageApproval(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	rows []BatchRowInput,
	opts approvalMutationOptions,
) error {
	if s == nil || len(rows) == 0 {
		return nil
	}
	if _, approved := ApprovedExecutionFromContext(ctx); approved {
		return nil
	}

	govPol, principal, govErr := s.resolveGovernance(ctx, schema)
	if govErr != nil {
		return govErr
	}
	lockSet, approvalRules := collectTableApprovalPolicy(schema, govPol)
	if len(lockSet) == 0 && len(approvalRules) == 0 {
		return nil
	}

	nonUserClearable := make(map[string]struct{})
	for _, f := range schema.Fields {
		if f.Type == FieldTypeAutoNumber || IsComputedFieldType(f.Type) {
			nonUserClearable[f.FieldKey] = struct{}{}
		}
	}

	// Pre-load existing rows for updates so unchanged locked values do not false-trigger approval,
	// while ReplaceData:true omissions of locked fields ARE caught as clearing changes.
	existingByID := make(map[string]Record)
	driver := s.driverFor(schema.Table)
	for _, row := range rows {
		rid := strings.TrimSpace(row.RecordID)
		if rid == "" {
			continue
		}
		if _, loaded := existingByID[rid]; loaded {
			continue
		}
		if rec, err := driver.GetRecord(ctx, schema, rid); err == nil {
			existingByID[rid] = rec
		}
	}

	stagedRows := make([]BatchRowInput, len(rows))
	hitSet := make(map[string]struct{})
	for i, row := range rows {
		stagedRow := row
		stagedRow.Data = cloneMap(row.Data)

		var existingData map[string]any
		if rid := strings.TrimSpace(row.RecordID); rid != "" {
			if ex, ok := existingByID[rid]; ok {
				existingData = ex.Data
			}
		}

		if len(row.Data) == 0 && (!opts.ReplaceData || len(existingData) == 0) {
			stagedRows[i] = stagedRow
			continue
		}

		changedKeys := make(map[string]struct{}, len(row.Data))
		mergedRow := cloneMap(existingData)
		if opts.ReplaceData && existingData != nil {
			for k, prev := range existingData {
				if _, skip := nonUserClearable[k]; skip {
					continue
				}
				if _, provided := row.Data[k]; !provided && prev != nil {
					changedKeys[k] = struct{}{}
					mergedRow[k] = nil
					stagedRow.Data[k] = nil
				}
			}
		}
		for k, v := range row.Data {
			mergedRow[k] = v
			if existingData != nil {
				if prev, ok := existingData[k]; ok && valuesEqual(prev, v) {
					continue
				}
			} else if v == nil {
				continue
			}
			changedKeys[k] = struct{}{}
		}
		stagedRows[i] = stagedRow

		evaluateApprovalHits(lockSet, approvalRules, principal, changedKeys, mergedRow, hitSet)
	}

	if len(hitSet) == 0 {
		return nil
	}
	return s.stageOrRejectApproval(ctx, schema, actor, stagedRows, hitSet, opts)
}

// checkAndStageDeleteApprovalIfRequired intercepts SoftDeleteRecord and BulkRecords(action="delete")
// whenever deleting active row(s) destroys non-nil approval-locked fields or triggers HITL rules.
// Checks record.Locked first so ErrRecordLocked takes precedence over approval staging.
func (s *Store) checkAndStageDeleteApprovalIfRequired(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	recordIDs []string,
) error {
	if s == nil || len(recordIDs) == 0 {
		return nil
	}
	if _, approved := ApprovedExecutionFromContext(ctx); approved {
		return nil
	}

	govPol, principal, govErr := s.resolveGovernance(ctx, schema)
	if govErr != nil {
		return govErr
	}
	lockSet, approvalRules := collectTableApprovalPolicy(schema, govPol)
	if len(lockSet) == 0 && len(approvalRules) == 0 {
		return nil
	}

	driver := s.driverFor(schema.Table)
	hitSet := make(map[string]struct{})
	deleteIDs := make([]string, 0, len(recordIDs))
	stagedRows := make([]BatchRowInput, 0, len(recordIDs))
	seen := make(map[string]struct{}, len(recordIDs))

	for _, rawID := range recordIDs {
		rid := strings.TrimSpace(rawID)
		if rid == "" {
			continue
		}
		if _, dup := seen[rid]; dup {
			continue
		}
		seen[rid] = struct{}{}

		existing, err := driver.GetRecord(ctx, schema, rid)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		if existing.Locked {
			return fmt.Errorf("%w: record %s", ErrRecordLocked, rid)
		}
		deleteIDs = append(deleteIDs, existing.ID)
		stagedRows = append(stagedRows, BatchRowInput{
			RecordID: existing.ID,
			Data:     map[string]any{},
		})

		changedKeys := make(map[string]struct{}, len(existing.Data))
		for k, v := range existing.Data {
			if v != nil {
				changedKeys[k] = struct{}{}
			}
		}
		evaluateApprovalHits(lockSet, approvalRules, principal, changedKeys, existing.Data, hitSet)
	}

	if len(hitSet) == 0 {
		return nil
	}
	return s.stageOrRejectApproval(ctx, schema, actor, stagedRows, hitSet, approvalMutationOptions{
		Operation:       "delete",
		DeleteRecordIDs: deleteIDs,
	})
}

type undoApprovalRow struct {
	RecordID    string
	ChangedKeys map[string]struct{}
	MergedRow   map[string]any
}

// checkAndStageUndoApprovalIfRequired intercepts UndoBatch whenever restoring or soft-deleting
// rows in a batch modifies approval_lock_fields or triggers HITL ApprovalRules.
func (s *Store) checkAndStageUndoApprovalIfRequired(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	undoBatchID string,
	changes []undoApprovalRow,
) error {
	if s == nil || len(changes) == 0 {
		return nil
	}
	if _, approved := ApprovedExecutionFromContext(ctx); approved {
		return nil
	}

	govPol, principal, govErr := s.resolveGovernance(ctx, schema)
	if govErr != nil {
		return govErr
	}
	lockSet, approvalRules := collectTableApprovalPolicy(schema, govPol)
	if len(lockSet) == 0 && len(approvalRules) == 0 {
		return nil
	}

	hitSet := make(map[string]struct{})
	stagedRows := make([]BatchRowInput, 0, len(changes))
	for _, ch := range changes {
		evaluateApprovalHits(lockSet, approvalRules, principal, ch.ChangedKeys, ch.MergedRow, hitSet)
		stagedRows = append(stagedRows, BatchRowInput{
			RecordID: ch.RecordID,
			Data:     map[string]any{},
		})
	}
	if len(hitSet) == 0 {
		return nil
	}
	return s.stageOrRejectApproval(ctx, schema, actor, stagedRows, hitSet, approvalMutationOptions{
		Operation:   "undo",
		UndoBatchID: undoBatchID,
	})
}

func (s *Store) stageOrRejectApproval(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	rows []BatchRowInput,
	hitSet map[string]struct{},
	opts approvalMutationOptions,
) error {
	hitFields := make([]string, 0, len(hitSet))
	for k := range hitSet {
		hitFields = append(hitFields, k)
	}
	sort.Strings(hitFields)

	summaryText := fmt.Sprintf("Approval required for locked fields: %s", strings.Join(hitFields, ", "))
	if opts.Operation == "delete" {
		summaryText = fmt.Sprintf("Approval required to delete record(s) containing locked fields: %s", strings.Join(hitFields, ", "))
	} else if opts.Operation == "undo" {
		summaryText = fmt.Sprintf("Approval required to undo batch affecting locked fields: %s", strings.Join(hitFields, ", "))
	}

	// Never persist permanent orphan staged batches when no ApprovalRequester is configured.
	requester := s.resolveApprovalRequester()
	if requester == nil {
		return &ApprovalRequiredError{
			ApprovalID:   "",
			BatchID:      "",
			Status:       "approval_service_unavailable",
			LockedFields: hitFields,
			Message:      summaryText,
		}
	}

	var (
		batchID     string
		proposal    BatchProposal
		extractMode = extractModeApprovalLock
	)
	if opts.Operation == "delete" || opts.Operation == "undo" {
		batchID = uuid.NewString()
		extractMode = extractModeApprovalLock + ":" + opts.Operation
		proposal = BatchProposal{
			ProposalID: batchID,
			TableID:    schema.Table.ID,
			Summary:    BatchProposalSummary{TotalRows: len(rows)},
			Rows:       []ProposedRow{},
		}
	} else {
		prop, err := s.ProposeUpsertBatch(WithSystemGovernanceBypass(ctx), schema.Table.ID, actor, rows)
		if err != nil {
			return fmt.Errorf("stage approval-locked batch proposal: %w", err)
		}
		batchID = prop.ProposalID
		proposal = prop
	}

	stagedRec := StagedBatchRecord{
		ID:          batchID,
		TableID:     schema.Table.ID,
		SpaceID:     schema.Table.SpaceID,
		SummaryText: summaryText,
		ExtractMode: extractMode,
		Rows:        rows,
		Proposal:    proposal,
		CreatedBy:   actor.ID,
		CreatedAt:   time.Now().UTC(),
		ExpiresAt:   time.Now().UTC().Add(7 * 24 * time.Hour),
	}
	if err := s.SaveStagedBatch(ctx, stagedRec); err != nil {
		return fmt.Errorf("persist approval-locked staged batch: %w", err)
	}

	spaceSlug := s.resolveSpaceSlug(ctx, schema.Table.SpaceID, "")
	connectorSlug := resolveExternalConnectorSlug(ctx, schema, tableApprovalPayload{})
	payloadBytes, _ := json.Marshal(tableApprovalPayload{
		TableID:         schema.Table.ID,
		TableSlug:       schema.Table.Slug,
		SpaceID:         schema.Table.SpaceID,
		BatchID:         batchID,
		Operation:       opts.Operation,
		ReplaceData:     opts.ReplaceData,
		DeleteRecordIDs: opts.DeleteRecordIDs,
		UndoBatchID:     opts.UndoBatchID,
		ConnectorSlug:   connectorSlug,
		LockedFields:    hitFields,
		ActorID:         actor.ID,
		ActorType:       normalizeRecordActorType(actor.Type),
		ActorRunID:      actor.RunID,
		RowCount:        len(rows),
	})
	ctxSummaryBytes, _ := json.Marshal(map[string]any{
		"table_id":      schema.Table.ID,
		"table_name":    schema.Table.Name,
		"table_slug":    schema.Table.Slug,
		"batch_id":      batchID,
		"operation":     opts.Operation,
		"locked_fields": hitFields,
		"row_count":     len(rows),
		"summary":       summaryText,
	})

	approvalID, st, reqErr := requester.CreateTableApproval(ctx, TableApprovalRequest{
		OrgID:          schema.Table.OrgID,
		SpaceID:        schema.Table.SpaceID,
		SpaceSlug:      spaceSlug,
		TableID:        schema.Table.ID,
		TableSlug:      schema.Table.Slug,
		BatchID:        batchID,
		Kind:           ApprovalKindTableMutation,
		Actor:          actor,
		LockedFields:   hitFields,
		Summary:        summaryText,
		ContextSummary: ctxSummaryBytes,
		Payload:        payloadBytes,
	})
	if reqErr != nil {
		_, _ = s.DeleteStagedBatch(ctx, schema.Table.ID, batchID)
		return fmt.Errorf("create HITL approval ticket: %w", reqErr)
	}
	status := "pending"
	if strings.TrimSpace(st) != "" {
		status = st
	}

	return &ApprovalRequiredError{
		ApprovalID:   approvalID,
		BatchID:      batchID,
		Status:       status,
		LockedFields: hitFields,
		Message:      summaryText,
	}
}

func matchApprovalRuleFields(rule contracts.TableApprovalRule, changedKeys map[string]struct{}) []string {
	if len(rule.Fields) == 0 {
		out := make([]string, 0, len(changedKeys))
		for k := range changedKeys {
			out = append(out, k)
		}
		return out
	}
	var matched []string
	for _, f := range rule.Fields {
		fk := strings.TrimSpace(f)
		if _, ok := changedKeys[fk]; ok {
			matched = append(matched, fk)
		}
	}
	return matched
}

func evalApprovalRuleWhen(expr string, principal extsdk.Principal, rowData map[string]any) (bool, error) {
	// Support both policy AST syntax (`object.discount > 0.1`) and bare field names by wrapping rowData.
	return policy.EvalExpr(expr, principal, rowData)
}

// TableApprovalHook implements extsdk.ApprovalHook so L1 core/approvals decisions atomically commit
// approved staged batches (and delegate external_projection writebacks via L2 WritebackEnqueuer)
// or discard rejected batches with zero production data pollution.
type TableApprovalHook struct {
	store      *Store
	batchLocks sync.Map // batchID -> *sync.Mutex
}

var _ extsdk.ApprovalHook = (*TableApprovalHook)(nil)

// ApprovalHook returns an extsdk.ApprovalHook bound to s for Cordis Scope registration.
func (s *Store) ApprovalHook() *TableApprovalHook {
	return &TableApprovalHook{store: s}
}

// HandlesApprovalKind implements extsdk.ApprovalHook.
func (h *TableApprovalHook) HandlesApprovalKind(kind string) bool {
	return strings.TrimSpace(kind) == ApprovalKindTableMutation
}

func (h *TableApprovalHook) lockBatch(batchID string) func() {
	actual, _ := h.batchLocks.LoadOrStore(batchID, &sync.Mutex{})
	mu := actual.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// OnApprovalDecided implements extsdk.ApprovalHook with atomic transaction-scoped batch consumption
// and idempotent external writeback recovery.
func (h *TableApprovalHook) OnApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if h == nil || h.store == nil || !h.HandlesApprovalKind(evt.Kind) {
		return nil
	}
	var p tableApprovalPayload
	if len(evt.Payload) > 0 {
		_ = json.Unmarshal(evt.Payload, &p)
	}
	tableID := strings.TrimSpace(p.TableID)
	batchID := strings.TrimSpace(p.BatchID)
	if tableID == "" || batchID == "" {
		return nil
	}

	unlock := h.lockBatch(batchID)
	defer unlock()

	status := strings.ToLower(strings.TrimSpace(evt.Status))
	switch status {
	case "rejected", "cancelled", "expired":
		_, err := h.store.DeleteStagedBatch(ctx, tableID, batchID)
		return err
	case "approved":
		return h.applyApprovedBatchAtomically(ctx, evt, p, tableID, batchID)
	default:
		return nil
	}
}

func (h *TableApprovalHook) applyApprovedBatchAtomically(
	ctx context.Context,
	evt extsdk.ApprovalEvent,
	p tableApprovalPayload,
	tableID, batchID string,
) error {
	if h.store.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := h.store.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return err
	}

	commitActor := Actor{
		Type:  normalizeRecordActorType(p.ActorType),
		ID:    strings.TrimSpace(p.ActorID),
		RunID: strings.TrimSpace(p.ActorRunID),
	}
	if commitActor.ID == "" {
		commitActor.ID = strings.TrimSpace(evt.ActorID)
	}
	approvedCtx := WithApprovedExecution(WithSystemGovernanceBypass(ctx), evt.ApprovalID)

	enq := h.store.resolveWritebackEnqueuer()
	isExternalProjection := schema.Table.BackingMode == BackingModeExternalProjection
	var spaceSlug, connectorSlug string
	if isExternalProjection {
		spaceSlug = h.store.resolveSpaceSlug(ctx, schema.Table.SpaceID, "")
		connectorSlug = resolveExternalConnectorSlug(ctx, schema, p)
	}

	tx, err := h.store.pooled.Begin(approvedCtx)
	if err != nil {
		return fmt.Errorf("begin approved batch commit tx: %w", err)
	}
	defer func() { _ = tx.Rollback(approvedCtx) }()

	var (
		staged      StagedBatchRecord
		rowsRaw     []byte
		propRaw     []byte
		createdBy   *string
		extractMode string
	)
	err = tx.QueryRow(approvedCtx, `
		SELECT id::text, table_id::text, space_id::text, summary_text, extract_mode,
		       rows_json, proposal_json, created_by::text, created_at, expires_at
		FROM table_staged_batches
		WHERE id = $1::uuid AND table_id = $2::uuid
		FOR UPDATE
	`, batchID, tableID).Scan(
		&staged.ID, &staged.TableID, &staged.SpaceID, &staged.SummaryText, &extractMode,
		&rowsRaw, &propRaw, &createdBy, &staged.CreatedAt, &staged.ExpiresAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		_ = tx.Rollback(approvedCtx)
		// Staged batch was already atomically committed and consumed. If an outbox writeback
		// for this idempotency_key is still pending (e.g. retry after transient writeback error),
		// eagerly dispatch ONLY the outbox item without re-applying any local mutation!
		if isExternalProjection && enq != nil {
			dispatcher := NewWritebackOutboxDispatcher(h.store, WritebackOutboxDispatcherOptions{})
			if _, wbErr := dispatcher.DispatchByIdempotencyKey(ctx, batchID, true); wbErr != nil {
				return wbErr
			}
		}
		return nil
	}
	if err != nil {
		return mapPGError(err)
	}
	staged.ExtractMode = extractMode
	_ = json.Unmarshal(rowsRaw, &staged.Rows)
	_ = json.Unmarshal(propRaw, &staged.Proposal)

	var (
		recordIDs   []string
		recalcIDs   []string
		deletedRecs []Record
		notifyEnv   RealtimeEnvelope
		didLocalMut bool
		wbOp        = "table_batch_upsert"
	)

	if extractMode == extractModeApprovalCommittedWritebck {
		// Backward-compatibility recovery for pre-Wave-2 marker rows: migrate into transactional
		// outbox + delete staged marker atomically without duplicating local mutations.
		for _, pr := range staged.Proposal.Rows {
			if pr.RecordID != "" {
				recordIDs = append(recordIDs, pr.RecordID)
			}
		}
		if p.Operation == "delete" {
			wbOp = "table_batch_delete"
		} else if p.Operation == "undo" {
			wbOp = "table_batch_undo"
		}
		if isExternalProjection {
			if _, oErr := enqueueWritebackOutboxTx(approvedCtx, tx, WritebackOutboxInsertInput{
				TableID:        schema.Table.ID,
				BatchID:        batchID,
				ConnectorSlug:  connectorSlug,
				IdempotencyKey: batchID,
				Envelope: WritebackOutboxPayload{
					OrgID:         schema.Table.OrgID,
					SpaceID:       schema.Table.SpaceID,
					SpaceSlug:     spaceSlug,
					ConnectorSlug: connectorSlug,
					Operation:     wbOp,
					ApprovalID:    evt.ApprovalID,
					ActionID:      ApprovalKindTableMutation,
					ActorID:       commitActor.ID,
					Payload: map[string]any{
						"table_id":   schema.Table.ID,
						"table_slug": schema.Table.Slug,
						"batch_id":   batchID,
						"record_ids": recordIDs,
						"rows":       staged.Rows,
					},
				},
			}); oErr != nil {
				return oErr
			}
		}
		if _, err := tx.Exec(approvedCtx, `
			DELETE FROM table_staged_batches
			WHERE id = $1::uuid AND table_id = $2::uuid
		`, batchID, tableID); err != nil {
			return mapPGError(err)
		}
		if err := tx.Commit(approvedCtx); err != nil {
			return fmt.Errorf("commit legacy writeback outbox migration tx: %w", err)
		}
	} else {
		switch strings.ToLower(strings.TrimSpace(p.Operation)) {
		case "delete":
			wbOp = "table_batch_delete"
			driver := h.store.driverFor(schema.Table)
			targetIDs := p.DeleteRecordIDs
			if len(targetIDs) == 0 {
				for _, r := range staged.Rows {
					if rid := strings.TrimSpace(r.RecordID); rid != "" {
						targetIDs = append(targetIDs, rid)
					}
				}
			}
			for _, rid := range targetIDs {
				delRec, dErr := driver.SoftDeleteRecordTx(approvedCtx, tx, schema, rid, commitActor)
				if errors.Is(dErr, ErrNotFound) {
					continue
				}
				if dErr != nil {
					return dErr
				}
				recordIDs = append(recordIDs, delRec.ID)
				deletedRecs = append(deletedRecs, delRec)
			}
			if len(recordIDs) > 0 {
				notifyEnv, err = h.store.notifyTableChangeTx(approvedCtx, tx, RealtimeEnvelope{
					TableID: schema.Table.ID,
					Op:      RealtimeOpRecordDelete,
					RowIDs:  recordIDs,
					ActorID: commitActor.ID,
					BatchID: batchID,
				})
				if err != nil {
					return err
				}
			}

		case "undo":
			wbOp = "table_batch_undo"
			undoRes, touched, rIDs, nEnv, uErr := h.store.executeUndoBatchTx(approvedCtx, tx, schema, commitActor, p.UndoBatchID)
			if uErr != nil {
				return uErr
			}
			_ = undoRes
			recordIDs = touched
			recalcIDs = rIDs
			notifyEnv = nEnv

		default:
			for _, row := range staged.Rows {
				rec, uErr := h.store.upsertRecordTx(approvedCtx, tx, schema, commitActor, UpsertRecordInput{
					RecordID:            row.RecordID,
					ExpectedDataVersion: row.ExpectedDataVersion,
					Data:                row.Data,
					CellSources:         row.CellSources,
					ReplaceData:         p.ReplaceData && len(staged.Rows) == 1,
					BatchID:             batchID,
					SkipRecalc:          true,
				})
				if uErr != nil {
					return uErr
				}
				recordIDs = append(recordIDs, rec.ID)
				recalcIDs = append(recalcIDs, rec.ID)
			}
			if len(recordIDs) > 0 {
				notifyEnv, err = h.store.notifyTableChangeTx(approvedCtx, tx, RealtimeEnvelope{
					TableID: schema.Table.ID,
					Op:      RealtimeOpRecordUpsert,
					RowIDs:  recordIDs,
					ActorID: commitActor.ID,
					BatchID: batchID,
				})
				if err != nil {
					return err
				}
			}
		}

		// Atomic Transactional Outbox: persist local data + mark staged batch consumed + insert
		// durable idempotent row into `table_writeback_outbox` inside the EXACT SAME PG transaction!
		if isExternalProjection {
			if _, oErr := enqueueWritebackOutboxTx(approvedCtx, tx, WritebackOutboxInsertInput{
				TableID:        schema.Table.ID,
				BatchID:        batchID,
				ConnectorSlug:  connectorSlug,
				IdempotencyKey: batchID,
				Envelope: WritebackOutboxPayload{
					OrgID:         schema.Table.OrgID,
					SpaceID:       schema.Table.SpaceID,
					SpaceSlug:     spaceSlug,
					ConnectorSlug: connectorSlug,
					Operation:     wbOp,
					ApprovalID:    evt.ApprovalID,
					ActionID:      ApprovalKindTableMutation,
					ActorID:       commitActor.ID,
					Payload: map[string]any{
						"table_id":   schema.Table.ID,
						"table_slug": schema.Table.Slug,
						"batch_id":   batchID,
						"record_ids": recordIDs,
						"rows":       staged.Rows,
					},
				},
			}); oErr != nil {
				return oErr
			}
		}
		if _, err := tx.Exec(approvedCtx, `
			DELETE FROM table_staged_batches
			WHERE id = $1::uuid AND table_id = $2::uuid
		`, batchID, tableID); err != nil {
			return mapPGError(err)
		}

		if err := tx.Commit(approvedCtx); err != nil {
			return fmt.Errorf("commit approved batch tx: %w", err)
		}
		didLocalMut = true
	}

	if didLocalMut {
		if notifyEnv.TableID != "" {
			h.store.dispatchRealtimeAfterCommit(notifyEnv)
		}
		if hasComputedFields(schema.Fields) && len(recalcIDs) > 0 {
			if _, err := h.store.RecalculateRecords(approvedCtx, schema.Table.ID, recalcIDs); err != nil {
				return err
			}
		}
		if len(recordIDs) > 0 {
			h.store.recalculateReverseLinkedTables(approvedCtx, schema.Table.ID, recordIDs)
		}
		for _, delRec := range deletedRecs {
			h.store.publishRecordDeletedEvent(approvedCtx, schema.Table, delRec, commitActor, batchID)
		}
	}

	if isExternalProjection && enq != nil {
		// Best-effort immediate dispatch of the durably committed outbox item; on transient failure
		// the item stays safely persisted in `table_writeback_outbox` for WritebackOutboxDispatcher
		// exponential-backoff retry (or explicit OnApprovalDecided retry) with zero duplicate writes.
		dispatcher := NewWritebackOutboxDispatcher(h.store, WritebackOutboxDispatcherOptions{})
		if _, wbErr := dispatcher.DispatchByIdempotencyKey(ctx, batchID, true); wbErr != nil {
			return wbErr
		}
	}
	return nil
}
