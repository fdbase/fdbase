package wire

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	platformha "github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// InternalClusterWireRPCPath is the HMAC-authenticated internal peer endpoint used by
	// WireClusterBridge to tunnel Wire v2 RPC calls (tools, resolvers, search, approvals, http.invoke)
	// directly to the replica holding the active Reverse WS / Streamable HTTP connection.
	InternalClusterWireRPCPath = "/api/v1/internal/cluster/wire/rpc"

	// Low-frequency PG LISTEN/NOTIFY control signal types for WireClusterBridge lease updates.
	SignalWireLeaseUpdated = "wire_lease_updated"
	SignalWireLeaseRemoved = "wire_lease_removed"

	defaultClusterLeaseTTL          = 45 * time.Second
	defaultClusterRenewInterval     = 15 * time.Second
	defaultClusterReconcileInterval = 10 * time.Second
	clusterAuthMaxSkew              = 2 * time.Minute
)

// WireLeaseRecord represents an active cluster-wide ownership lease for a connected Wire v2 plugin.
type WireLeaseRecord struct {
	PluginSlug  string            `json:"plugin_slug"`
	OwnerNodeID string            `json:"owner_node_id"`
	PeerURL     string            `json:"peer_url,omitempty"`
	Params      RegisterParams    `json:"params"`
	Tools       []extsdk.ToolSpec `json:"tools,omitempty"`
	Healthy     bool              `json:"healthy"`
	LeaseUntil  time.Time         `json:"lease_until"`
	UpdatedAt   time.Time         `json:"updated_at"`
}

// WireLeaseStore abstracts cluster lease persistence (backed by PG17 `ext_wire_leases` in production
// or MemoryLeaseStore in multi-node unit tests).
type WireLeaseStore interface {
	UpsertLease(ctx context.Context, rec WireLeaseRecord) error
	DeleteLeaseOwnedBy(ctx context.Context, slug, ownerNodeID string) error
	GetActiveLease(ctx context.Context, slug string, now time.Time) (*WireLeaseRecord, bool, error)
	ListActiveLeases(ctx context.Context, now time.Time) ([]WireLeaseRecord, error)
}

// PGApprovalOwnerStore persists `approval.create` plugin ownership in `ext_wire_approval_owners`.
type PGApprovalOwnerStore struct {
	pool *pgxpool.Pool
}

// NewPGApprovalOwnerStore wraps a PG17 pool as an ApprovalOwnerStore.
func NewPGApprovalOwnerStore(pool *pgxpool.Pool) *PGApprovalOwnerStore {
	if pool == nil {
		return nil
	}
	return &PGApprovalOwnerStore{pool: pool}
}

func (s *PGApprovalOwnerStore) SaveApprovalOwner(ctx context.Context, rec ApprovalOwnershipRecord) error {
	if s == nil || s.pool == nil || strings.TrimSpace(rec.ApprovalID) == "" || strings.TrimSpace(rec.PluginSlug) == "" {
		return nil
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO fdbase_ext.ext_wire_approval_owners (approval_id, plugin_slug, org_id, kind, created_at)
		VALUES ($1, $2, $3, $4, NOW())
		ON CONFLICT (approval_id) DO UPDATE
		SET plugin_slug = EXCLUDED.plugin_slug,
		    org_id      = EXCLUDED.org_id,
		    kind        = EXCLUDED.kind
	`, strings.TrimSpace(rec.ApprovalID), strings.TrimSpace(rec.PluginSlug), strings.TrimSpace(rec.OrgID), strings.TrimSpace(rec.Kind))
	return err
}

func (s *PGApprovalOwnerStore) LookupApprovalOwner(ctx context.Context, approvalID string) (ApprovalOwnershipRecord, bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(approvalID) == "" {
		return ApprovalOwnershipRecord{}, false, nil
	}
	var rec ApprovalOwnershipRecord
	err := s.pool.QueryRow(ctx, `
		SELECT approval_id, plugin_slug, org_id, kind
		FROM fdbase_ext.ext_wire_approval_owners
		WHERE approval_id = $1
	`, strings.TrimSpace(approvalID)).Scan(&rec.ApprovalID, &rec.PluginSlug, &rec.OrgID, &rec.Kind)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ApprovalOwnershipRecord{}, false, nil
		}
		return ApprovalOwnershipRecord{}, false, err
	}
	return rec, true, nil
}

func (s *PGApprovalOwnerStore) DeleteApprovalOwner(ctx context.Context, approvalID string) error {
	if s == nil || s.pool == nil || strings.TrimSpace(approvalID) == "" {
		return nil
	}
	_, err := s.pool.Exec(ctx, `DELETE FROM fdbase_ext.ext_wire_approval_owners WHERE approval_id = $1`, strings.TrimSpace(approvalID))
	return err
}

func (s *PGApprovalOwnerStore) DeleteApprovalOwnersByPlugin(ctx context.Context, pluginSlug string) error {
	if s == nil || s.pool == nil || strings.TrimSpace(pluginSlug) == "" {
		return nil
	}
	_, err := s.pool.Exec(ctx, `DELETE FROM fdbase_ext.ext_wire_approval_owners WHERE plugin_slug = $1`, strings.TrimSpace(pluginSlug))
	return err
}

// PGWireLeaseStore persists cluster-wide Wire v2 ownership leases in `ext_wire_leases`.
type PGWireLeaseStore struct {
	pool *pgxpool.Pool
}

// NewPGWireLeaseStore constructs a PostgreSQL-backed WireLeaseStore.
func NewPGWireLeaseStore(pool *pgxpool.Pool) *PGWireLeaseStore {
	if pool == nil {
		return nil
	}
	return &PGWireLeaseStore{pool: pool}
}

func (s *PGWireLeaseStore) UpsertLease(ctx context.Context, rec WireLeaseRecord) error {
	if s == nil || s.pool == nil {
		return nil
	}
	regJSON, err := json.Marshal(rec.Params)
	if err != nil {
		return err
	}
	toolsJSON, err := json.Marshal(rec.Tools)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		INSERT INTO fdbase_ext.ext_wire_leases (plugin_slug, owner_node_id, peer_url, reg_json, tools_json, healthy, lease_until, updated_at)
		VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, NOW())
		ON CONFLICT (plugin_slug) DO UPDATE
		SET owner_node_id = EXCLUDED.owner_node_id,
		    peer_url      = EXCLUDED.peer_url,
		    reg_json      = EXCLUDED.reg_json,
		    tools_json    = EXCLUDED.tools_json,
		    healthy       = EXCLUDED.healthy,
		    lease_until   = EXCLUDED.lease_until,
		    updated_at    = NOW()
	`, rec.PluginSlug, rec.OwnerNodeID, rec.PeerURL, string(regJSON), string(toolsJSON), rec.Healthy, rec.LeaseUntil.UTC())
	return err
}

func (s *PGWireLeaseStore) DeleteLeaseOwnedBy(ctx context.Context, slug, ownerNodeID string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `
		DELETE FROM fdbase_ext.ext_wire_leases
		WHERE plugin_slug = $1 AND owner_node_id = $2
	`, strings.TrimSpace(slug), strings.TrimSpace(ownerNodeID))
	return err
}

func (s *PGWireLeaseStore) GetActiveLease(ctx context.Context, slug string, now time.Time) (*WireLeaseRecord, bool, error) {
	if s == nil || s.pool == nil {
		return nil, false, nil
	}
	var (
		rec       WireLeaseRecord
		regBytes  []byte
		toolBytes []byte
	)
	err := s.pool.QueryRow(ctx, `
		SELECT plugin_slug, owner_node_id, peer_url, reg_json, tools_json, healthy, lease_until, updated_at
		FROM fdbase_ext.ext_wire_leases
		WHERE plugin_slug = $1 AND lease_until > $2
	`, strings.TrimSpace(slug), now.UTC()).Scan(
		&rec.PluginSlug, &rec.OwnerNodeID, &rec.PeerURL, &regBytes, &toolBytes, &rec.Healthy, &rec.LeaseUntil, &rec.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, false, nil
		}
		return nil, false, err
	}
	_ = json.Unmarshal(regBytes, &rec.Params)
	_ = json.Unmarshal(toolBytes, &rec.Tools)
	return &rec, true, nil
}

func (s *PGWireLeaseStore) ListActiveLeases(ctx context.Context, now time.Time) ([]WireLeaseRecord, error) {
	if s == nil || s.pool == nil {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT plugin_slug, owner_node_id, peer_url, reg_json, tools_json, healthy, lease_until, updated_at
		FROM fdbase_ext.ext_wire_leases
		WHERE lease_until > $1
		ORDER BY plugin_slug ASC
	`, now.UTC())
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []WireLeaseRecord
	for rows.Next() {
		var (
			rec       WireLeaseRecord
			regBytes  []byte
			toolBytes []byte
		)
		if err := rows.Scan(
			&rec.PluginSlug, &rec.OwnerNodeID, &rec.PeerURL, &regBytes, &toolBytes, &rec.Healthy, &rec.LeaseUntil, &rec.UpdatedAt,
		); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(regBytes, &rec.Params)
		_ = json.Unmarshal(toolBytes, &rec.Tools)
		out = append(out, rec)
	}
	return out, rows.Err()
}

// MemoryWireLeaseStore provides a concurrency-safe in-memory WireLeaseStore for multi-replica tests.
type MemoryWireLeaseStore struct {
	mu     sync.RWMutex
	leases map[string]WireLeaseRecord
}

// NewMemoryWireLeaseStore constructs an in-memory WireLeaseStore.
func NewMemoryWireLeaseStore() *MemoryWireLeaseStore {
	return &MemoryWireLeaseStore{leases: make(map[string]WireLeaseRecord)}
}

func (m *MemoryWireLeaseStore) UpsertLease(_ context.Context, rec WireLeaseRecord) error {
	m.mu.Lock()
	m.leases[rec.PluginSlug] = rec
	m.mu.Unlock()
	return nil
}

func (m *MemoryWireLeaseStore) DeleteLeaseOwnedBy(_ context.Context, slug, ownerNodeID string) error {
	m.mu.Lock()
	if cur, ok := m.leases[slug]; ok && cur.OwnerNodeID == ownerNodeID {
		delete(m.leases, slug)
	}
	m.mu.Unlock()
	return nil
}

func (m *MemoryWireLeaseStore) GetActiveLease(_ context.Context, slug string, now time.Time) (*WireLeaseRecord, bool, error) {
	m.mu.RLock()
	rec, ok := m.leases[slug]
	m.mu.RUnlock()
	if !ok || !rec.LeaseUntil.After(now) {
		return nil, false, nil
	}
	cp := rec
	return &cp, true, nil
}

func (m *MemoryWireLeaseStore) ListActiveLeases(_ context.Context, now time.Time) ([]WireLeaseRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]WireLeaseRecord, 0, len(m.leases))
	for _, rec := range m.leases {
		if rec.LeaseUntil.After(now) {
			out = append(out, rec)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].PluginSlug < out[j].PluginSlug })
	return out, nil
}

// WireClusterBridgeConfig configures a multi-replica HA WireClusterBridge.
type WireClusterBridgeConfig struct {
	Hub               *Hub
	LeaseStore        WireLeaseStore
	HABus             *platformha.ControlBus
	NodeID            string
	SelfPeerURL       string
	ClusterSecret     string
	ResolvePeerURL    func(nodeID string) (string, bool)
	LeaseTTL          time.Duration
	RenewInterval     time.Duration
	ReconcileInterval time.Duration
	HTTPClient        *http.Client
	Transport         http.RoundTripper
}

type remoteProxyMount struct {
	slug        string
	ownerNodeID string
	peerURL     string
	updatedAt   time.Time
	params      RegisterParams
	scope       *extruntime.Scope
	onUnmount   func(slug string)
}

// ClusterBridge (aliased as WireClusterBridge) synchronizes active Wire v2 sidecar ownership
// across fdbased HA replicas via `ext_wire_leases` + `ha.ControlBus`, mounting Remote Proxy Scopes
// on non-owner replicas so UI slots, `/apps/<slug>/*`, `/api/v1/ext/routes/<slug>/*` (including SSE),
// MCP tools, search, `fdb://` resolvers, and `approval.decided` route transparently to the owner pod.
type ClusterBridge struct {
	hub               *Hub
	store             WireLeaseStore
	haBus             *platformha.ControlBus
	nodeID            string
	selfPeerURL       string
	clusterSecret     string
	resolvePeerFn     func(nodeID string) (string, bool)
	leaseTTL          time.Duration
	renewInterval     time.Duration
	reconcileInterval time.Duration
	httpCli           *http.Client
	transport         http.RoundTripper

	mu           sync.Mutex
	localTools   map[string][]extsdk.ToolSpec
	remoteMounts map[string]*remoteProxyMount
	unsubUpd     func()
	unsubRem     func()
	cancelLoop   context.CancelFunc
	wg           sync.WaitGroup
	closed       bool
}

// WireClusterBridge is the canonical exported alias for ClusterBridge.
type WireClusterBridge = ClusterBridge

// AttachClusterBridge binds a WireClusterBridge onto cfg.Hub and starts lease renewal & reconciliation.
func AttachClusterBridge(ctx context.Context, cfg WireClusterBridgeConfig) *ClusterBridge {
	if cfg.Hub == nil || cfg.LeaseStore == nil {
		return nil
	}
	nodeID := strings.TrimSpace(cfg.NodeID)
	if nodeID == "" && cfg.HABus != nil {
		nodeID = cfg.HABus.NodeID()
	}
	if nodeID == "" {
		nodeID = "fdbase-node-local"
	}
	secret := strings.TrimSpace(cfg.ClusterSecret)
	if secret == "" && cfg.HABus != nil {
		secret = cfg.HABus.ClusterSecret()
	}
	leaseTTL := cfg.LeaseTTL
	if leaseTTL <= 0 {
		leaseTTL = defaultClusterLeaseTTL
	}
	renewInt := cfg.RenewInterval
	if renewInt <= 0 {
		renewInt = defaultClusterRenewInterval
	}
	recInt := cfg.ReconcileInterval
	if recInt <= 0 {
		recInt = defaultClusterReconcileInterval
	}
	httpCli := cfg.HTTPClient
	if httpCli == nil {
		httpCli = &http.Client{Timeout: 60 * time.Second}
	}

	cb := &ClusterBridge{
		hub:               cfg.Hub,
		store:             cfg.LeaseStore,
		haBus:             cfg.HABus,
		nodeID:            nodeID,
		selfPeerURL:       strings.TrimRight(strings.TrimSpace(cfg.SelfPeerURL), "/"),
		clusterSecret:     secret,
		resolvePeerFn:     cfg.ResolvePeerURL,
		leaseTTL:          leaseTTL,
		renewInterval:     renewInt,
		reconcileInterval: recInt,
		httpCli:           httpCli,
		transport:         cfg.Transport,
		localTools:        make(map[string][]extsdk.ToolSpec),
		remoteMounts:      make(map[string]*remoteProxyMount),
	}

	cfg.Hub.mu.Lock()
	cfg.Hub.clusterBridge = cb
	cfg.Hub.mu.Unlock()

	if cfg.HABus != nil {
		cb.unsubUpd = cfg.HABus.Subscribe(SignalWireLeaseUpdated, func(sCtx context.Context, sig platformha.ControlSignal) {
			if sig.Origin == cb.nodeID {
				return
			}
			_ = cb.Reconcile(sCtx)
		})
		cb.unsubRem = cfg.HABus.Subscribe(SignalWireLeaseRemoved, func(sCtx context.Context, sig platformha.ControlSignal) {
			if sig.Origin == cb.nodeID {
				return
			}
			_ = cb.Reconcile(sCtx)
		})
	}

	if ctx == nil {
		ctx = context.Background()
	}
	loopCtx, cancel := context.WithCancel(ctx)
	cb.cancelLoop = cancel
	cb.wg.Add(1)
	go cb.runBackgroundLoop(loopCtx)

	return cb
}

func (cb *ClusterBridge) runBackgroundLoop(ctx context.Context) {
	defer cb.wg.Done()
	renewTicker := time.NewTicker(cb.renewInterval)
	reconcileTicker := time.NewTicker(cb.reconcileInterval)
	defer renewTicker.Stop()
	defer reconcileTicker.Stop()

	_ = cb.Reconcile(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-renewTicker.C:
			cb.renewLocalLeases(ctx)
		case <-reconcileTicker.C:
			_ = cb.Reconcile(ctx)
		}
	}
}

func (cb *ClusterBridge) effectiveClusterSecret() string {
	if cb.clusterSecret != "" {
		return cb.clusterSecret
	}
	if cb.haBus != nil {
		return cb.haBus.ClusterSecret()
	}
	return ""
}

func (cb *ClusterBridge) resolveOwnerURL(rec *WireLeaseRecord) (string, bool) {
	if rec == nil || rec.OwnerNodeID == "" || rec.OwnerNodeID == cb.nodeID {
		return "", false
	}
	if cb.resolvePeerFn != nil {
		if u, ok := cb.resolvePeerFn(rec.OwnerNodeID); ok && strings.TrimSpace(u) != "" {
			return strings.TrimRight(strings.TrimSpace(u), "/"), true
		}
	}
	if cb.haBus != nil {
		if u, ok := cb.haBus.ResolvePeerURL(rec.OwnerNodeID); ok && strings.TrimSpace(u) != "" {
			return strings.TrimRight(strings.TrimSpace(u), "/"), true
		}
	}
	if u := strings.TrimRight(strings.TrimSpace(rec.PeerURL), "/"); u != "" {
		return u, true
	}
	return "", false
}

func (cb *ClusterBridge) onLocalPeerRegistered(ctx context.Context, slug string, params *RegisterParams, tools []extsdk.ToolSpec) {
	if cb == nil || slug == "" || params == nil {
		return
	}
	cb.mu.Lock()
	if cb.closed {
		cb.mu.Unlock()
		return
	}
	cb.localTools[slug] = append([]extsdk.ToolSpec(nil), tools...)
	if rm, ok := cb.remoteMounts[slug]; ok {
		delete(cb.remoteMounts, slug)
		if rm != nil && rm.scope != nil {
			_ = rm.scope.Dispose(context.Background())
		}
	}
	cb.mu.Unlock()

	now := time.Now().UTC()
	_ = cb.store.UpsertLease(ctx, WireLeaseRecord{
		PluginSlug:  slug,
		OwnerNodeID: cb.nodeID,
		PeerURL:     cb.selfPeerURL,
		Params:      *params,
		Tools:       tools,
		Healthy:     true,
		LeaseUntil:  now.Add(cb.leaseTTL),
		UpdatedAt:   now,
	})
	cb.broadcastLeaseSignal(ctx, SignalWireLeaseUpdated, slug)
}

func (cb *ClusterBridge) onLocalPeerHealth(slug string, st extsdk.HealthStatus) {
	if cb == nil || slug == "" {
		return
	}
	reg, ok := cb.hub.PeerRegistration(slug)
	if !ok {
		return
	}
	cb.mu.Lock()
	tools := append([]extsdk.ToolSpec(nil), cb.localTools[slug]...)
	cb.mu.Unlock()

	now := time.Now().UTC()
	pCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = cb.store.UpsertLease(pCtx, WireLeaseRecord{
		PluginSlug:  slug,
		OwnerNodeID: cb.nodeID,
		PeerURL:     cb.selfPeerURL,
		Params:      reg,
		Tools:       tools,
		Healthy:     st.Healthy,
		LeaseUntil:  now.Add(cb.leaseTTL),
		UpdatedAt:   now,
	})
}

func (cb *ClusterBridge) onLocalPeerDisconnected(slug string) {
	if cb == nil || slug == "" {
		return
	}
	cb.mu.Lock()
	delete(cb.localTools, slug)
	cb.mu.Unlock()

	pCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = cb.store.DeleteLeaseOwnedBy(pCtx, slug, cb.nodeID)
	cb.broadcastLeaseSignal(pCtx, SignalWireLeaseRemoved, slug)
}

func (cb *ClusterBridge) renewLocalLeases(ctx context.Context) {
	slugs := cb.hub.ConnectedSlugs()
	now := time.Now().UTC()
	for _, slug := range slugs {
		reg, ok := cb.hub.PeerRegistration(slug)
		if !ok {
			continue
		}
		healthy := true
		if st, hasSt := cb.hub.LastReportedHealth(slug); hasSt {
			healthy = st.Healthy
		}
		cb.mu.Lock()
		tools := append([]extsdk.ToolSpec(nil), cb.localTools[slug]...)
		cb.mu.Unlock()
		_ = cb.store.UpsertLease(ctx, WireLeaseRecord{
			PluginSlug:  slug,
			OwnerNodeID: cb.nodeID,
			PeerURL:     cb.selfPeerURL,
			Params:      reg,
			Tools:       tools,
			Healthy:     healthy,
			LeaseUntil:  now.Add(cb.leaseTTL),
			UpdatedAt:   now,
		})
	}
}

func (cb *ClusterBridge) broadcastLeaseSignal(ctx context.Context, sigType, slug string) {
	if cb.haBus == nil {
		return
	}
	data, _ := json.Marshal(map[string]string{
		"plugin_slug":   slug,
		"owner_node_id": cb.nodeID,
		"peer_url":      cb.selfPeerURL,
	})
	_ = cb.haBus.Publish(ctx, platformha.ControlSignal{
		Type:     sigType,
		Origin:   cb.nodeID,
		NodeSlug: slug,
		Data:     data,
	})
}

// Reconcile synchronizes remote Cordis proxy scopes on this replica against active cluster leases.
func (cb *ClusterBridge) Reconcile(ctx context.Context) error {
	if cb == nil || cb.store == nil || cb.hub == nil {
		return nil
	}
	now := time.Now().UTC()
	leases, err := cb.store.ListActiveLeases(ctx, now)
	if err != nil {
		return err
	}

	desired := make(map[string]WireLeaseRecord, len(leases))
	for _, rec := range leases {
		if rec.PluginSlug == "" || rec.OwnerNodeID == "" || rec.OwnerNodeID == cb.nodeID {
			continue
		}
		if _, isLocal := cb.hub.GetPeer(rec.PluginSlug); isLocal {
			continue
		}
		desired[rec.PluginSlug] = rec
	}

	cb.mu.Lock()
	if cb.closed {
		cb.mu.Unlock()
		return nil
	}
	// 1. Unmount stale or locally-taken-over remote scopes.
	var toDispose []*remoteProxyMount
	for slug, rm := range cb.remoteMounts {
		rec, keep := desired[slug]
		peerURL, okURL := cb.resolveOwnerURL(&rec)
		if !keep || !okURL || rm.ownerNodeID != rec.OwnerNodeID || rm.peerURL != peerURL {
			if rm != nil {
				toDispose = append(toDispose, rm)
			}
			delete(cb.remoteMounts, slug)
		}
	}
	cb.mu.Unlock()

	for _, rm := range toDispose {
		if rm.scope != nil {
			_ = rm.scope.Dispose(context.Background())
		}
		if _, isLocal := cb.hub.GetPeer(rm.slug); !isLocal && rm.onUnmount != nil {
			rm.onUnmount(rm.slug)
		}
	}

	// 2. Mount newly discovered remote sidecars.
	for slug, rec := range desired {
		peerURL, okURL := cb.resolveOwnerURL(&rec)
		if !okURL {
			continue
		}
		cb.mu.Lock()
		_, already := cb.remoteMounts[slug]
		closed := cb.closed
		cb.mu.Unlock()
		if already || closed {
			continue
		}
		if _, isLocal := cb.hub.GetPeer(slug); isLocal {
			continue
		}
		rm, mountErr := cb.mountRemoteProxyScope(slug, rec, peerURL)
		if mountErr != nil || rm == nil {
			continue
		}
		cb.mu.Lock()
		if cb.closed {
			cb.mu.Unlock()
			if rm.scope != nil {
				_ = rm.scope.Dispose(context.Background())
			}
			if rm.onUnmount != nil {
				rm.onUnmount(rm.slug)
			}
			return nil
		}
		if prev, exists := cb.remoteMounts[slug]; exists && prev != nil && prev.scope != nil {
			_ = prev.scope.Dispose(context.Background())
		}
		cb.remoteMounts[slug] = rm
		cb.mu.Unlock()
	}
	return nil
}

func (cb *ClusterBridge) mountRemoteProxyScope(slug string, rec WireLeaseRecord, peerURL string) (*remoteProxyMount, error) {
	cb.hub.mu.RLock()
	binding := cb.hub.binding
	cb.hub.mu.RUnlock()
	if binding == nil || binding.container == nil {
		return nil, nil
	}

	params := rec.Params
	params.PluginSlug = slug
	if err := validateRegisterParams(slug, &params, true); err != nil {
		return nil, err
	}

	hostScope := binding.container.RootScope().Fork("wire-cluster-host:"+slug, extsdk.ScopeLevelHost)
	var manifestV2 *extsdk.ManifestV2
	if params.Manifest != nil {
		mCopy := *params.Manifest
		manifestV2 = &mCopy
	}
	pluginScope := hostScope.ForkPlugin("wire-cluster:"+slug, slug, extsdk.ScopeLevelHost, manifestV2)

	rollback := func(err error) (*remoteProxyMount, error) {
		_ = hostScope.Dispose(context.Background())
		return nil, err
	}

	if binding.reg != nil && manifestV2 != nil {
		healthy := rec.Healthy
		ownerNode := rec.OwnerNodeID
		if err := binding.reg.UpsertManifestInScope(pluginScope, manifestV2, func(context.Context) extsdk.HealthStatus {
			return extsdk.HealthStatus{
				Healthy:   healthy,
				State:     "ready",
				Message:   "proxied via " + ownerNode,
				CheckedAt: time.Now().UTC(),
			}
		}); err != nil {
			return rollback(err)
		}
	}

	if manifestV2 != nil {
		for _, slot := range manifestV2.UISlots {
			slotCopy := slot
			slotCopy.PluginSlug = slug
			if slotCopy.RenderMode == "" {
				slotCopy.RenderMode = manifestV2.EffectiveSlotRenderMode(slotCopy)
			}
			if _, err := pluginScope.RegisterUISlotE(slotCopy); err != nil {
				return rollback(err)
			}
		}
	}

	for _, spec := range rec.Tools {
		toolSpec := spec
		toolSpec.PluginSlug = slug
		if _, err := pluginScope.RegisterToolE(toolSpec, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			payload, err := json.Marshal(req)
			if err != nil {
				return nil, err
			}
			raw, _, handled, err := cb.ForwardRPC(ctx, slug, MethodToolInvoke, payload)
			if !handled {
				return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
			}
			if err != nil {
				return nil, err
			}
			var out extsdk.ToolResult
			if len(raw) > 0 && string(raw) != "null" {
				if err := json.Unmarshal(raw, &out); err != nil {
					return nil, err
				}
			}
			return &out, nil
		}); err != nil {
			return rollback(err)
		}
	}

	if hasSearchCapability(&params) {
		name := "ext:" + slug
		if !reservedCoreURIProviders[strings.ToLower(slug)] {
			name = slug
		}
		if strings.TrimSpace(params.SearchProvider) != "" {
			name = strings.TrimSpace(params.SearchProvider)
		}
		sp := &clusterSearchProvider{cb: cb, slug: slug, name: name}
		if _, err := pluginScope.RegisterSearchProviderE(sp); err != nil {
			return rollback(err)
		}
		if _, err := extruntime.ProvideE(hostScope, extruntime.CapSearchProvider, extsdk.SearchProvider(sp)); err != nil {
			return rollback(err)
		}
	}

	if providers := collectResourceProviders(slug, &params); len(providers) > 0 {
		rr := &clusterResourceResolver{cb: cb, slug: slug, providers: providers}
		providerList := make([]string, 0, len(providers))
		for p := range providers {
			providerList = append(providerList, p)
		}
		if _, err := pluginScope.RegisterResolverE(providerList, rr); err != nil {
			return rollback(err)
		}
		if _, err := extruntime.ProvideE(hostScope, extruntime.CapResourceResolver, extsdk.ResourceResolver(rr)); err != nil {
			return rollback(err)
		}
	}

	if hasCapTag(&params, MethodHTTPInvoke, MethodHTTPStreamOpen, "http.route", "http") {
		routePrefix := "/api/v1/ext/routes/" + slug
		if _, err := pluginScope.MountRouteE(routePrefix, cb.newRemoteHTTPReverseProxy(slug)); err != nil {
			return rollback(err)
		}
	}
	if hasStaticAssetsCapability(slug, &params) {
		appPrefix := "/apps/" + slug
		if _, err := hostScope.MountRouteE(appPrefix, cb.newRemoteHTTPReverseProxy(slug)); err != nil {
			return rollback(err)
		}
	}

	if binding.onMount != nil {
		paramsCopy := params
		binding.onMount(slug, pluginScope, &paramsCopy)
	}

	return &remoteProxyMount{
		slug:        slug,
		ownerNodeID: rec.OwnerNodeID,
		peerURL:     peerURL,
		updatedAt:   rec.UpdatedAt,
		params:      params,
		scope:       hostScope,
		onUnmount:   binding.onUnmount,
	}, nil
}

func (cb *ClusterBridge) lookupRemoteOwner(ctx context.Context, slug string) (ownerNode, peerURL string, ok bool) {
	cb.mu.Lock()
	rm := cb.remoteMounts[slug]
	cb.mu.Unlock()
	if rm != nil && rm.peerURL != "" && rm.ownerNodeID != "" && rm.ownerNodeID != cb.nodeID {
		return rm.ownerNodeID, rm.peerURL, true
	}
	if cb.store == nil {
		return "", "", false
	}
	lCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	rec, found, err := cb.store.GetActiveLease(lCtx, slug, time.Now().UTC())
	if err != nil || !found || rec == nil {
		return "", "", false
	}
	u, okURL := cb.resolveOwnerURL(rec)
	if !okURL {
		return "", "", false
	}
	return rec.OwnerNodeID, u, true
}

func (cb *ClusterBridge) newRemoteHTTPReverseProxy(slug string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if platformha.DetectProxyLoop(r, cb.nodeID) {
			writeProxyError(w, http.StatusServiceUnavailable, "cluster wire proxy loop detected; sidecar owner unavailable")
			return
		}
		ownerNode, peerURL, ok := cb.lookupRemoteOwner(r.Context(), slug)
		if !ok {
			w.Header().Set("Retry-After", "2")
			writeProxyError(w, http.StatusServiceUnavailable, fmt.Sprintf("plugin %q is temporarily unavailable across cluster", slug))
			return
		}
		target, err := url.Parse(peerURL)
		if err != nil {
			writeProxyError(w, http.StatusBadGateway, "invalid cluster peer URL")
			return
		}
		secret := cb.effectiveClusterSecret()
		proxy := &httputil.ReverseProxy{
			FlushInterval: -1, // Zero-latency unbuffered streaming for SSE & chunked responses.
			Transport:     cb.transport,
			Rewrite: func(pr *httputil.ProxyRequest) {
				pr.SetURL(target)
				if origHost := strings.TrimSpace(pr.In.Host); origHost != "" {
					pr.Out.Host = origHost
					if pr.Out.Header.Get("X-Forwarded-Host") == "" {
						pr.Out.Header.Set("X-Forwarded-Host", origHost)
					}
				} else {
					pr.Out.Host = target.Host
				}
				for _, hdr := range []string{"Authorization", "Cookie", "Last-Event-ID", "Accept", "Content-Type", "X-Idempotency-Key", "Idempotency-Key"} {
					if v := pr.In.Header.Get(hdr); v != "" {
						pr.Out.Header.Set(hdr, v)
					}
				}
				pr.Out.Header.Set("Accept-Encoding", "identity")
				pr.Out.Header.Set(platformha.HeaderProxiedFrom, cb.nodeID)
				platformha.SignRequest(pr.Out, cb.nodeID, secret, time.Now().UTC())
			},
			ModifyResponse: func(resp *http.Response) error {
				resp.Header.Set(platformha.HeaderProxiedFrom, cb.nodeID)
				resp.Header.Set(platformha.HeaderProxiedTarget, ownerNode)
				return nil
			},
			ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, proxyErr error) {
				rw.Header().Set("Retry-After", "2")
				writeProxyError(rw, http.StatusBadGateway, fmt.Sprintf("cluster wire proxy to %s failed: %v", ownerNode, proxyErr))
			},
		}
		proxy.ServeHTTP(w, r)
	})
}

type clusterWireRPCRequest struct {
	PluginSlug  string          `json:"plugin_slug"`
	Method      string          `json:"method"`
	Params      json.RawMessage `json:"params,omitempty"`
	Attachments []AttachmentRef `json:"attachments,omitempty"`
}

type clusterWireRPCResponse struct {
	Result      json.RawMessage `json:"result,omitempty"`
	Attachments []AttachmentRef `json:"attachments,omitempty"`
	RPCError    *RPCError       `json:"rpc_error,omitempty"`
	Error       string          `json:"error,omitempty"`
}

// ForwardRPC tunnels a Wire v2 JSON-RPC call over HMAC-signed HTTP to the cluster peer owning slug.
func (cb *ClusterBridge) ForwardRPC(ctx context.Context, slug, method string, params json.RawMessage, attachments ...AttachmentRef) (json.RawMessage, []AttachmentRef, bool, error) {
	if cb == nil {
		return nil, nil, false, nil
	}
	ownerNode, peerURL, ok := cb.lookupRemoteOwner(ctx, slug)
	if !ok {
		return nil, nil, false, nil
	}
	secret := cb.effectiveClusterSecret()
	if secret == "" {
		return nil, nil, false, nil
	}
	resp, err := platformha.DoSignedPeerJSON(ctx, peerURL, InternalClusterWireRPCPath, clusterWireRPCRequest{
		PluginSlug:  slug,
		Method:      method,
		Params:      params,
		Attachments: attachments,
	}, cb.nodeID, secret, cb.httpCli)
	if err != nil {
		return nil, nil, true, fmt.Errorf("wire cluster forward to %s: %w", ownerNode, err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, DefaultMaxFrameBytes))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, nil, true, fmt.Errorf("wire cluster forward to %s returned HTTP %d: %s", ownerNode, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var out clusterWireRPCResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, nil, true, fmt.Errorf("wire cluster decode response: %w", err)
	}
	if out.RPCError != nil {
		return nil, nil, true, out.RPCError
	}
	if out.Error != "" {
		return nil, nil, true, errors.New(out.Error)
	}
	return out.Result, out.Attachments, true, nil
}

// ForwardInvokeHTTP tunnels a typed `http.invoke` call to the cluster peer owning slug.
func (cb *ClusterBridge) ForwardInvokeHTTP(ctx context.Context, slug string, params HTTPInvokeParams) (*HTTPInvokeResult, bool, error) {
	payload, err := json.Marshal(params)
	if err != nil {
		return nil, true, err
	}
	raw, _, handled, err := cb.ForwardRPC(ctx, slug, MethodHTTPInvoke, payload)
	if !handled || err != nil {
		return nil, handled, err
	}
	var res HTTPInvokeResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, true, err
		}
	}
	res.Headers, _ = sanitizeHTTPHeaders(res.Headers, false)
	return &res, true, nil
}

// ClusterRPCHandler returns an HMAC-verified internal HTTP handler serving `POST /api/v1/internal/cluster/wire/rpc`.
func (h *Hub) ClusterRPCHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h == nil {
			writeProxyError(w, http.StatusServiceUnavailable, "wire hub unavailable")
			return
		}
		if platformha.DetectProxyLoop(r, "") && strings.Contains(r.Header.Get(platformha.HeaderProxiedFrom), ",") {
			writeProxyError(w, http.StatusLoopDetected, "multi-hop cluster wire rpc loop rejected")
			return
		}
		h.mu.RLock()
		cb := h.clusterBridge
		h.mu.RUnlock()
		if cb == nil {
			writeProxyError(w, http.StatusServiceUnavailable, "wire cluster bridge is not active")
			return
		}
		secret := cb.effectiveClusterSecret()
		if _, ok := platformha.VerifyRequest(r, secret, time.Now().UTC(), clusterAuthMaxSkew); !ok {
			writeProxyError(w, http.StatusUnauthorized, "invalid or missing cluster peer HMAC signature")
			return
		}
		var req clusterWireRPCRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, DefaultMaxFrameBytes)).Decode(&req); err != nil {
			writeProxyError(w, http.StatusBadRequest, "invalid cluster wire rpc payload")
			return
		}
		peer, ok := h.GetPeer(strings.TrimSpace(req.PluginSlug))
		if !ok || peer == nil {
			writeProxyError(w, http.StatusNotFound, fmt.Sprintf("plugin %q is not connected to this replica", req.PluginSlug))
			return
		}
		res, att, err := peer.Call(r.Context(), req.Method, req.Params, req.Attachments...)
		var out clusterWireRPCResponse
		if err != nil {
			var rpcErr *RPCError
			if errors.As(err, &rpcErr) {
				out.RPCError = rpcErr
			} else {
				out.Error = err.Error()
			}
		} else {
			out.Result = res
			out.Attachments = att
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(out)
	}
}

// Close stops background lease renewal/reconciliation and disposes all remote proxy scopes.
func (cb *ClusterBridge) Close() error {
	if cb == nil {
		return nil
	}
	cb.mu.Lock()
	if cb.closed {
		cb.mu.Unlock()
		return nil
	}
	cb.closed = true
	if cb.cancelLoop != nil {
		cb.cancelLoop()
	}
	unsubUpd := cb.unsubUpd
	unsubRem := cb.unsubRem
	var mounts []*remoteProxyMount
	for slug, rm := range cb.remoteMounts {
		if rm != nil {
			mounts = append(mounts, rm)
		}
		delete(cb.remoteMounts, slug)
	}
	cb.mu.Unlock()

	if unsubUpd != nil {
		unsubUpd()
	}
	if unsubRem != nil {
		unsubRem()
	}
	cb.wg.Wait()
	var errs []error
	for _, rm := range mounts {
		if rm.scope != nil {
			if err := rm.scope.Dispose(context.Background()); err != nil {
				errs = append(errs, err)
			}
		}
		if rm.onUnmount != nil {
			rm.onUnmount(rm.slug)
		}
	}
	return errors.Join(errs...)
}

type clusterSearchProvider struct {
	cb   *ClusterBridge
	slug string
	name string
}

func (s *clusterSearchProvider) SearchProviderName() string { return s.name }

func (s *clusterSearchProvider) Search(ctx context.Context, principal extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	payload, err := json.Marshal(SearchQueryParams{Principal: principal, Query: q})
	if err != nil {
		return nil, err
	}
	raw, _, handled, err := s.cb.ForwardRPC(ctx, s.slug, MethodSearchQuery, payload)
	if !handled {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, s.slug)
	}
	if err != nil {
		return nil, err
	}
	var out extsdk.SearchResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &out); err != nil {
			return nil, err
		}
	}
	return &out, nil
}

type clusterResourceResolver struct {
	cb        *ClusterBridge
	slug      string
	providers map[string]bool
}

func (r *clusterResourceResolver) CanResolve(uri extsdk.ResourceURI) bool {
	prov := strings.ToLower(strings.TrimSpace(uri.Provider))
	if r.providers[prov] {
		return true
	}
	if strings.HasPrefix(prov, "ext:") {
		return r.providers[strings.TrimPrefix(prov, "ext:")]
	}
	return r.providers["ext:"+prov]
}

func (r *clusterResourceResolver) ResolveResource(ctx context.Context, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	payload, err := json.Marshal(ResourceResolveParams{Principal: principal, URI: uri.String()})
	if err != nil {
		return nil, err
	}
	raw, _, handled, err := r.cb.ForwardRPC(ctx, r.slug, MethodResourceResolve, payload)
	if !handled {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, r.slug)
	}
	if err != nil {
		return nil, err
	}
	var out extsdk.ResolvedResource
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &out); err != nil {
			return nil, err
		}
	}
	return &out, nil
}
