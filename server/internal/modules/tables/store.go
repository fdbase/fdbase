package tables

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// StoreOption configures optional Store collaborators.
type StoreOption func(*Store)

// WithDirectPool injects a dedicated Direct DSN pool for CONCURRENTLY index DDL and maintenance.
func WithDirectPool(direct *pgxpool.Pool) StoreOption {
	return func(s *Store) {
		if direct != nil {
			s.direct = direct
		}
	}
}

// WithFXProvider injects a custom FXRateProvider for formula FX() calculations.
func WithFXProvider(fx FXRateProvider) StoreOption {
	return func(s *Store) {
		if fx != nil {
			s.formula = NewFormulaEngine(fx)
		}
	}
}

// WithEventBus attaches an optional CloudEvents bus for broadcasting table mutations.
func WithEventBus(bus drivers.EventBus) StoreOption {
	return func(s *Store) {
		s.bus = bus
	}
}

// WithSchemaCacheTTL configures the in-process TableWithSchema LRU cache TTL (defaults to 30s).
// Pass <= 0 to disable schema caching.
func WithSchemaCacheTTL(ttl time.Duration) StoreOption {
	return func(s *Store) {
		s.schemaCacheTTL = ttl
		s.schemaCacheTTLSet = true
	}
}

// WithSchemaCacheCapacity overrides the maximum cached table schemas in memory.
func WithSchemaCacheCapacity(capacity int) StoreOption {
	return func(s *Store) {
		if capacity > 0 {
			s.schemaCacheCap = capacity
		}
	}
}

// WithChunkIndex attaches an optional RAG ChunkIndexStore backend for refined file evidence lookups.
func WithChunkIndex(store contracts.ChunkIndexStore) StoreOption {
	return func(s *Store) {
		s.chunkIndex = store
		s.chunkIndexSet = true
	}
}

// WithHABroadcaster attaches a platform/ha ControlBus for cross-replica schema cache invalidation.
func WithHABroadcaster(bus SchemaInvalidationBus) StoreOption {
	return func(s *Store) {
		s.haBus = bus
	}
}

// WithSequenceSegmentSize overrides the in-memory auto_number segment pre-allocation stride.
// Pass <= 0 to use DefaultSequenceSegmentSize (1000).
func WithSequenceSegmentSize(size int64) StoreOption {
	return func(s *Store) {
		s.seqSegmentSize = size
	}
}

// WithRealtimeHub attaches a PG17 LISTEN/NOTIFY + SSE RealtimeHub to the Store.
func WithRealtimeHub(hub *RealtimeHub) StoreOption {
	return func(s *Store) {
		s.realtimeHub = hub
	}
}

// WithGovernanceProvider injects the Layer 2 TableGovernanceProvider (OSP/PSP/HITL rules).
func WithGovernanceProvider(p contracts.TableGovernanceProvider) StoreOption {
	return func(s *Store) {
		s.govProvider = p
	}
}

// WithApprovalRequester injects the L1 core/approvals ticket requester for approval_lock_fields.
func WithApprovalRequester(req ApprovalRequester) StoreOption {
	return func(s *Store) {
		s.approvalReq = req
	}
}

// WithWritebackEnqueuer injects the Layer 2 extsdk.WritebackEnqueuer for external_projection tables.
func WithWritebackEnqueuer(enq extsdk.WritebackEnqueuer) StoreOption {
	return func(s *Store) {
		s.writebackEnq = enq
	}
}

// Store implements the PG17 hybrid multi-dimensional table engine with Pooled + Direct dual-pool support.
type Store struct {
	pooled            *pgxpool.Pool
	direct            *pgxpool.Pool
	formula           *FormulaEngine
	seqAlloc          *SequenceAllocator
	seqSegmentSize    int64
	bus               drivers.EventBus
	schemaCache       *schemaCache
	schemaCacheTTL    time.Duration
	schemaCacheTTLSet bool
	schemaCacheCap    int
	haBus             SchemaInvalidationBus

	chunkMu       sync.RWMutex
	chunkIndex    contracts.ChunkIndexStore
	chunkIndexSet bool

	collabMu     sync.RWMutex
	realtimeHub  *RealtimeHub
	govProvider  contracts.TableGovernanceProvider
	approvalReq  ApprovalRequester
	writebackEnq extsdk.WritebackEnqueuer
}

// SetRealtimeHub attaches or detaches a RealtimeHub safely at runtime.
func (s *Store) SetRealtimeHub(hub *RealtimeHub) {
	if s == nil {
		return
	}
	s.collabMu.Lock()
	s.realtimeHub = hub
	s.collabMu.Unlock()
}

// RealtimeHub returns the attached RealtimeHub, or nil if realtime sync is disabled.
func (s *Store) RealtimeHub() *RealtimeHub {
	if s == nil {
		return nil
	}
	s.collabMu.RLock()
	hub := s.realtimeHub
	s.collabMu.RUnlock()
	return hub
}

// EnsureRealtimeHub returns the attached RealtimeHub, lazily creating an in-memory hub if unset.
func (s *Store) EnsureRealtimeHub() *RealtimeHub {
	if s == nil {
		return nil
	}
	if hub := s.RealtimeHub(); hub != nil {
		return hub
	}
	s.collabMu.Lock()
	defer s.collabMu.Unlock()
	if s.realtimeHub == nil {
		s.realtimeHub = NewRealtimeHub()
	}
	return s.realtimeHub
}

// SetGovernanceProvider attaches or detaches the Layer 2 TableGovernanceProvider (Cordis LIFO safe).
func (s *Store) SetGovernanceProvider(p contracts.TableGovernanceProvider) {
	if s == nil {
		return
	}
	s.collabMu.Lock()
	s.govProvider = p
	s.collabMu.Unlock()
}

func (s *Store) resolveGovernanceProvider() contracts.TableGovernanceProvider {
	if s == nil {
		return nil
	}
	s.collabMu.RLock()
	p := s.govProvider
	s.collabMu.RUnlock()
	return p
}

// SetApprovalRequester attaches or detaches the HITL ApprovalRequester.
func (s *Store) SetApprovalRequester(req ApprovalRequester) {
	if s == nil {
		return
	}
	s.collabMu.Lock()
	s.approvalReq = req
	s.collabMu.Unlock()
}

func (s *Store) resolveApprovalRequester() ApprovalRequester {
	if s == nil {
		return nil
	}
	s.collabMu.RLock()
	r := s.approvalReq
	s.collabMu.RUnlock()
	return r
}

// SetWritebackEnqueuer attaches or detaches the Layer 2 extsdk.WritebackEnqueuer (Cordis LIFO safe).
func (s *Store) SetWritebackEnqueuer(enq extsdk.WritebackEnqueuer) {
	if s == nil {
		return
	}
	s.collabMu.Lock()
	s.writebackEnq = enq
	s.collabMu.Unlock()
}

func (s *Store) resolveWritebackEnqueuer() extsdk.WritebackEnqueuer {
	if s == nil {
		return nil
	}
	s.collabMu.RLock()
	e := s.writebackEnq
	s.collabMu.RUnlock()
	return e
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend.
func (s *Store) SetChunkIndex(store contracts.ChunkIndexStore) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.chunkIndex = store
	s.chunkIndexSet = true
	s.chunkMu.Unlock()
}

func (s *Store) resolveChunkIndex() contracts.ChunkIndexStore {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	ci := s.chunkIndex
	s.chunkMu.RUnlock()
	return ci
}

// NewStore initializes a Store using pool for both transactional queries and direct DDL fallback.
func NewStore(pooled *pgxpool.Pool, opts ...StoreOption) *Store {
	s := &Store{
		pooled:         pooled,
		direct:         pooled,
		formula:        NewFormulaEngine(DefaultFXProvider()),
		schemaCacheTTL: DefaultSchemaCacheTTL,
		schemaCacheCap: DefaultSchemaCacheCapacity,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	if s.direct == nil {
		s.direct = s.pooled
	}
	if s.pooled != nil {
		s.seqAlloc = NewSequenceAllocator(s.pooled, s.seqSegmentSize)
	}
	if !s.schemaCacheTTLSet {
		s.schemaCacheTTL = DefaultSchemaCacheTTL
	}
	s.schemaCache = newSchemaCache(s.schemaCacheTTL, s.schemaCacheCap)
	if s.haBus != nil {
		s.AttachHABroadcaster(s.haBus)
	}
	return s
}

// AttachHABroadcaster wires a platform/ha ControlBus so table/field/view schema mutations
// invalidate peer replicas' schema caches (and compiled formulas) instead of serving stale schemas.
func (s *Store) AttachHABroadcaster(bus SchemaInvalidationBus) func() {
	if s == nil || s.schemaCache == nil {
		return func() {}
	}
	s.schemaCache.mu.Lock()
	s.schemaCache.onRemoteInvalidate = func(tableID string) {
		if s.formula != nil {
			s.formula.InvalidateTable(tableID)
		}
	}
	s.schemaCache.mu.Unlock()
	return s.schemaCache.AttachHABroadcaster(bus)
}

// InvalidateTableSchema immediately evicts tableID from the in-process schema LRU cache.
func (s *Store) InvalidateTableSchema(tableID string) {
	if s == nil || s.schemaCache == nil {
		return
	}
	s.schemaCache.Invalidate(tableID)
}

// InvalidateAllTableSchemas clears the in-process TableWithSchema LRU cache.
func (s *Store) InvalidateAllTableSchemas() {
	if s == nil || s.schemaCache == nil {
		return
	}
	s.schemaCache.InvalidateAll()
}

// NewStoreWithPools initializes a Store with explicit Pooled and Direct PG17 pools.
func NewStoreWithPools(pooled, direct *pgxpool.Pool, opts ...StoreOption) *Store {
	if direct == nil {
		direct = pooled
	}
	allOpts := append([]StoreOption{WithDirectPool(direct)}, opts...)
	return NewStore(pooled, allOpts...)
}

// Formula returns the sandboxed FormulaEngine used by this Store.
func (s *Store) Formula() *FormulaEngine {
	return s.formula
}

// Pool returns the underlying pooled PG17 connection pool.
func (s *Store) Pool() *pgxpool.Pool {
	if s == nil {
		return nil
	}
	return s.pooled
}

func (s *Store) directPool(override *pgxpool.Pool) *pgxpool.Pool {
	if override != nil {
		return override
	}
	if s.direct != nil {
		return s.direct
	}
	return s.pooled
}

// --- Internal DB Helpers ---

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func resolveSpaceAndOrgTx(ctx context.Context, tx pgx.Tx, orgID, spaceID, spaceSlug string) (string, string, error) {
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)

	switch {
	case spaceID != "":
		var resolvedOrg string
		err := tx.QueryRow(ctx, `SELECT org_id::text FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&resolvedOrg)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		if err != nil {
			return "", "", mapPGError(err)
		}
		if orgID != "" && orgID != resolvedOrg {
			return "", "", fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		return resolvedOrg, spaceID, nil
	case spaceSlug != "":
		var resolvedID, resolvedOrg string
		var err error
		if orgID != "" {
			err = tx.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE org_id = $1::uuid AND slug = $2 LIMIT 1`, orgID, spaceSlug).Scan(&resolvedID, &resolvedOrg)
		} else {
			err = tx.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE slug = $1 ORDER BY created_at ASC LIMIT 1`, spaceSlug).Scan(&resolvedID, &resolvedOrg)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", fmt.Errorf("%w: space slug %s", ErrNotFound, spaceSlug)
		}
		if err != nil {
			return "", "", mapPGError(err)
		}
		return resolvedOrg, resolvedID, nil
	default:
		return "", "", fmt.Errorf("%w: space_id or space_slug is required", ErrInvalid)
	}
}

func scanTable(row pgx.Row) (Table, error) {
	var tbl Table
	var primaryFieldID, createdBy *string
	err := row.Scan(
		&tbl.ID, &tbl.OrgID, &tbl.SpaceID, &tbl.Slug, &tbl.Name, &tbl.Description,
		&primaryFieldID, &tbl.ApprovalLockFields,
		&tbl.StorageTier, &tbl.BackingMode, &tbl.ReadonlyViewEnabled,
		&createdBy, &tbl.CreatedAt, &tbl.UpdatedAt,
	)
	if err != nil {
		return Table{}, err
	}
	if primaryFieldID != nil {
		tbl.PrimaryFieldID = *primaryFieldID
	}
	if createdBy != nil {
		tbl.CreatedBy = *createdBy
	}
	if tbl.ApprovalLockFields == nil {
		tbl.ApprovalLockFields = []string{}
	}
	if tbl.StorageTier == "" {
		tbl.StorageTier = StorageTierJSONB
	}
	if tbl.BackingMode == "" {
		tbl.BackingMode = BackingModeNativeTable
	}
	return tbl, nil
}

func scanRecord(row pgx.Row) (Record, error) {
	var rec Record
	var dataRaw, compRaw, srcRaw []byte
	var createdBy, updatedBy *string
	err := row.Scan(
		&rec.ID, &rec.TableID, &rec.SpaceID, &rec.AutoNumber,
		&dataRaw, &compRaw, &srcRaw,
		&rec.RecalcStatus, &rec.DataVersion, &rec.Locked,
		&createdBy, &updatedBy, &rec.UpdatedByType,
		&rec.CreatedAt, &rec.UpdatedAt, &rec.DeletedAt,
	)
	if err != nil {
		return Record{}, err
	}
	rec.Data = decodeJSONMap(dataRaw)
	rec.Computed = decodeJSONMap(compRaw)
	rec.CellSources = decodeCellSources(srcRaw)
	if createdBy != nil {
		rec.CreatedBy = *createdBy
	}
	if updatedBy != nil {
		rec.UpdatedBy = *updatedBy
	}
	return rec, nil
}

func decodeJSONMap(raw []byte) map[string]any {
	out := make(map[string]any)
	if len(raw) == 0 {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = make(map[string]any)
	}
	return out
}

func decodeCellSources(raw []byte) map[string]CellSource {
	out := make(map[string]CellSource)
	if len(raw) == 0 {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = make(map[string]CellSource)
	}
	for k, v := range out {
		out[k] = NormalizeCellSource(v)
	}
	return out
}

func cloneMap(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func cloneCellSources(src map[string]CellSource) map[string]CellSource {
	dst := make(map[string]CellSource, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

// computeMapDiff returns before_diff and after_diff covering only keys whose values changed.
// For keys newly added in after, before_diff stores explicit nil so UndoBatch knows to delete them.
func computeMapDiff(before, after map[string]any) (map[string]any, map[string]any) {
	beforeDiff := make(map[string]any)
	afterDiff := make(map[string]any)

	allKeys := make(map[string]struct{}, len(before)+len(after))
	for k := range before {
		allKeys[k] = struct{}{}
	}
	for k := range after {
		allKeys[k] = struct{}{}
	}
	for k := range allKeys {
		bv, hasB := before[k]
		av, hasA := after[k]
		if hasB == hasA && valuesEqual(bv, av) {
			continue
		}
		if hasB {
			beforeDiff[k] = bv
		} else {
			beforeDiff[k] = nil
		}
		if hasA {
			afterDiff[k] = av
		} else {
			afterDiff[k] = nil
		}
	}
	return beforeDiff, afterDiff
}

func valuesEqual(a, b any) bool {
	if fa, okA := toFloat64(a); okA {
		if fb, okB := toFloat64(b); okB {
			// Avoid false positives between int and float64 after JSON round-trip.
			_, aMap := a.(map[string]any)
			_, bMap := b.(map[string]any)
			if !aMap && !bMap {
				return fa == fb
			}
		}
	}
	return reflect.DeepEqual(a, b)
}

func hasComputedFields(fields []Field) bool {
	for _, f := range fields {
		if IsComputedFieldType(f.Type) {
			return true
		}
	}
	return false
}

func generateFieldKey() string {
	var buf [5]byte
	_, _ = rand.Read(buf[:])
	return "fld_" + hex.EncodeToString(buf[:])
}

func generateTableSlug(name string) string {
	var sb strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(name) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			sb.WriteRune(r)
			prevDash = false
		} else if !prevDash && sb.Len() > 0 {
			sb.WriteByte('_')
			prevDash = true
		}
		if sb.Len() >= 32 {
			break
		}
	}
	base := strings.Trim(sb.String(), "_-")
	if base == "" {
		base = "tbl"
	}
	var buf [3]byte
	_, _ = rand.Read(buf[:])
	return base + "_" + hex.EncodeToString(buf[:])
}

func validUUIDOrEmpty(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if _, err := uuid.Parse(s); err != nil {
		return ""
	}
	return s
}

func mapPGError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s", ErrConflict, pgErr.Message)
		case "22P02", "23502", "23514":
			return fmt.Errorf("%w: %s", ErrInvalid, pgErr.Message)
		case "23503":
			return fmt.Errorf("%w: %s", ErrNotFound, pgErr.Message)
		}
	}
	return err
}
