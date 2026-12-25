package connectors

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
)

// Conflict resolution statuses persisted in connector_sync_conflicts.
const (
	ConflictStatusOpen           = "open"
	ConflictStatusResolvedLocal  = "resolved_local"
	ConflictStatusResolvedRemote = "resolved_remote"
	ConflictStatusResolvedMerged = "resolved_merged"
	ConflictStatusDismissed      = "dismissed"
)

// FieldConflict describes a single field where both local and remote diverged from the base snapshot.
type FieldConflict struct {
	Field  string `json:"field"`
	Base   any    `json:"base,omitempty"`
	Local  any    `json:"local,omitempty"`
	Remote any    `json:"remote,omitempty"`
}

// ThreeWayMergeResult captures the deterministic field-level 3-way merge outcome.
type ThreeWayMergeResult struct {
	Merged            map[string]any  `json:"merged"`
	HasConflict       bool            `json:"has_conflict"`
	AutoMergedFields  []string        `json:"auto_merged_fields,omitempty"`
	ConflictingFields []FieldConflict `json:"conflicting_fields,omitempty"`
}

// ThreeWayMerge performs a deterministic field-level 3-way merge across base, local, and remote payloads.
//   - Disjoint field edits (only local OR only remote changed a key relative to base) auto-merge cleanly.
//   - Convergent edits (both local and remote changed a key to the same value) auto-merge cleanly.
//   - Same-field divergent edits (both local and remote changed the same key to different values)
//     are reported in ConflictingFields with HasConflict = true for human arbitration.
func ThreeWayMerge(base, local, remote map[string]any) ThreeWayMergeResult {
	keysMap := make(map[string]struct{}, len(base)+len(local)+len(remote))
	for k := range base {
		if !volatileChecksumKeys[strings.ToLower(strings.TrimSpace(k))] {
			keysMap[k] = struct{}{}
		}
	}
	for k := range local {
		if !volatileChecksumKeys[strings.ToLower(strings.TrimSpace(k))] {
			keysMap[k] = struct{}{}
		}
	}
	for k := range remote {
		if !volatileChecksumKeys[strings.ToLower(strings.TrimSpace(k))] {
			keysMap[k] = struct{}{}
		}
	}
	keys := make([]string, 0, len(keysMap))
	for k := range keysMap {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	res := ThreeWayMergeResult{
		Merged:            make(map[string]any, len(keys)),
		AutoMergedFields:  make([]string, 0),
		ConflictingFields: make([]FieldConflict, 0),
	}

	for _, k := range keys {
		bVal, hasB := base[k]
		lVal, hasL := local[k]
		rVal, hasR := remote[k]

		localChanged := hasL != hasB || (hasL && !canonicalValuesEqual(bVal, lVal))
		remoteChanged := hasR != hasB || (hasR && !canonicalValuesEqual(bVal, rVal))

		switch {
		case !localChanged && !remoteChanged:
			if hasB {
				res.Merged[k] = bVal
			}
		case localChanged && !remoteChanged:
			if hasL {
				res.Merged[k] = lVal
			}
			res.AutoMergedFields = append(res.AutoMergedFields, k)
		case !localChanged && remoteChanged:
			if hasR {
				res.Merged[k] = rVal
			}
			res.AutoMergedFields = append(res.AutoMergedFields, k)
		default:
			// Both changed: check if they converged to the same value.
			if hasL == hasR && (!hasL || canonicalValuesEqual(lVal, rVal)) {
				if hasL {
					res.Merged[k] = lVal
				}
				res.AutoMergedFields = append(res.AutoMergedFields, k)
				continue
			}
			// Same-field divergent edit -> human arbitration required.
			res.HasConflict = true
			res.ConflictingFields = append(res.ConflictingFields, FieldConflict{
				Field:  k,
				Base:   bVal,
				Local:  lVal,
				Remote: rVal,
			})
			if hasR {
				res.Merged[k] = rVal
			}
		}
	}
	return res
}

func canonicalValuesEqual(a, b any) bool {
	na := normalizeChecksumValue(a, 0)
	nb := normalizeChecksumValue(b, 0)
	ba, errA := json.Marshal(na)
	bb, errB := json.Marshal(nb)
	if errA != nil || errB != nil {
		return false
	}
	return string(ba) == string(bb)
}

// SyncConflict represents a persisted Tier-3 human arbitration queue record (3-column diff).
type SyncConflict struct {
	ID                string          `json:"id"`
	OrgID             string          `json:"org_id"`
	SpaceID           string          `json:"space_id"`
	ConnectorID       string          `json:"connector_id"`
	SourceTable       string          `json:"source_table"`
	SourcePK          string          `json:"source_pk"`
	BasePayload       map[string]any  `json:"base_payload"`
	LocalPayload      map[string]any  `json:"local_payload"`
	RemotePayload     map[string]any  `json:"remote_payload"`
	ConflictingFields []FieldConflict `json:"conflicting_fields"`
	LocalETag         string          `json:"local_etag,omitempty"`
	RemoteETag        string          `json:"remote_etag,omitempty"`
	Status            string          `json:"status"`
	ResolvedBy        string          `json:"resolved_by,omitempty"`
	ResolvedAt        *time.Time      `json:"resolved_at,omitempty"`
	CreatedAt         time.Time       `json:"created_at"`
	UpdatedAt         time.Time       `json:"updated_at"`
}

// RecordSyncConflictInput configures inserting a Tier-3 conflict arbitration record.
type RecordSyncConflictInput struct {
	OrgID             string
	SpaceID           string
	ConnectorID       string
	SourceTable       string
	SourcePK          string
	BasePayload       map[string]any
	LocalPayload      map[string]any
	RemotePayload     map[string]any
	ConflictingFields []FieldConflict
	LocalETag         string
	RemoteETag        string
}

// ListSyncConflictsFilter filters human arbitration queue queries.
type ListSyncConflictsFilter struct {
	OrgID       string
	SpaceID     string
	ConnectorID string
	Status      string
	Limit       int
	Offset      int
}

// ResolveSyncConflictInput specifies how an operator resolves a queued conflict.
type ResolveSyncConflictInput struct {
	Resolution    string         `json:"resolution"` // resolved_local | resolved_remote | resolved_merged | dismissed
	MergedPayload map[string]any `json:"merged_payload,omitempty"`
	ActorID       string         `json:"actor_id,omitempty"`
}

// ReconcileConcurrentUpdateInput drives the 3-tier concurrency strategy (ETag check -> 3-way merge -> conflict queue).
type ReconcileConcurrentUpdateInput struct {
	OrgID                string
	SpaceID              string
	ConnectorID          string
	SourceTable          string
	SourcePK             string
	ExpectedETag         string
	RemoteETag           string
	BasePayload          map[string]any
	LocalPayload         map[string]any
	RemotePayload        map[string]any
	AttemptThreeWayMerge bool
}

// ReconcileConcurrentUpdateResult reports the outcome of 3-tier conflict reconciliation.
type ReconcileConcurrentUpdateResult struct {
	Outcome           string          `json:"outcome"` // clean | auto_merged | queued_for_arbitration
	MergedPayload     map[string]any  `json:"merged_payload,omitempty"`
	AutoMergedFields  []string        `json:"auto_merged_fields,omitempty"`
	ConflictingFields []FieldConflict `json:"conflicting_fields,omitempty"`
	Conflict          *SyncConflict   `json:"conflict,omitempty"`
}

// ReconcileConcurrentUpdate evaluates the 3-tier conflict policy:
//   - Tier 1: if ExpectedETag != current projection ETag and AttemptThreeWayMerge is false -> ErrStaleETag (CONFLICT_STALE_ETAG).
//   - Tier 2: if AttemptThreeWayMerge is true, runs ThreeWayMerge(base, local, remote); disjoint edits auto-merge cleanly.
//   - Tier 3: same-field concurrent conflicts are persisted into connector_sync_conflicts for human arbitration.
func (s *Service) ReconcileConcurrentUpdate(ctx context.Context, in ReconcileConcurrentUpdateInput) (*ReconcileConcurrentUpdateResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	src, err := s.GetSource(ctx, in.OrgID, in.ConnectorID)
	if err != nil {
		return nil, err
	}
	if in.SpaceID != "" && src.SpaceID != in.SpaceID {
		return nil, ErrNotFound
	}
	sourceTable := strings.TrimSpace(in.SourceTable)
	if sourceTable == "" {
		sourceTable = src.SourceTable
	}
	sourcePK := strings.TrimSpace(in.SourcePK)
	if sourcePK == "" {
		return nil, fmt.Errorf("%w: source_pk is required", ErrInvalidInput)
	}

	snap, err := s.lookupProjectionSnapshot(ctx, src.ID, sourceTable, sourcePK)
	if err != nil {
		return nil, err
	}
	remoteETag := strings.TrimSpace(in.RemoteETag)
	if remoteETag == "" {
		remoteETag = snap.SourceETag
	}
	expectedETag := strings.TrimSpace(in.ExpectedETag)
	etagMismatch := expectedETag != "" && remoteETag != "" && expectedETag != remoteETag

	if !etagMismatch {
		return &ReconcileConcurrentUpdateResult{
			Outcome:       "clean",
			MergedPayload: in.LocalPayload,
		}, nil
	}

	if !in.AttemptThreeWayMerge {
		return nil, fmt.Errorf("%w: expected etag %q does not match current source_etag %q", ErrStaleETag, expectedETag, remoteETag)
	}

	base := in.BasePayload
	if base == nil {
		base = snap.BasePayload
	}
	if base == nil {
		base = map[string]any{}
	}
	remote := in.RemotePayload
	if remote == nil {
		remote = snap.Payload
	}
	if remote == nil {
		remote = map[string]any{}
	}
	local := in.LocalPayload
	if local == nil {
		local = map[string]any{}
	}

	merged := ThreeWayMerge(base, local, remote)
	if !merged.HasConflict {
		return &ReconcileConcurrentUpdateResult{
			Outcome:          "auto_merged",
			MergedPayload:    merged.Merged,
			AutoMergedFields: merged.AutoMergedFields,
		}, nil
	}

	conflict, err := s.RecordSyncConflict(ctx, RecordSyncConflictInput{
		OrgID:             src.OrgID,
		SpaceID:           src.SpaceID,
		ConnectorID:       src.ID,
		SourceTable:       sourceTable,
		SourcePK:          sourcePK,
		BasePayload:       base,
		LocalPayload:      local,
		RemotePayload:     remote,
		ConflictingFields: merged.ConflictingFields,
		LocalETag:         expectedETag,
		RemoteETag:        remoteETag,
	})
	if err != nil {
		return nil, err
	}
	return &ReconcileConcurrentUpdateResult{
		Outcome:           "queued_for_arbitration",
		ConflictingFields: merged.ConflictingFields,
		Conflict:          conflict,
	}, nil
}

// RecordSyncConflict persists a Tier-3 concurrent conflict record into connector_sync_conflicts
// and writes an immutable audit log entry.
func (s *Service) RecordSyncConflict(ctx context.Context, in RecordSyncConflictInput) (*SyncConflict, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if strings.TrimSpace(in.OrgID) == "" || strings.TrimSpace(in.SpaceID) == "" ||
		strings.TrimSpace(in.ConnectorID) == "" || strings.TrimSpace(in.SourcePK) == "" {
		return nil, fmt.Errorf("%w: org_id, space_id, connector_id, and source_pk are required", ErrInvalidInput)
	}
	baseJSON, _ := json.Marshal(nonNilMap(in.BasePayload))
	localJSON, _ := json.Marshal(nonNilMap(in.LocalPayload))
	remoteJSON, _ := json.Marshal(nonNilMap(in.RemotePayload))
	fields := in.ConflictingFields
	if fields == nil {
		fields = []FieldConflict{}
	}
	fieldsJSON, _ := json.Marshal(fields)

	const q = `
		INSERT INTO connector_sync_conflicts (
			org_id, space_id, connector_id, source_table, source_pk,
			base_payload, local_payload, remote_payload, conflicting_fields,
			local_etag, remote_etag, status
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5,
			$6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb,
			$10, $11, $12
		)
		RETURNING id::text, org_id::text, space_id::text, connector_id::text, source_table, source_pk,
		          base_payload, local_payload, remote_payload, conflicting_fields,
		          local_etag, remote_etag, status, resolved_by, resolved_at, created_at, updated_at
	`
	conflict, err := scanSyncConflict(s.pool.QueryRow(ctx, q,
		in.OrgID, in.SpaceID, in.ConnectorID, in.SourceTable, in.SourcePK,
		baseJSON, localJSON, remoteJSON, fieldsJSON,
		strings.TrimSpace(in.LocalETag), strings.TrimSpace(in.RemoteETag), ConflictStatusOpen,
	))
	if err != nil {
		return nil, err
	}

	s.mu.RLock()
	verifier := s.approvals
	s.mu.RUnlock()
	if verifier != nil {
		fieldNames := make([]string, 0, len(fields))
		for _, f := range fields {
			fieldNames = append(fieldNames, f.Field)
		}
		_ = verifier.RecordAudit(ctx, approvals.AuditEntry{
			OrgID:      conflict.OrgID,
			SpaceID:    conflict.SpaceID,
			ActorType:  "system",
			ActorID:    "connectors-conflict-detector",
			Action:     "connectors.conflict.recorded",
			TargetType: "connector_sync_conflict",
			TargetID:   conflict.ID,
			Detail: map[string]any{
				"connector_id":       conflict.ConnectorID,
				"source_table":       conflict.SourceTable,
				"source_pk":          conflict.SourcePK,
				"conflicting_fields": fieldNames,
				"local_etag":         conflict.LocalETag,
				"remote_etag":        conflict.RemoteETag,
			},
		})
	}
	return conflict, nil
}

// ListSyncConflicts lists persisted Tier-3 human arbitration conflicts.
func (s *Service) ListSyncConflicts(ctx context.Context, filter ListSyncConflictsFilter) ([]SyncConflict, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}

	conds := make([]string, 0, 4)
	args := make([]any, 0, 6)
	pos := 1
	if v := strings.TrimSpace(filter.OrgID); v != "" {
		conds = append(conds, fmt.Sprintf("org_id = $%d::uuid", pos))
		args = append(args, v)
		pos++
	}
	if v := strings.TrimSpace(filter.SpaceID); v != "" {
		conds = append(conds, fmt.Sprintf("space_id = $%d::uuid", pos))
		args = append(args, v)
		pos++
	}
	if v := strings.TrimSpace(filter.ConnectorID); v != "" {
		if _, err := uuid.Parse(v); err != nil {
			return []SyncConflict{}, nil
		}
		conds = append(conds, fmt.Sprintf("connector_id = $%d::uuid", pos))
		args = append(args, v)
		pos++
	}
	if v := strings.TrimSpace(filter.Status); v != "" {
		conds = append(conds, fmt.Sprintf("status = $%d", pos))
		args = append(args, v)
		pos++
	}
	whereClause := "TRUE"
	if len(conds) > 0 {
		whereClause = strings.Join(conds, " AND ")
	}
	q := fmt.Sprintf(`
		SELECT id::text, org_id::text, space_id::text, connector_id::text, source_table, source_pk,
		       base_payload, local_payload, remote_payload, conflicting_fields,
		       local_etag, remote_etag, status, resolved_by, resolved_at, created_at, updated_at
		FROM connector_sync_conflicts
		WHERE %s
		ORDER BY created_at DESC
		LIMIT $%d OFFSET $%d
	`, whereClause, pos, pos+1)
	args = append(args, limit, offset)

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]SyncConflict, 0)
	for rows.Next() {
		c, scanErr := scanSyncConflict(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, *c)
	}
	return out, rows.Err()
}

// GetSyncConflict retrieves a single persisted conflict record by ID.
func (s *Service) GetSyncConflict(ctx context.Context, orgID, conflictID string) (*SyncConflict, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(conflictID)); err != nil {
		return nil, ErrNotFound
	}
	const q = `
		SELECT id::text, org_id::text, space_id::text, connector_id::text, source_table, source_pk,
		       base_payload, local_payload, remote_payload, conflicting_fields,
		       local_etag, remote_etag, status, resolved_by, resolved_at, created_at, updated_at
		FROM connector_sync_conflicts
		WHERE id = $1::uuid AND ($2 = '' OR org_id = $2::uuid)
	`
	c, err := scanSyncConflict(s.pool.QueryRow(ctx, q, strings.TrimSpace(conflictID), strings.TrimSpace(orgID)))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	return c, nil
}

// ResolveSyncConflict marks an open Tier-3 sync conflict as resolved by a human operator.
func (s *Service) ResolveSyncConflict(ctx context.Context, orgID, conflictID string, in ResolveSyncConflictInput) (*SyncConflict, error) {
	existing, err := s.GetSyncConflict(ctx, orgID, conflictID)
	if err != nil {
		return nil, err
	}
	if existing.Status != ConflictStatusOpen {
		return nil, fmt.Errorf("%w: conflict %s is already %q", ErrConflict, existing.ID, existing.Status)
	}
	res := strings.TrimSpace(in.Resolution)
	switch res {
	case ConflictStatusResolvedLocal, ConflictStatusResolvedRemote, ConflictStatusResolvedMerged, ConflictStatusDismissed:
	default:
		return nil, fmt.Errorf("%w: invalid conflict resolution %q", ErrInvalidInput, in.Resolution)
	}
	now := s.now()
	actor := firstNonEmpty(in.ActorID, "operator")

	const q = `
		UPDATE connector_sync_conflicts
		SET status = $1, resolved_by = $2, resolved_at = $3, updated_at = $3
		WHERE id = $4::uuid AND org_id = $5::uuid AND status = 'open'
		RETURNING id::text, org_id::text, space_id::text, connector_id::text, source_table, source_pk,
		          base_payload, local_payload, remote_payload, conflicting_fields,
		          local_etag, remote_etag, status, resolved_by, resolved_at, created_at, updated_at
	`
	updated, err := scanSyncConflict(s.pool.QueryRow(ctx, q, res, actor, now, existing.ID, existing.OrgID))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrConflict
		}
		return nil, err
	}

	// If resolved with remote or merged payload, update the local projection snapshot.
	var chosen map[string]any
	switch res {
	case ConflictStatusResolvedRemote:
		chosen = updated.RemotePayload
	case ConflictStatusResolvedLocal:
		chosen = updated.LocalPayload
	case ConflictStatusResolvedMerged:
		if len(in.MergedPayload) > 0 {
			chosen = in.MergedPayload
		}
	}
	if chosen != nil {
		if src, sErr := s.GetSource(ctx, updated.OrgID, updated.ConnectorID); sErr == nil {
			_, _ = s.pushForwardProjection(ctx, src, updated.SourceTable, updated.SourcePK, updated.RemoteETag, chosen)
		}
	}
	return updated, nil
}

func scanSyncConflict(row pgx.Row) (*SyncConflict, error) {
	var (
		c          SyncConflict
		baseRaw    []byte
		localRaw   []byte
		remoteRaw  []byte
		fieldsRaw  []byte
		resolvedAt *time.Time
	)
	if err := row.Scan(
		&c.ID, &c.OrgID, &c.SpaceID, &c.ConnectorID, &c.SourceTable, &c.SourcePK,
		&baseRaw, &localRaw, &remoteRaw, &fieldsRaw,
		&c.LocalETag, &c.RemoteETag, &c.Status, &c.ResolvedBy, &resolvedAt, &c.CreatedAt, &c.UpdatedAt,
	); err != nil {
		return nil, err
	}
	c.ResolvedAt = resolvedAt
	c.BasePayload = map[string]any{}
	c.LocalPayload = map[string]any{}
	c.RemotePayload = map[string]any{}
	c.ConflictingFields = []FieldConflict{}
	_ = json.Unmarshal(baseRaw, &c.BasePayload)
	_ = json.Unmarshal(localRaw, &c.LocalPayload)
	_ = json.Unmarshal(remoteRaw, &c.RemotePayload)
	_ = json.Unmarshal(fieldsRaw, &c.ConflictingFields)
	return &c, nil
}

func nonNilMap(m map[string]any) map[string]any {
	if m == nil {
		return map[string]any{}
	}
	return m
}
