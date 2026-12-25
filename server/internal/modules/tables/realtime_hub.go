package tables

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

const (
	// RealtimeNotifyChannel is the PostgreSQL 17 LISTEN/NOTIFY channel for table cell-level sync.
	RealtimeNotifyChannel = "fdb_tbl_chg"
	// MaxNotifyPayloadBytes keeps every pg_notify envelope strictly under 4 KB (PG hard cap 8 KB).
	MaxNotifyPayloadBytes = 3900
	// MaxNotifyRowIDs collapses any mutation touching more than 20 rows into batch_invalidation.
	MaxNotifyRowIDs = 20
	// DefaultPresenceTTL is the in-memory collaborator presence expiration window (zero DB writes).
	DefaultPresenceTTL = 30 * time.Second

	RealtimeOpCellPatch         = "cell_patch"
	RealtimeOpRecordUpsert      = "record_upsert"
	RealtimeOpRecordDelete      = "record_delete"
	RealtimeOpBatchInvalidation = "batch_invalidation"
	RealtimeOpPresence          = "presence"
)

// PresenceState captures a collaborator's ephemeral cursor/focus state inside a table room.
// Stored exclusively in Go process memory with 30s TTL auto-eviction (zero DB write amplification).
type PresenceState struct {
	ActorID     string    `json:"actor_id"`
	DisplayName string    `json:"display_name,omitempty"`
	RecordID    string    `json:"record_id,omitempty"`
	FieldKey    string    `json:"field_key,omitempty"`
	Editing     bool      `json:"editing,omitempty"`
	Leaving     bool      `json:"leaving,omitempty"`
	LastSeen    time.Time `json:"last_seen_at"`
}

// RealtimeEnvelope is the compact (< 4 KB) JSON message broadcast over PG17 LISTEN/NOTIFY and SSE.
type RealtimeEnvelope struct {
	EventID       string         `json:"event_id,omitempty"`
	TableID       string         `json:"table_id"`
	Rev           int64          `json:"rev"`
	Op            string         `json:"op"`
	RecordID      string         `json:"record_id,omitempty"`
	RowIDs        []string       `json:"row_ids,omitempty"`
	DataVersion   int            `json:"data_version,omitempty"`
	ChangedKeys   []string       `json:"changed_keys,omitempty"`
	ChangedFields map[string]any `json:"changed_fields,omitempty"`
	Computed      map[string]any `json:"computed,omitempty"`
	ActorID       string         `json:"actor_id,omitempty"`
	ActorName     string         `json:"actor_name,omitempty"`
	BatchID       string         `json:"batch_id,omitempty"`
	Presence      *PresenceState `json:"presence,omitempty"`
}

func collectSortedMapKeys(m map[string]any) []string {
	if len(m) == 0 {
		return nil
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func stripSensitiveFieldsFromNotifyEnvelope(fields []Field, env RealtimeEnvelope) RealtimeEnvelope {
	if len(fields) == 0 || (len(env.ChangedFields) == 0 && len(env.Computed) == 0) {
		return env
	}
	sens := make(map[string]struct{})
	for _, f := range fields {
		if f.Sensitive {
			sens[f.FieldKey] = struct{}{}
		}
	}
	if len(sens) == 0 {
		return env
	}
	if len(env.ChangedKeys) == 0 && len(env.ChangedFields) > 0 {
		env.ChangedKeys = collectSortedMapKeys(env.ChangedFields)
	}
	if len(env.ChangedFields) > 0 {
		clean := make(map[string]any, len(env.ChangedFields))
		for k, v := range env.ChangedFields {
			if _, blocked := sens[k]; !blocked {
				clean[k] = v
			}
		}
		if len(clean) == 0 {
			env.ChangedFields = nil
		} else {
			env.ChangedFields = clean
		}
	}
	if len(env.Computed) > 0 {
		clean := make(map[string]any, len(env.Computed))
		for k, v := range env.Computed {
			if _, blocked := sens[k]; !blocked {
				clean[k] = v
			}
		}
		if len(clean) == 0 {
			env.Computed = nil
		} else {
			env.Computed = clean
		}
	}
	return env
}

// BuildSafeNotifyPayload enforces the < 4 KB pg_notify discipline and > 20 rows batch_invalidation collapse.
func BuildSafeNotifyPayload(env RealtimeEnvelope) ([]byte, RealtimeEnvelope) {
	norm := env
	if len(norm.ChangedKeys) == 0 && len(norm.ChangedFields) > 0 {
		norm.ChangedKeys = collectSortedMapKeys(norm.ChangedFields)
	}
	if len(norm.RowIDs) > MaxNotifyRowIDs {
		norm.Op = RealtimeOpBatchInvalidation
		norm.RecordID = ""
		norm.RowIDs = nil
		norm.ChangedKeys = nil
		norm.ChangedFields = nil
		norm.Computed = nil
	}
	raw, _ := json.Marshal(norm)
	if len(raw) <= MaxNotifyPayloadBytes {
		return raw, norm
	}

	// Step 1: drop computed snapshot first while retaining changed_fields.
	norm.Computed = nil
	raw, _ = json.Marshal(norm)
	if len(raw) <= MaxNotifyPayloadBytes {
		return raw, norm
	}

	// Step 2: drop changed_fields payload (clients re-fetch affected row IDs via changed_keys pointer).
	norm.ChangedFields = nil
	raw, _ = json.Marshal(norm)
	if len(raw) <= MaxNotifyPayloadBytes {
		return raw, norm
	}

	// Step 3: collapse to minimal batch_invalidation envelope guaranteed < 4 KB.
	norm = RealtimeEnvelope{
		EventID: norm.EventID,
		TableID: norm.TableID,
		Rev:     norm.Rev,
		Op:      RealtimeOpBatchInvalidation,
		ActorID: norm.ActorID,
		BatchID: norm.BatchID,
	}
	raw, _ = json.Marshal(norm)
	return raw, norm
}

const maxRoomHistorySize = 64

type tableRoom struct {
	rev         int64
	subscribers map[uint64]chan RealtimeEnvelope
	presence    map[string]PresenceState
	history     []RealtimeEnvelope
}

// RealtimeHub manages per-table in-memory SSE rooms, 30s-TTL Presence tracking, and PG17 LISTEN/NOTIFY fanout.
type RealtimeHub struct {
	mu          sync.RWMutex
	rooms       map[string]*tableRoom
	nextSubID   uint64
	presenceTTL time.Duration
	nowFn       func() time.Time

	dedupMu   sync.Mutex
	seenOrder []string
	seenSet   map[string]struct{}

	listening atomic.Bool
}

// NewRealtimeHub creates an in-memory RealtimeHub with default 30s Presence TTL.
func NewRealtimeHub() *RealtimeHub {
	return NewRealtimeHubWithTTL(DefaultPresenceTTL)
}

// NewRealtimeHubWithTTL creates an in-memory RealtimeHub with a custom Presence TTL (useful for tests).
func NewRealtimeHubWithTTL(ttl time.Duration) *RealtimeHub {
	if ttl <= 0 {
		ttl = DefaultPresenceTTL
	}
	return &RealtimeHub{
		rooms:       make(map[string]*tableRoom),
		presenceTTL: ttl,
		nowFn:       func() time.Time { return time.Now().UTC() },
		seenSet:     make(map[string]struct{}, 256),
	}
}

// IsListening reports whether the PG17 LISTEN loop is currently connected.
func (h *RealtimeHub) IsListening() bool {
	if h == nil {
		return false
	}
	return h.listening.Load()
}

func (h *RealtimeHub) now() time.Time {
	if h != nil && h.nowFn != nil {
		return h.nowFn()
	}
	return time.Now().UTC()
}

func (h *RealtimeHub) getOrCreateRoomLocked(tableID string) *tableRoom {
	rm, ok := h.rooms[tableID]
	if !ok {
		rm = &tableRoom{
			subscribers: make(map[uint64]chan RealtimeEnvelope),
			presence:    make(map[string]PresenceState),
		}
		h.rooms[tableID] = rm
	}
	return rm
}

func (h *RealtimeHub) pruneRoomPresenceLocked(rm *tableRoom, now time.Time) []PresenceState {
	if rm == nil || len(rm.presence) == 0 {
		return nil
	}
	var expired []PresenceState
	for actorID, p := range rm.presence {
		if now.Sub(p.LastSeen) > h.presenceTTL {
			delete(rm.presence, actorID)
			p.Leaving = true
			expired = append(expired, p)
		}
	}
	return expired
}

// NextRev allocates a monotonically increasing per-table revision number.
func (h *RealtimeHub) NextRev(tableID string) int64 {
	if h == nil {
		return time.Now().UTC().UnixMicro()
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	rm := h.getOrCreateRoomLocked(tableID)
	rm.rev++
	return rm.rev
}

// Subscribe joins a table room and returns a buffered event channel, current active peers, and an unsubscribe func.
func (h *RealtimeHub) Subscribe(tableID string) (<-chan RealtimeEnvelope, []PresenceState, func()) {
	ch, peers, _, _, _, unsub := h.SubscribeSince(tableID, 0)
	return ch, peers, unsub
}

// SubscribeSince joins a table room and evaluates a reconnecting client's `?since=` / `Last-Event-ID`.
// It returns any buffered missed envelopes that can be safely replayed, or needsInvalidation=true
// when the gap exceeds the in-memory ring buffer (or after a restart) so the SSE handler can emit
// an immediate batch_invalidation refresh hint.
func (h *RealtimeHub) SubscribeSince(
	tableID string,
	sinceRev int64,
) (ch <-chan RealtimeEnvelope, peers []PresenceState, missed []RealtimeEnvelope, needsInvalidation bool, currentRev int64, unsub func()) {
	rawCh := make(chan RealtimeEnvelope, 64)
	if h == nil || strings.TrimSpace(tableID) == "" {
		return rawCh, nil, nil, sinceRev > 0, 0, func() {}
	}
	now := h.now()
	h.mu.Lock()
	rm := h.getOrCreateRoomLocked(tableID)
	h.pruneRoomPresenceLocked(rm, now)
	h.nextSubID++
	subID := h.nextSubID
	rm.subscribers[subID] = rawCh
	currentRev = rm.rev

	if sinceRev > 0 {
		switch {
		case rm.rev == 0:
			// Server restarted or room evicted while client was disconnected; force resync.
			needsInvalidation = true
		case sinceRev > rm.rev:
			// Client holds a rev from a prior epoch/node ahead of this replica's counter; force resync.
			needsInvalidation = true
		case sinceRev < rm.rev:
			if len(rm.history) == 0 || sinceRev < rm.history[0].Rev-1 {
				needsInvalidation = true
			} else {
				for _, ev := range rm.history {
					if ev.Rev > sinceRev {
						missed = append(missed, ev)
					}
				}
			}
		}
	}

	peers = make([]PresenceState, 0, len(rm.presence))
	for _, p := range rm.presence {
		peers = append(peers, p)
	}
	h.mu.Unlock()

	sort.Slice(peers, func(i, j int) bool { return peers[i].ActorID < peers[j].ActorID })

	var once sync.Once
	unsub = func() {
		once.Do(func() {
			h.mu.Lock()
			if cur, ok := h.rooms[tableID]; ok {
				delete(cur.subscribers, subID)
				if len(cur.subscribers) == 0 && len(cur.presence) == 0 && len(cur.history) == 0 {
					delete(h.rooms, tableID)
				}
			}
			h.mu.Unlock()
		})
	}
	return rawCh, peers, missed, needsInvalidation, currentRev, unsub
}

// UpdatePresence records or removes an actor's ephemeral presence in memory and broadcasts it to the room.
func (h *RealtimeHub) UpdatePresence(tableID string, p PresenceState) {
	if h == nil || strings.TrimSpace(tableID) == "" || strings.TrimSpace(p.ActorID) == "" {
		return
	}
	now := h.now()
	p.LastSeen = now

	h.mu.Lock()
	rm := h.getOrCreateRoomLocked(tableID)
	h.pruneRoomPresenceLocked(rm, now)
	if p.Leaving {
		delete(rm.presence, p.ActorID)
	} else {
		rm.presence[p.ActorID] = p
	}
	env := RealtimeEnvelope{
		TableID:  tableID,
		Op:       RealtimeOpPresence,
		ActorID:  p.ActorID,
		Presence: &p,
	}
	targets := make([]chan RealtimeEnvelope, 0, len(rm.subscribers))
	for _, ch := range rm.subscribers {
		targets = append(targets, ch)
	}
	h.mu.Unlock()

	for _, ch := range targets {
		select {
		case ch <- env:
		default:
		}
	}
}

// ListPresence returns all non-expired collaborator presences for tableID.
func (h *RealtimeHub) ListPresence(tableID string) []PresenceState {
	if h == nil || strings.TrimSpace(tableID) == "" {
		return nil
	}
	now := h.now()
	h.mu.Lock()
	rm, ok := h.rooms[tableID]
	if !ok {
		h.mu.Unlock()
		return nil
	}
	h.pruneRoomPresenceLocked(rm, now)
	out := make([]PresenceState, 0, len(rm.presence))
	for _, p := range rm.presence {
		out = append(out, p)
	}
	h.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].ActorID < out[j].ActorID })
	return out
}

// CleanupExpiredPresence evicts expired presence entries across all rooms and notifies subscribers.
func (h *RealtimeHub) CleanupExpiredPresence() int {
	if h == nil {
		return 0
	}
	now := h.now()
	type pendingBroadcast struct {
		targets []chan RealtimeEnvelope
		env     RealtimeEnvelope
	}
	var broadcasts []pendingBroadcast
	removed := 0

	h.mu.Lock()
	for tableID, rm := range h.rooms {
		expired := h.pruneRoomPresenceLocked(rm, now)
		if len(expired) > 0 {
			removed += len(expired)
			targets := make([]chan RealtimeEnvelope, 0, len(rm.subscribers))
			for _, ch := range rm.subscribers {
				targets = append(targets, ch)
			}
			for _, p := range expired {
				pCopy := p
				broadcasts = append(broadcasts, pendingBroadcast{
					targets: targets,
					env: RealtimeEnvelope{
						TableID:  tableID,
						Op:       RealtimeOpPresence,
						ActorID:  pCopy.ActorID,
						Presence: &pCopy,
					},
				})
			}
		}
		if len(rm.subscribers) == 0 && len(rm.presence) == 0 {
			delete(h.rooms, tableID)
		}
	}
	h.mu.Unlock()

	for _, b := range broadcasts {
		for _, ch := range b.targets {
			select {
			case ch <- b.env:
			default:
			}
		}
	}
	return removed
}

func (h *RealtimeHub) markSeenEventID(eventID string) bool {
	if strings.TrimSpace(eventID) == "" {
		return false
	}
	h.dedupMu.Lock()
	defer h.dedupMu.Unlock()
	if _, exists := h.seenSet[eventID]; exists {
		return true
	}
	if len(h.seenOrder) >= 512 {
		evict := h.seenOrder[0]
		h.seenOrder = h.seenOrder[1:]
		delete(h.seenSet, evict)
	}
	h.seenOrder = append(h.seenOrder, eventID)
	h.seenSet[eventID] = struct{}{}
	return false
}

// Publish dispatches an envelope to all local subscribers in env.TableID's room (with EventID deduplication).
func (h *RealtimeHub) Publish(env RealtimeEnvelope) {
	if h == nil || strings.TrimSpace(env.TableID) == "" {
		return
	}
	if env.EventID != "" && h.markSeenEventID(env.EventID) {
		return
	}
	_, env = BuildSafeNotifyPayload(env)

	h.mu.Lock()
	rm := h.getOrCreateRoomLocked(env.TableID)
	if env.Rev <= 0 {
		rm.rev++
		env.Rev = rm.rev
	} else if env.Rev > rm.rev {
		rm.rev = env.Rev
	}
	if env.Op != RealtimeOpPresence {
		if len(rm.history) >= maxRoomHistorySize {
			copy(rm.history, rm.history[1:])
			rm.history[len(rm.history)-1] = env
		} else {
			rm.history = append(rm.history, env)
		}
	}
	if len(rm.subscribers) == 0 {
		h.mu.Unlock()
		return
	}
	targets := make([]chan RealtimeEnvelope, 0, len(rm.subscribers))
	for _, ch := range rm.subscribers {
		targets = append(targets, ch)
	}
	h.mu.Unlock()

	for _, ch := range targets {
		select {
		case ch <- env:
		default:
			// Slow consumer buffer full: evict oldest frame and inject batch_invalidation so
			// the client degrades safely to a viewport refresh instead of silently losing updates.
			select {
			case <-ch:
			default:
			}
			invalidation := RealtimeEnvelope{
				TableID: env.TableID,
				Rev:     env.Rev,
				Op:      RealtimeOpBatchInvalidation,
				BatchID: env.BatchID,
			}
			select {
			case ch <- invalidation:
			default:
			}
		}
	}
}

// StartRuntimeWorkers starts the PG17 LISTEN/NOTIFY RealtimeHub listener and the
// FOR UPDATE SKIP LOCKED CalcWorker pool in background goroutines until ctx is canceled.
func StartRuntimeWorkers(ctx context.Context, store *Store, directPool *pgxpool.Pool) {
	if store == nil {
		return
	}
	hub := store.EnsureRealtimeHub()
	go hub.StartListener(ctx, directPool)
	worker := NewCalcWorker(store, CalcWorkerOptions{})
	go worker.Run(ctx)
}

// StartListener runs a dedicated PG17 `LISTEN fdb_tbl_chg` loop and a periodic Presence TTL sweeper
// until ctx is canceled. Safe to run in a background goroutine.
func (h *RealtimeHub) StartListener(ctx context.Context, directPool *pgxpool.Pool) {
	if h == nil {
		return
	}
	sweepDone := make(chan struct{})
	go func() {
		defer close(sweepDone)
		sweepInterval := h.presenceTTL / 3
		if sweepInterval < 100*time.Millisecond {
			sweepInterval = 100 * time.Millisecond
		}
		if sweepInterval > 10*time.Second {
			sweepInterval = 10 * time.Second
		}
		ticker := time.NewTicker(sweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				h.CleanupExpiredPresence()
			}
		}
	}()
	defer func() {
		h.listening.Store(false)
		<-sweepDone
	}()

	if directPool == nil {
		<-ctx.Done()
		return
	}

	for {
		if ctx.Err() != nil {
			return
		}
		err := h.listenOnce(ctx, directPool)
		h.listening.Store(false)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(500 * time.Millisecond):
			}
		}
	}
}

func (h *RealtimeHub) listenOnce(ctx context.Context, directPool *pgxpool.Pool) error {
	conn, err := directPool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()

	if _, err := conn.Exec(ctx, `LISTEN `+RealtimeNotifyChannel); err != nil {
		return err
	}
	h.listening.Store(true)

	for {
		notif, err := conn.Conn().WaitForNotification(ctx)
		if err != nil {
			return err
		}
		if notif == nil || notif.Payload == "" {
			continue
		}
		var env RealtimeEnvelope
		if json.Unmarshal([]byte(notif.Payload), &env) != nil {
			continue
		}
		h.Publish(env)
	}
}

// notifyTableChangeTx atomically issues `pg_notify('fdb_tbl_chg', envelope)` within the active PG17
// write transaction (strictly < 4 KB, > 20 rows auto-collapsed to batch_invalidation).
func (s *Store) notifyTableChangeTx(ctx context.Context, tx pgx.Tx, env RealtimeEnvelope) (RealtimeEnvelope, error) {
	if strings.TrimSpace(env.TableID) == "" {
		return env, nil
	}
	if strings.TrimSpace(env.EventID) == "" {
		env.EventID = uuid.NewString()
	}
	if env.Rev <= 0 {
		if hub := s.RealtimeHub(); hub != nil {
			env.Rev = hub.NextRev(env.TableID)
		} else {
			env.Rev = time.Now().UTC().UnixMicro()
		}
	}
	raw, safeEnv := BuildSafeNotifyPayload(env)
	if tx != nil {
		if _, err := tx.Exec(ctx, `SELECT pg_notify($1, $2)`, RealtimeNotifyChannel, string(raw)); err != nil {
			return safeEnv, mapPGError(err)
		}
	}
	return safeEnv, nil
}

func (s *Store) dispatchRealtimeAfterCommit(env RealtimeEnvelope) {
	if hub := s.RealtimeHub(); hub != nil {
		hub.Publish(env)
	}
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
	if s == nil || env.Op == RealtimeOpPresence {
		return env, true
	}
	if env.Op == RealtimeOpBatchInvalidation {
		env.ChangedFields = nil
		env.Computed = nil
		env.ChangedKeys = nil
		env.RecordID = ""
		env.RowIDs = nil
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

	// 2. Single-record cell_patch / record_upsert: when OSP or PSP is active (or sensitive keys changed for
	//    an authorized viewer), authorize against live GetRecord(ctx) which enforces identical OSP + PSP + Sensitive.
	if strings.TrimSpace(env.RecordID) != "" {
		if hasOSP || hasPSP {
			rec, gErr := s.GetRecord(ctx, tableID, env.RecordID, canViewSensitive)
			if gErr != nil {
				// Hidden by OSP or gone -> zero existence oracle.
				return RealtimeEnvelope{}, false
			}
			// Re-project ONLY touched keys from the already OSP+PSP+Sensitive-authorized record.
			touchedKeys := env.ChangedKeys
			if len(touchedKeys) == 0 && len(env.ChangedFields) > 0 {
				touchedKeys = collectSortedMapKeys(env.ChangedFields)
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

// --- Cell-Level Conflict-Free Patching ---

// ComputeCellValueHash returns a deterministic SHA-256 hex digest of a single cell value.
func ComputeCellValueHash(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		raw = []byte("null")
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// CellConflictDetail describes one colliding cell so the frontend can offer non-destructive merge.
type CellConflictDetail struct {
	FieldKey      string `json:"field_key"`
	BaseHash      string `json:"base_field_hash,omitempty"`
	CurrentHash   string `json:"current_field_hash"`
	CurrentValue  any    `json:"current_value"`
	ProposedValue any    `json:"proposed_value"`
}

// CellConflictError wraps ErrVersionConflict with exact per-cell current values for merge UI.
type CellConflictError struct {
	RecordID           string               `json:"record_id"`
	CurrentDataVersion int                  `json:"current_data_version"`
	Conflicts          []CellConflictDetail `json:"conflicts"`
}

func (e *CellConflictError) Error() string {
	keys := make([]string, 0, len(e.Conflicts))
	for _, c := range e.Conflicts {
		keys = append(keys, c.FieldKey)
	}
	return fmt.Sprintf("%s: cell conflict on record %s fields [%s] (current_data_version=%d)",
		ErrVersionConflict.Error(), e.RecordID, strings.Join(keys, ","), e.CurrentDataVersion)
}

func (e *CellConflictError) Unwrap() error {
	return ErrVersionConflict
}

// PatchRecordCellsInput configures cell-level conflict-free patching on a single record.
type PatchRecordCellsInput struct {
	Cells               map[string]any        `json:"cells"`
	CellSources         map[string]CellSource `json:"cell_sources,omitempty"`
	BaseFieldHash       string                `json:"base_field_hash,omitempty"`
	BaseFieldHashes     map[string]string     `json:"base_field_hashes,omitempty"`
	ExpectedDataVersion int                   `json:"expected_data_version,omitempty"`
	BatchID             string                `json:"batch_id,omitempty"`
	SkipRecalc          bool                  `json:"skip_recalc,omitempty"`
}

// PatchRecordCells performs an atomic column-scoped patch on a single record:
//   - Concurrent edits to DIFFERENT columns on the same row NEVER overwrite each other;
//   - Concurrent edits to the SAME cell detect conflicts via base_field_hash / expected_data_version
//     and return *CellConflictError containing exact current values for non-destructive merge;
//   - Enforces approval_lock_fields HITL gating, logs revisions, emits pg_notify('fdb_tbl_chg'), and publishes events.
func (s *Store) PatchRecordCells(
	ctx context.Context,
	tableID, recordID string,
	actor Actor,
	in PatchRecordCellsInput,
) (Record, error) {
	if s.pooled == nil {
		return Record{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if strings.TrimSpace(recordID) == "" {
		return Record{}, fmt.Errorf("%w: record_id is required", ErrInvalid)
	}
	if len(in.Cells) == 0 {
		return Record{}, fmt.Errorf("%w: cells patch cannot be empty", ErrInvalid)
	}
	if err := ValidateCellSizes(in.Cells); err != nil {
		return Record{}, err
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return Record{}, err
	}
	pol, principal, err := s.resolveGovernance(ctx, schema)
	if err != nil {
		return Record{}, err
	}
	if err := s.ensureRecordVisibleByOSP(ctx, schema, pol, recordID); err != nil {
		return Record{}, err
	}

	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}
	for k := range in.Cells {
		if f, ok := fieldByKey[k]; ok {
			if f.Type == FieldTypeAutoNumber || IsComputedFieldType(f.Type) {
				return Record{}, fmt.Errorf("%w: cannot patch computed or auto_number field %q", ErrInvalid, k)
			}
		}
	}

	// Enforce approval_lock_fields / HITL rules before mutating storage.
	if err := s.checkAndStageApprovalIfRequired(ctx, schema, actor, []BatchRowInput{{
		RecordID:            recordID,
		ExpectedDataVersion: in.ExpectedDataVersion,
		Data:                in.Cells,
		CellSources:         in.CellSources,
	}}); err != nil {
		return Record{}, err
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return Record{}, fmt.Errorf("begin patch record cells tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	driver := s.driverFor(schema.Table)
	existing, err := driver.LoadRecordForUpdateTx(ctx, tx, schema, recordID, false)
	if err != nil {
		return Record{}, err
	}
	if pol != nil && strings.TrimSpace(pol.RowFilter) != "" {
		allowed, evalErr := policy.EvalExpr(pol.RowFilter, principal, existing.Data)
		if evalErr != nil || !allowed {
			return Record{}, fmt.Errorf("%w: record %s", ErrNotFound, recordID)
		}
	}
	if existing.Locked {
		return Record{}, fmt.Errorf("%w: record %s", ErrRecordLocked, existing.ID)
	}

	// Build per-field base hash map.
	baseHashes := make(map[string]string, len(in.BaseFieldHashes)+1)
	for k, h := range in.BaseFieldHashes {
		if strings.TrimSpace(h) != "" {
			baseHashes[k] = strings.TrimSpace(h)
		}
	}
	if h := strings.TrimSpace(in.BaseFieldHash); h != "" && len(in.Cells) == 1 {
		for k := range in.Cells {
			if _, exists := baseHashes[k]; !exists {
				baseHashes[k] = h
			}
		}
	}

	// If expected_data_version is stale and a patched key lacks an explicit base_field_hash,
	// inspect table_record_revisions since expected_data_version to detect true same-cell collisions
	// while allowing non-overlapping column edits to merge conflict-free!
	var interveningTouched map[string]struct{}
	if in.ExpectedDataVersion > 0 && existing.DataVersion != in.ExpectedDataVersion {
		touched, rErr := loadChangedFieldsSinceVersionTx(ctx, tx, schema.Table.ID, existing.ID, in.ExpectedDataVersion)
		if rErr != nil {
			return Record{}, rErr
		}
		interveningTouched = touched
	}

	var pspConflictActions map[string]policy.MaskAction
	if pol != nil && len(pol.PropertyMasks) > 0 {
		pspConflictActions = policy.EvaluatePSPForObject(pol.PropertyMasks, principal, nil, existing.Data)
	}

	var conflicts []CellConflictDetail
	sortedKeys := make([]string, 0, len(in.Cells))
	for k := range in.Cells {
		sortedKeys = append(sortedKeys, k)
	}
	sort.Strings(sortedKeys)

	for _, k := range sortedKeys {
		proposed := in.Cells[k]
		curVal := existing.Data[k]
		curHash := ComputeCellValueHash(curVal)

		safeCurVal := curVal
		safeCurHash := curHash
		if act, masked := pspConflictActions[k]; masked && act.Masked {
			if act.Strip {
				safeCurVal = nil
			} else {
				safeCurVal = act.MaskValue
			}
			safeCurHash = ""
		}

		if baseHash, hasBase := baseHashes[k]; hasBase {
			if curHash != baseHash && !valuesEqual(curVal, proposed) {
				conflicts = append(conflicts, CellConflictDetail{
					FieldKey:      k,
					BaseHash:      baseHash,
					CurrentHash:   safeCurHash,
					CurrentValue:  safeCurVal,
					ProposedValue: proposed,
				})
			}
			continue
		}

		if in.ExpectedDataVersion > 0 && existing.DataVersion != in.ExpectedDataVersion {
			_, touchedSince := interveningTouched[k]
			// Fail-closed if revision history was missing (empty map when versions advanced) or key was modified.
			if (touchedSince || len(interveningTouched) == 0) && !valuesEqual(curVal, proposed) {
				conflicts = append(conflicts, CellConflictDetail{
					FieldKey:      k,
					CurrentHash:   safeCurHash,
					CurrentValue:  safeCurVal,
					ProposedValue: proposed,
				})
			}
		}
	}

	if len(conflicts) > 0 {
		return Record{}, &CellConflictError{
			RecordID:           existing.ID,
			CurrentDataVersion: existing.DataVersion,
			Conflicts:          conflicts,
		}
	}

	beforeDiff := make(map[string]any)
	afterDiff := make(map[string]any)
	merged := cloneMap(existing.Data)
	for _, k := range sortedKeys {
		bv, hasB := existing.Data[k]
		av := in.Cells[k]
		if hasB && valuesEqual(bv, av) {
			continue
		}
		if !hasB && av == nil {
			continue
		}
		if hasB {
			beforeDiff[k] = bv
		} else {
			beforeDiff[k] = nil
		}
		afterDiff[k] = av
		merged[k] = av
	}
	dataChanged := len(afterDiff) > 0
	newVersion := existing.DataVersion
	if dataChanged {
		newVersion++
	}

	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)
	batchUUID := validUUIDOrEmpty(in.BatchID)

	var updated Record
	if schema.Table.StorageTier == StorageTierPhysical {
		updated, err = patchPhysicalCellsTx(ctx, tx, schema, existing, afterDiff, newVersion, actorUUID, recActorType)
	} else {
		updated, err = patchJSONBCellsTx(ctx, tx, schema, existing, afterDiff, newVersion, actorUUID, recActorType)
	}
	if err != nil {
		return Record{}, err
	}

	mergedSources := cloneCellSources(existing.CellSources)
	if len(in.CellSources) > 0 {
		newSources := make(map[string]CellSource, len(in.CellSources))
		for k, v := range in.CellSources {
			norm := NormalizeCellSource(v)
			mergedSources[k] = norm
			newSources[k] = norm
		}
		if err := upsertCellProvenanceTx(ctx, tx, schema.Table.ID, updated.ID, runUUID, newSources); err != nil {
			return Record{}, err
		}
	}
	updated.CellSources = mergedSources

	var notifyEnv RealtimeEnvelope
	if dataChanged {
		if err := syncRecordLinksTx(ctx, tx, schema, updated.ID, merged); err != nil {
			return Record{}, err
		}
		beforeJSON, _ := json.Marshal(beforeDiff)
		afterJSON, _ := json.Marshal(afterDiff)
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			VALUES (
				$1::uuid, $2::uuid, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, $5,
				$6::jsonb, $7::jsonb, $8, $9
			)
		`, schema.Table.ID, updated.ID, batchUUID, runUUID, updated.DataVersion, beforeJSON, afterJSON, revActorType, actor.ID); err != nil {
			return Record{}, mapPGError(err)
		}

		notifyEnv, err = s.notifyTableChangeTx(ctx, tx, stripSensitiveFieldsFromNotifyEnvelope(schema.Fields, RealtimeEnvelope{
			TableID:       schema.Table.ID,
			Op:            RealtimeOpCellPatch,
			RecordID:      updated.ID,
			RowIDs:        []string{updated.ID},
			DataVersion:   updated.DataVersion,
			ChangedKeys:   collectSortedMapKeys(afterDiff),
			ChangedFields: afterDiff,
			ActorID:       actor.ID,
			BatchID:       in.BatchID,
		}))
		if err != nil {
			return Record{}, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return Record{}, fmt.Errorf("commit patch record cells tx: %w", err)
	}

	if dataChanged {
		s.dispatchRealtimeAfterCommit(notifyEnv)
	}

	if !in.SkipRecalc && hasComputedFields(schema.Fields) {
		if _, err := s.RecalculateRecords(ctx, tableID, []string{updated.ID}); err != nil {
			return Record{}, err
		}
		if refreshed, err := s.driverFor(schema.Table).GetRecord(ctx, schema, updated.ID); err == nil {
			updated = refreshed
		}
	}
	if !in.SkipRecalc {
		s.recalculateReverseLinkedTables(ctx, schema.Table.ID, []string{updated.ID})
	}
	if dataChanged {
		s.publishRecordUpsertedEvent(ctx, schema.Table, updated, actor, beforeDiff, afterDiff, in.BatchID)
	}
	applyGovernancePSPToRecord(pol, principal, &updated)
	return updated, nil
}

func loadChangedFieldsSinceVersionTx(ctx context.Context, tx pgx.Tx, tableID, recordID string, sinceVersion int) (map[string]struct{}, error) {
	rows, err := tx.Query(ctx, `
		SELECT after_diff
		FROM table_record_revisions
		WHERE table_id = $1::uuid AND record_id = $2::uuid AND data_version > $3
	`, tableID, recordID, sinceVersion)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	touched := make(map[string]struct{})
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		diff := decodeJSONMap(raw)
		for k := range diff {
			touched[k] = struct{}{}
		}
	}
	return touched, rows.Err()
}

// patchJSONBCellsTx updates ONLY the specified keys on the Tier-1 JSONB row using jsonb_set chaining.
func patchJSONBCellsTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	existing Record,
	afterDiff map[string]any,
	newVersion int,
	actorUUID, recActorType string,
) (Record, error) {
	if len(afterDiff) == 0 {
		return existing, nil
	}
	keys := make([]string, 0, len(afterDiff))
	for k := range afterDiff {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	expr := "data"
	args := []any{newVersion, actorUUID, recActorType, existing.ID, schema.Table.ID}
	for _, k := range keys {
		valJSON, err := json.Marshal(afterDiff[k])
		if err != nil {
			return Record{}, err
		}
		pathIdx := len(args) + 1
		valIdx := len(args) + 2
		args = append(args, []string{k}, string(valJSON))
		expr = fmt.Sprintf("jsonb_set(%s, $%d::text[], $%d::jsonb, true)", expr, pathIdx, valIdx)
	}

	sqlStr := fmt.Sprintf(`
		UPDATE table_records
		SET data = %s,
		    data_version = $1,
		    updated_by = NULLIF($2, '')::uuid,
		    updated_by_type = $3,
		    updated_at = now()
		WHERE id = $4::uuid AND table_id = $5::uuid
		RETURNING id::text, table_id::text, space_id::text, auto_number, data, computed,
		          cell_sources, recalc_status, data_version, locked,
		          created_by::text, updated_by::text, updated_by_type,
		          created_at, updated_at, deleted_at
	`, expr)
	rec, err := scanRecord(tx.QueryRow(ctx, sqlStr, args...))
	if err != nil {
		return Record{}, mapPGError(err)
	}
	return rec, nil
}

// patchPhysicalCellsTx updates ONLY the patched physical columns (and _extra overflow keys) on Tier-2.
func patchPhysicalCellsTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	existing Record,
	afterDiff map[string]any,
	newVersion int,
	actorUUID, recActorType string,
) (Record, error) {
	if len(afterDiff) == 0 {
		return existing, nil
	}
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return Record{}, err
	}
	selCols, physFields := physicalSelectList(schema.Fields)
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	var actorArg any
	if actorUUID != "" {
		actorArg = actorUUID
	}
	sets := []string{"data_version = $1", "updated_by = $2", "updated_by_type = $3", "updated_at = now()"}
	args := []any{newVersion, actorArg, recActorType}

	extraPatch := make(map[string]any)
	keys := make([]string, 0, len(afterDiff))
	for k := range afterDiff {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	for _, k := range keys {
		v := afterDiff[k]
		f, ok := fieldByKey[k]
		if ok && isPhysicalDataField(f) && f.PhysicalCol != physicalOverflowCol && isSafePhysicalColName(f.PhysicalCol) {
			args = append(args, coerceValueForPhysicalCol(f.Type, v))
			sets = append(sets, fmt.Sprintf("%s = $%d", quotePhysicalIdent(f.PhysicalCol), len(args)))
		} else {
			extraPatch[k] = v
		}
	}
	if len(extraPatch) > 0 {
		patchJSON, err := json.Marshal(extraPatch)
		if err != nil {
			return Record{}, err
		}
		args = append(args, string(patchJSON))
		sets = append(sets, fmt.Sprintf("_extra = COALESCE(_extra, '{}'::jsonb) || $%d::jsonb", len(args)))
	}
	args = append(args, existing.ID)
	sqlStr := fmt.Sprintf(
		`UPDATE %s SET %s WHERE id = $%d::uuid RETURNING %s`,
		physName, strings.Join(sets, ", "), len(args), selCols,
	)
	rec, err := scanPhysicalRecord(tx.QueryRow(ctx, sqlStr, args...), schema, physFields)
	if err != nil {
		return Record{}, mapPGError(err)
	}
	return rec, nil
}
