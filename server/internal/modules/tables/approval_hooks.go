package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

// ApprovalKindTableMutation is the canonical L1 core/approvals kind for HITL-gated mutations
// targeting tables.approval_lock_fields or Ontology TableGovernancePolicy.ApprovalRules.
const ApprovalKindTableMutation = "table.mutation"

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

type tableApprovalPayload struct {
	TableID      string   `json:"table_id"`
	TableSlug    string   `json:"table_slug,omitempty"`
	SpaceID      string   `json:"space_id"`
	BatchID      string   `json:"batch_id"`
	LockedFields []string `json:"locked_fields,omitempty"`
	ActorID      string   `json:"actor_id,omitempty"`
	ActorType    string   `json:"actor_type,omitempty"`
	ActorRunID   string   `json:"actor_run_id,omitempty"`
	RowCount     int      `json:"row_count,omitempty"`
}

// checkAndStageApprovalIfRequired intercepts mutations on UpsertRecord, PatchRecordCells,
// BulkRecords, and CommitBatch whenever any modified field hits tables.approval_lock_fields
// or bound TableGovernancePolicy.ApprovalLockFields / ApprovalRules.
func (s *Store) checkAndStageApprovalIfRequired(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	rows []BatchRowInput,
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
	if len(lockSet) == 0 && len(approvalRules) == 0 {
		return nil
	}

	// Pre-load existing rows for updates so unchanged locked values do not false-trigger approval.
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

	hitSet := make(map[string]struct{})
	for _, row := range rows {
		if len(row.Data) == 0 {
			continue
		}
		var existingData map[string]any
		if rid := strings.TrimSpace(row.RecordID); rid != "" {
			if ex, ok := existingByID[rid]; ok {
				existingData = ex.Data
			}
		}

		changedKeys := make(map[string]struct{}, len(row.Data))
		mergedRow := cloneMap(existingData)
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
		if len(changedKeys) == 0 {
			continue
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

	if len(hitSet) == 0 {
		return nil
	}

	hitFields := make([]string, 0, len(hitSet))
	for k := range hitSet {
		hitFields = append(hitFields, k)
	}
	sort.Strings(hitFields)

	// Stage the blocked mutation into durable table_staged_batches for HITL review & atomic commit.
	proposal, err := s.ProposeUpsertBatch(WithSystemGovernanceBypass(ctx), schema.Table.ID, actor, rows)
	if err != nil {
		return fmt.Errorf("stage approval-locked batch proposal: %w", err)
	}
	summaryText := fmt.Sprintf("Approval required for locked fields: %s", strings.Join(hitFields, ", "))
	stagedRec := StagedBatchRecord{
		ID:          proposal.ProposalID,
		TableID:     schema.Table.ID,
		SpaceID:     schema.Table.SpaceID,
		SummaryText: summaryText,
		ExtractMode: "approval_lock",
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
	payloadBytes, _ := json.Marshal(tableApprovalPayload{
		TableID:      schema.Table.ID,
		TableSlug:    schema.Table.Slug,
		SpaceID:      schema.Table.SpaceID,
		BatchID:      proposal.ProposalID,
		LockedFields: hitFields,
		ActorID:      actor.ID,
		ActorType:    normalizeRecordActorType(actor.Type),
		ActorRunID:   actor.RunID,
		RowCount:     len(rows),
	})
	ctxSummaryBytes, _ := json.Marshal(map[string]any{
		"table_id":      schema.Table.ID,
		"table_name":    schema.Table.Name,
		"table_slug":    schema.Table.Slug,
		"batch_id":      proposal.ProposalID,
		"locked_fields": hitFields,
		"row_count":     len(rows),
		"summary":       summaryText,
	})

	approvalID := ""
	status := "pending"
	if requester := s.resolveApprovalRequester(); requester != nil {
		appID, st, reqErr := requester.CreateTableApproval(ctx, TableApprovalRequest{
			OrgID:          schema.Table.OrgID,
			SpaceID:        schema.Table.SpaceID,
			SpaceSlug:      spaceSlug,
			TableID:        schema.Table.ID,
			TableSlug:      schema.Table.Slug,
			BatchID:        proposal.ProposalID,
			Kind:           ApprovalKindTableMutation,
			Actor:          actor,
			LockedFields:   hitFields,
			Summary:        summaryText,
			ContextSummary: ctxSummaryBytes,
			Payload:        payloadBytes,
		})
		if reqErr != nil {
			_, _ = s.DeleteStagedBatch(ctx, schema.Table.ID, proposal.ProposalID)
			return fmt.Errorf("create HITL approval ticket: %w", reqErr)
		}
		approvalID = appID
		if strings.TrimSpace(st) != "" {
			status = st
		}
	}

	return &ApprovalRequiredError{
		ApprovalID:   approvalID,
		BatchID:      proposal.ProposalID,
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
	store *Store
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

// OnApprovalDecided implements extsdk.ApprovalHook.
func (h *TableApprovalHook) OnApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if h == nil || h.store == nil || !h.HandlesApprovalKind(evt.Kind) {
		return nil
	}
	var p tableApprovalPayload
	if len(evt.Payload) > 0 {
		_ = json.Unmarshal(evt.Payload, &p)
	}
	if strings.TrimSpace(p.TableID) == "" || strings.TrimSpace(p.BatchID) == "" {
		return nil
	}

	status := strings.ToLower(strings.TrimSpace(evt.Status))
	switch status {
	case "rejected", "cancelled", "expired":
		_, err := h.store.DeleteStagedBatch(ctx, p.TableID, p.BatchID)
		return err
	case "approved":
		batch, found, err := h.store.GetStagedBatch(ctx, p.TableID, p.BatchID)
		if err != nil {
			return err
		}
		if !found {
			// Idempotent no-op if already committed by another delivery channel.
			return nil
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
		commitRes, err := h.store.CommitBatch(approvedCtx, p.TableID, commitActor, batch.ID, batch.Rows)
		if err != nil {
			return err
		}
		_, _ = h.store.DeleteStagedBatch(ctx, p.TableID, p.BatchID)

		// Delegate external_projection writeback to modules/connectors via L2 extsdk.WritebackEnqueuer
		// (zero cross-module import of modules/connectors, zero cross-table SQL).
		schema, sErr := h.store.GetTableWithSchema(ctx, p.TableID)
		if sErr == nil && schema.Table.BackingMode == BackingModeExternalProjection {
			if enq := h.store.resolveWritebackEnqueuer(); enq != nil {
				spaceSlug := h.store.resolveSpaceSlug(ctx, schema.Table.SpaceID, "")
				_, wbErr := enq.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
					OrgID:          schema.Table.OrgID,
					SpaceID:        schema.Table.SpaceID,
					SpaceSlug:      spaceSlug,
					ConnectorSlug:  schema.Table.Slug,
					IdempotencyKey: batch.ID,
					Operation:      "table_batch_upsert",
					ApprovalID:     evt.ApprovalID,
					ActionID:       ApprovalKindTableMutation,
					ActorID:        commitActor.ID,
					Payload: map[string]any{
						"table_id":   schema.Table.ID,
						"table_slug": schema.Table.Slug,
						"batch_id":   commitRes.BatchID,
						"record_ids": commitRes.RecordIDs,
						"rows":       batch.Rows,
					},
				})
				if wbErr != nil {
					return wbErr
				}
			}
		}
		return nil
	default:
		return nil
	}
}
