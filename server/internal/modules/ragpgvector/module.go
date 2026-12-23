package ragpgvector

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	// ModuleID is the canonical extension ID for the optional first-party RAG/pgvector plugin.
	ModuleID = "fdbase.ext.rag-pgvector"
	// ModuleSlug is the canonical extension slug used in profiles, patch overrides, and Cordis scopes.
	ModuleSlug = "rag-pgvector"
)

var (
	_ extsdk.Extension    = (*Module)(nil)
	_ extsdk.EventHandler = (*Module)(nil)
)

func init() {
	// Register the default PG17/pgvector ChunkIndexStore driver when this optional plugin is
	// linked into a binary (just like database/sql drivers). Hosts running in `minimal` profile
	// or with `rag-pgvector` disabled call db.SetChunkIndexAutoResolveEnabled(false) on boot.
	db.RegisterChunkIndexDriver(func(pool *pgxpool.Pool) db.ChunkIndexStore {
		return NewStore(pool, nil)
	})
}

// Config configures the optional ext-rag-pgvector first-party module.
type Config struct {
	Pool      *pgxpool.Pool
	EventBus  drivers.EventBus
	Admission *memory.Admission
}

// Module is the optional first-party Tier B extension (`ext-rag-pgvector`) that exclusively
// owns `document_chunks` indexing, dual-track FTS + pgvector HNSW hybrid retrieval, and
// event-driven cleanup on space/file deletions and moves.
type Module struct {
	pool      *pgxpool.Pool
	bus       drivers.EventBus
	admission *memory.Admission
	store     *Store

	mu      sync.RWMutex
	started bool
	subs    []drivers.Subscription
}

// NewModule constructs the optional ext-rag-pgvector module.
func NewModule(cfg Config) *Module {
	return &Module{
		pool:      cfg.Pool,
		bus:       cfg.EventBus,
		admission: cfg.Admission,
		store:     NewStore(cfg.Pool, cfg.Admission),
	}
}

// Store returns the underlying db.ChunkIndexStore implementation for explicit DI wiring.
func (m *Module) Store() *Store {
	if m == nil {
		return nil
	}
	return m.store
}

// Manifest declares the canonical fdbase-extension.json manifest for ext-rag-pgvector.
func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "PGVector Hybrid RAG Index",
			"zh-CN": "PGVector 混合向量索引插件",
		},
		Description: map[string]string{
			"en":    "Optional first-party chunk indexing & hybrid RRF search plugin owning document_chunks and pgvector HNSW indexes, with graceful FTS degradation on plain PG17.",
			"zh-CN": "可选官方分块与混合向量检索插件，独占管理 document_chunks 与 pgvector HNSW 索引，纯标准 PG17 下自动降级为双轨全文检索。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation: extsdk.IsolationModuleNamespace,
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				extsdk.EventSpaceDeleted,
				"vfs.file.deleted",
				"vfs.entry.moved",
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes:       []string{"space:read", "kb:index"},
		},
	}
}

// Init probes pgvector availability on the configured pool without requiring pgvector to exist.
func (m *Module) Init(ctx context.Context, _ map[string]any) error {
	if m == nil || m.store == nil {
		return nil
	}
	_ = m.store.HasPGVector(ctx)
	return nil
}

// Start activates event-driven index maintenance and binds this module's Store as the active driver.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.started {
		return nil
	}
	store := m.store
	db.RegisterChunkIndexDriver(func(pool *pgxpool.Pool) db.ChunkIndexStore {
		if store != nil && (pool == nil || pool == store.pool) {
			return store
		}
		return NewStore(pool, m.admission)
	})
	db.SetChunkIndexAutoResolveEnabled(true)

	if m.bus != nil {
		patterns := []string{extsdk.EventSpaceDeleted, "vfs.file.deleted", "vfs.entry.moved"}
		subs := make([]drivers.Subscription, 0, len(patterns))
		for _, evtType := range patterns {
			sub, err := m.bus.Subscribe(evtType, func(eCtx context.Context, raw drivers.Event) {
				t := raw.Time
				_ = m.OnEvent(eCtx, &extsdk.DomainEvent{
					SpecVersion:     raw.SpecVersion,
					ID:              raw.ID,
					Type:            raw.Type,
					Source:          raw.Source,
					DataContentType: "application/json",
					OrgID:           raw.OrgID,
					SpaceID:         raw.SpaceID,
					SubjectURI:      raw.SubjectURI,
					Subject:         raw.SubjectURI,
					OccurredAt:      raw.Time,
					Time:            &t,
					Data:            raw.Data,
				})
			})
			if err != nil {
				for _, existing := range subs {
					existing.Unsubscribe()
				}
				return fmt.Errorf("ragpgvector: subscribe %s: %w", evtType, err)
			}
			subs = append(subs, sub)
		}
		m.subs = subs
	}
	m.started = true
	return nil
}

// Stop unsubscribes all event handlers cleanly.
func (m *Module) Stop(_ context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	subs := m.subs
	m.subs = nil
	m.started = false
	m.mu.Unlock()

	for _, sub := range subs {
		if sub != nil {
			sub.Unsubscribe()
		}
	}
	return nil
}

// Health verifies pool reachability and reports pgvector capability status.
func (m *Module) Health(ctx context.Context) extsdk.HealthStatus {
	now := time.Now().UTC()
	if m == nil || m.pool == nil {
		return extsdk.HealthStatus{Healthy: true, State: "ready", Message: "rag-pgvector ready (no db pool)", CheckedAt: now}
	}
	if err := m.pool.Ping(ctx); err != nil {
		return extsdk.HealthStatus{Healthy: false, State: "degraded", Message: err.Error(), CheckedAt: now}
	}
	if m.store != nil && m.store.HasPGVector(ctx) {
		return extsdk.HealthStatus{Healthy: true, State: "ready", Message: "pgvector hybrid HNSW+FTS active", CheckedAt: now}
	}
	return extsdk.HealthStatus{Healthy: true, State: "ready", Message: "pg17 dual-track FTS active (pgvector absent)", CheckedAt: now}
}

// OnEvent reacts to domain lifecycle events (space deletions, file deletions, path moves)
// so chunk rows stay consistent without business modules issuing document_chunks SQL directly.
func (m *Module) OnEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if m == nil || m.store == nil || evt == nil {
		return nil
	}
	spaceID := strings.TrimSpace(evt.SpaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil
	}
	switch evt.Type {
	case extsdk.EventSpaceDeleted:
		return m.store.DeleteByProvider(ctx, spaceID, "")
	case "vfs.file.deleted":
		if evt.SubjectURI != "" {
			_, err := m.store.DeleteByURIs(ctx, spaceID, "vfs", []string{evt.SubjectURI})
			return err
		}
	case "vfs.entry.moved":
		var payload struct {
			FromPath string `json:"from_path"`
			ToPath   string `json:"to_path"`
			Kind     string `json:"kind"`
		}
		if len(evt.Data) > 0 && json.Unmarshal(evt.Data, &payload) == nil && payload.FromPath != "" && payload.ToPath != "" {
			if payload.Kind == "folder" {
				return m.store.RewriteRelPathSubtree(ctx, spaceID, "vfs", payload.FromPath, payload.ToPath)
			}
			return m.store.RewriteRelPath(ctx, spaceID, "vfs", evt.SubjectURI, payload.FromPath, payload.ToPath)
		}
	}
	return nil
}
