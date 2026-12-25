package tables

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

const (
	// RLSGUCPrincipalID is the transaction-local PG17 GUC carrying the caller's principal ID.
	RLSGUCPrincipalID = "fdbase.principal_id"
	// RLSGUCSpaceID is the transaction-local PG17 GUC enforcing space-scoped Row Level Security.
	RLSGUCSpaceID = "fdbase.space_id"
	// RLSGUCRLSBypass is the transaction-local PG17 GUC enabling explicit trusted engine bypass.
	RLSGUCRLSBypass = "fdbase.rls_bypass"
)

// RLSSessionContext captures the transaction-local PG17 RLS GUC values resolved from ctx.
type RLSSessionContext struct {
	PrincipalID string
	SpaceID     string
	Bypass      bool
}

// ResolveRLSSessionContext extracts and validates transaction-local RLS GUC parameters from ctx and spaceID.
func ResolveRLSSessionContext(ctx context.Context, spaceID string) (RLSSessionContext, error) {
	trimmedSpace := strings.TrimSpace(spaceID)
	if trimmedSpace != "" {
		u, err := uuid.Parse(trimmedSpace)
		if err != nil {
			return RLSSessionContext{}, fmt.Errorf("%w: invalid rls space_id %q", ErrInvalid, spaceID)
		}
		trimmedSpace = u.String()
	}

	var principalID string
	if p, ok := PrincipalFromContext(ctx); ok {
		principalID = strings.TrimSpace(p.UserID)
	}

	return RLSSessionContext{
		PrincipalID: principalID,
		SpaceID:     trimmedSpace,
		Bypass:      isSystemGovernanceBypass(ctx),
	}, nil
}

// ApplyRLSSessionTx injects transaction-scoped PG17 GUCs (`SET LOCAL` semantics via `set_config(..., true)`)
// onto tx so connection pooling (PgBouncer transaction mode) never leaks tenant state across transactions.
func ApplyRLSSessionTx(ctx context.Context, tx pgx.Tx, spaceID string) error {
	if tx == nil {
		return fmt.Errorf("%w: transaction is nil", ErrInvalid)
	}
	rlsCtx, err := ResolveRLSSessionContext(ctx, spaceID)
	if err != nil {
		return err
	}
	bypassVal := "off"
	if rlsCtx.Bypass {
		bypassVal = "on"
	}
	if _, err := tx.Exec(ctx, `
		SELECT
			set_config($1, $2, true),
			set_config($3, $4, true),
			set_config($5, $6, true)
	`,
		RLSGUCPrincipalID, rlsCtx.PrincipalID,
		RLSGUCSpaceID, rlsCtx.SpaceID,
		RLSGUCRLSBypass, bypassVal,
	); err != nil {
		return mapPGError(err)
	}
	return nil
}

// WithRLSTx opens a PG17 transaction on s.pooled, applies ApplyRLSSessionTx(ctx, tx, spaceID),
// executes fn, and commits if fn succeeds (rolling back automatically on error).
func (s *Store) WithRLSTx(ctx context.Context, spaceID string, fn func(pgx.Tx) error) error {
	if s == nil || s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if fn == nil {
		return fmt.Errorf("%w: transaction callback is nil", ErrInvalid)
	}
	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin rls tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := ApplyRLSSessionTx(ctx, tx, spaceID); err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit rls tx: %w", err)
	}
	return nil
}

// CompileStorageAwareOSP provides a unified storage-aware OSP rowFilter compilation entrypoint
// across Tier-1 JSONB (`table_records.data`) and Tier-2 physical tables (`mod_tables_data.*`),
// delegating type classification and dialect resolution to `pkg/extsdk/policy`.
func CompileStorageAwareOSP(
	schema TableWithSchema,
	rowFilter string,
	principal extsdk.Principal,
	tableAlias string,
	argOffset int,
) (policy.CompiledOSP, error) {
	isPhysical := schema.Table.StorageTier == StorageTierPhysical
	fieldTypes := make(map[string]string, len(schema.Fields))
	var colMap map[string]string
	if isPhysical {
		colMap = make(map[string]string, len(schema.Fields))
	}
	for _, f := range schema.Fields {
		fieldTypes[f.FieldKey] = policy.NormalizeStorageFieldType(f.Type)
		if isPhysical && isSafePhysicalColName(f.PhysicalCol) {
			colMap[f.FieldKey] = f.PhysicalCol
		}
	}
	opts := policy.BuildStorageCompileOptions(isPhysical, fieldTypes, colMap, tableAlias, argOffset)
	compiled, err := policy.CompileOSPWithOptions(rowFilter, opts, principal)
	if err != nil {
		return policy.CompiledOSP{}, fmt.Errorf("%w: compile OSP rowFilter: %v", ErrForbidden, err)
	}
	return compiled, nil
}

// FilterPresenceForSubscriber prevents leaking OSP-hidden record IDs through collaborator cursors.
func (s *Store) FilterPresenceForSubscriber(ctx context.Context, tableID string, p PresenceState) PresenceState {
	if s == nil || strings.TrimSpace(p.RecordID) == "" {
		return p
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		p.RecordID = ""
		p.FieldKey = ""
		return p
	}
	pol, _, govErr := s.resolveGovernance(ctx, schema)
	if govErr != nil {
		p.RecordID = ""
		p.FieldKey = ""
		return p
	}
	if pol != nil && strings.TrimSpace(pol.RowFilter) != "" {
		res, qErr := s.QueryRecords(ctx, tableID, QueryRecordsInput{
			RecordIDs:        []string{p.RecordID},
			Limit:            1,
			CanViewSensitive: false,
			SkipTotal:        true,
		})
		if qErr != nil || len(res.Items) == 0 {
			p.RecordID = ""
			p.FieldKey = ""
			p.Editing = false
		}
	}
	return p
}

// FilterRealtimeEnvelopeForSubscriber enforces zero-trust OSP rowFilter, PSP propertyMasks, and
// dynamic (live-schema) Sensitive column stripping per SSE subscriber before emitting any frame.
// Returns (env, false) when the subscriber is not authorized to observe the mutated row(s).
func (s *Store) FilterRealtimeEnvelopeForSubscriber(
	ctx context.Context,
	tableID string,
	canViewSensitive bool,
	env RealtimeEnvelope,
) (RealtimeEnvelope, bool) {
	return s.FilterRealtimeEnvelopeForSubscriberWithMode(ctx, tableID, canViewSensitive, env, false)
}

// FilterRealtimeEnvelopeForSubscriberWithMode enforces zero-trust OSP+PSP+Sensitive filtering per
// SSE subscriber, emitting either a strict zero-plaintext pointer frame (`pointerOnlyMode == true`)
// or a subscriber-authorized hydrated delta via live `GetRecord` (`pointerOnlyMode == false`).
func (s *Store) FilterRealtimeEnvelopeForSubscriberWithMode(
	ctx context.Context,
	tableID string,
	canViewSensitive bool,
	env RealtimeEnvelope,
	pointerOnlyMode bool,
) (RealtimeEnvelope, bool) {
	if s == nil || env.Op == RealtimeOpPresence {
		return env, true
	}
	if env.Op == RealtimeOpBatchInvalidation {
		env.ChangedFields = nil
		env.Computed = nil
		env.ChangedKeys = nil
		env.RecordID = ""
		env.RowIDs = nil
		env.PointerOnly = true
		return env, true
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return RealtimeEnvelope{}, false
	}
	pol, principal, govErr := s.resolveGovernance(ctx, schema)
	if govErr != nil {
		// Fail closed on governance policy resolution errors.
		return RealtimeEnvelope{}, false
	}

	sensitiveKeys := make(map[string]struct{})
	if !canViewSensitive {
		for _, f := range schema.Fields {
			if f.Sensitive {
				sensitiveKeys[f.FieldKey] = struct{}{}
			}
		}
	}

	hasOSP := pol != nil && strings.TrimSpace(pol.RowFilter) != ""
	hasPSP := pol != nil && len(pol.PropertyMasks) > 0

	// 1. Record deletion: verify OSP visibility against the soft-deleted row(s) so hidden row IDs never leak.
	if env.Op == RealtimeOpRecordDelete {
		env.ChangedFields = nil
		env.Computed = nil
		env.ChangedKeys = nil
		env.PointerOnly = true
		if !hasOSP {
			return env, true
		}
		targetIDs := env.RowIDs
		if len(targetIDs) == 0 && strings.TrimSpace(env.RecordID) != "" {
			targetIDs = []string{strings.TrimSpace(env.RecordID)}
		}
		if len(targetIDs) == 0 {
			return RealtimeEnvelope{}, false
		}
		res, qErr := s.QueryRecords(ctx, tableID, QueryRecordsInput{
			RecordIDs:        targetIDs,
			Limit:            len(targetIDs),
			CanViewSensitive: canViewSensitive,
			IncludeDeleted:   true,
			SkipTotal:        true,
		})
		if qErr != nil || len(res.Items) == 0 {
			return RealtimeEnvelope{}, false
		}
		visible := make([]string, 0, len(res.Items))
		for _, it := range res.Items {
			visible = append(visible, it.ID)
		}
		env.RowIDs = visible
		if len(visible) == 1 {
			env.RecordID = visible[0]
		} else {
			env.RecordID = ""
		}
		return env, true
	}

	// 2. Single-record cell_patch / record_upsert:
	//    - In pointerOnlyMode: verify OSP visibility, strip sensitive/PSP-stripped keys, emit ZERO plaintext.
	//    - In hydrated mode: re-hydrate authorized fields via live GetRecord(ctx) whenever OSP, PSP, or
	//      a cross-node pointer-only pg_notify frame has no local plaintext.
	if strings.TrimSpace(env.RecordID) != "" {
		touchedKeys := env.ChangedKeys
		if len(touchedKeys) == 0 && len(env.ChangedFields) > 0 {
			touchedKeys = collectSortedMapKeys(env.ChangedFields)
		}
		if pointerOnlyMode {
			var pspActions map[string]policy.MaskAction
			if hasOSP || hasPSP {
				rec, gErr := s.GetRecord(ctx, tableID, env.RecordID, canViewSensitive)
				if gErr != nil {
					return RealtimeEnvelope{}, false
				}
				if hasPSP {
					pspActions = policy.EvaluatePSPForObject(pol.PropertyMasks, principal, nil, rec.Data)
				}
				if env.DataVersion == 0 {
					env.DataVersion = rec.DataVersion
				}
			}
			filteredKeys := make([]string, 0, len(touchedKeys))
			for _, k := range touchedKeys {
				if _, blocked := sensitiveKeys[k]; blocked {
					continue
				}
				if act, masked := pspActions[k]; masked && act.Strip {
					continue
				}
				filteredKeys = append(filteredKeys, k)
			}
			env.ChangedKeys = filteredKeys
			env.ChangedFields = nil
			env.Computed = nil
			env.PointerOnly = true
			if len(env.RowIDs) == 0 {
				env.RowIDs = []string{env.RecordID}
			}
			return env, true
		}
		if hasOSP || hasPSP || (env.PointerOnly && len(env.ChangedFields) == 0) {
			rec, gErr := s.GetRecord(ctx, tableID, env.RecordID, canViewSensitive)
			if gErr != nil {
				// Hidden by OSP or gone -> zero existence oracle.
				return RealtimeEnvelope{}, false
			}
			pspActions := map[string]policy.MaskAction{}
			if hasPSP {
				pspActions = policy.EvaluatePSPForObject(pol.PropertyMasks, principal, nil, rec.Data)
			}
			filteredKeys := make([]string, 0, len(touchedKeys))
			filteredChanged := make(map[string]any, len(touchedKeys))
			for _, k := range touchedKeys {
				if _, blocked := sensitiveKeys[k]; blocked {
					continue
				}
				if act, masked := pspActions[k]; masked && act.Strip {
					continue
				}
				if val, exists := rec.Data[k]; exists {
					filteredChanged[k] = val
					filteredKeys = append(filteredKeys, k)
				} else if act, masked := pspActions[k]; masked && !act.Strip {
					filteredChanged[k] = act.MaskValue
					filteredKeys = append(filteredKeys, k)
				}
			}
			env.ChangedKeys = filteredKeys
			env.PointerOnly = false
			if len(filteredChanged) > 0 {
				env.ChangedFields = filteredChanged
			} else {
				env.ChangedFields = nil
			}
			if len(env.Computed) > 0 {
				filteredComp := make(map[string]any, len(env.Computed))
				for k := range env.Computed {
					if _, blocked := sensitiveKeys[k]; blocked {
						continue
					}
					if val, exists := rec.Computed[k]; exists {
						filteredComp[k] = val
					}
				}
				if len(filteredComp) > 0 {
					env.Computed = filteredComp
				} else {
					env.Computed = nil
				}
			}
			return env, true
		}

		// No OSP/PSP bound, only dynamic Sensitive stripping.
		env.PointerOnly = len(env.ChangedFields) == 0
		if len(sensitiveKeys) > 0 {
			if len(env.ChangedFields) > 0 {
				clean := make(map[string]any, len(env.ChangedFields))
				for k, v := range env.ChangedFields {
					if _, blocked := sensitiveKeys[k]; !blocked {
						clean[k] = v
					}
				}
				if len(clean) > 0 {
					env.ChangedFields = clean
				} else {
					env.ChangedFields = nil
				}
			}
			if len(env.Computed) > 0 {
				clean := make(map[string]any, len(env.Computed))
				for k, v := range env.Computed {
					if _, blocked := sensitiveKeys[k]; !blocked {
						clean[k] = v
					}
				}
				if len(clean) > 0 {
					env.Computed = clean
				} else {
					env.Computed = nil
				}
			}
			if len(env.ChangedKeys) > 0 {
				cleanKeys := make([]string, 0, len(env.ChangedKeys))
				for _, k := range env.ChangedKeys {
					if _, blocked := sensitiveKeys[k]; !blocked {
						cleanKeys = append(cleanKeys, k)
					}
				}
				env.ChangedKeys = cleanKeys
			}
		}
		return env, true
	}

	// 3. Multi-row pointer envelope (RowIDs): filter visible RowIDs under OSP and never expose plaintext values.
	env.ChangedFields = nil
	env.Computed = nil
	env.PointerOnly = true
	if hasOSP && len(env.RowIDs) > 0 {
		res, qErr := s.QueryRecords(ctx, tableID, QueryRecordsInput{
			RecordIDs:        env.RowIDs,
			Limit:            len(env.RowIDs),
			CanViewSensitive: canViewSensitive,
			SkipTotal:        true,
		})
		if qErr != nil || len(res.Items) == 0 {
			return RealtimeEnvelope{}, false
		}
		visible := make([]string, 0, len(res.Items))
		for _, it := range res.Items {
			visible = append(visible, it.ID)
		}
		env.RowIDs = visible
	}
	return env, true
}

// ensureRecordVisibleByOSP enforces OSP rowFilter on single-record write/delete paths.
// Returns ErrNotFound (zero existence oracle) when the target record is outside caller's OSP scope.
func (s *Store) ensureRecordVisibleByOSP(
	ctx context.Context,
	schema TableWithSchema,
	pol *contracts.TableGovernancePolicy,
	recordID string,
) error {
	if pol == nil || strings.TrimSpace(pol.RowFilter) == "" || strings.TrimSpace(recordID) == "" {
		return nil
	}
	res, err := s.QueryRecords(ctx, schema.Table.ID, QueryRecordsInput{
		RecordIDs:        []string{recordID},
		Limit:            1,
		CanViewSensitive: true,
		SkipTotal:        true,
	})
	if err != nil {
		return err
	}
	if len(res.Items) == 0 {
		return fmt.Errorf("%w: record %s", ErrNotFound, recordID)
	}
	return nil
}

// filterRecordIDsByOSP returns the subset of recordIDs visible under the caller's OSP rowFilter.
func (s *Store) filterRecordIDsByOSP(
	ctx context.Context,
	schema TableWithSchema,
	pol *contracts.TableGovernancePolicy,
	recordIDs []string,
) (map[string]struct{}, error) {
	if pol == nil || strings.TrimSpace(pol.RowFilter) == "" || len(recordIDs) == 0 {
		return nil, nil
	}
	allowed := make(map[string]struct{}, len(recordIDs))
	const chunkSz = MaxQueryLimit
	for start := 0; start < len(recordIDs); start += chunkSz {
		end := start + chunkSz
		if end > len(recordIDs) {
			end = len(recordIDs)
		}
		chunk := recordIDs[start:end]
		res, err := s.QueryRecords(ctx, schema.Table.ID, QueryRecordsInput{
			RecordIDs:        chunk,
			Limit:            len(chunk),
			CanViewSensitive: true,
			SkipTotal:        true,
		})
		if err != nil {
			return nil, err
		}
		for _, item := range res.Items {
			allowed[item.ID] = struct{}{}
		}
	}
	return allowed, nil
}
