package meetings

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Compile-time assertions proving mod-meetings implements the FDBase Extension Architecture v1.0
// Extension, SourceExtension, and EventHandler contracts cleanly with zero microkernel backdoors.
var (
	_ extsdk.Extension       = (*Module)(nil)
	_ extsdk.SourceExtension = (*Module)(nil)
	_ extsdk.EventHandler    = (*Module)(nil)
)

// Module is the official Tier B in-process FDBase extension wrapper for mod-meetings.
type Module struct {
	pool    *pgxpool.Pool
	bus     drivers.EventBus
	service *Service

	mu      sync.RWMutex
	started bool
	subs    []drivers.Subscription
}

// NewModule constructs the official mod-meetings Extension instance ready for ext/registry.Registry.
func NewModule(pool *pgxpool.Pool, bus drivers.EventBus, opts ...ServiceOption) *Module {
	return &Module{
		pool:    pool,
		bus:     bus,
		service: NewService(pool, bus, opts...),
	}
}

// Service returns the underlying meetings & Audio Ingest service for HTTP route mounting.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest declares the canonical fdbase-extension.json v1.0 manifest for mod-meetings.
func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Meetings & Audio Ingest",
			"zh-CN": "会议共写与多设备音频采集",
		},
		Description: map[string]string{
			"en":    "FDBase Audio & Context Ingest, personal-space isolation, BIPA/GDPR/PIPL compliance (consent receipt, zero cross-meeting voiceprints, burn_24h/burn_7d raw purge), Granola-style black/gray co-writing, and cross-meeting action Recipes.",
			"zh-CN": "FDBase 多设备音频与上下文采集、随身设备个人空间默认隔离、法律合规三件套（告知存证/禁跨会声纹库/阅后即焚）、Granola 式黑灰共写与跨会 Recipes 抽待办。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation:   extsdk.IsolationModuleNamespace,
			MigrationsDir: "./migrations",
		},
		Contributes: extsdk.Contributes{
			Sources: []extsdk.SourceContribution{
				{
					Provider:            SourceProvider,
					Kinds:               []string{SourceKind},
					SupportsIncremental: true,
				},
			},
			Operators: []extsdk.OperatorContribution{
				{
					ID:          "audio_context_ingest",
					InputKinds:  []string{"srt", "vtt", "json", "markdown"},
					OutputKinds: []string{"meeting_markdown"},
					Async:       false,
				},
			},
			App: &extsdk.AppContribution{
				BasePath: "/api/v1/meetings",
			},
			UI: &extsdk.UIContributions{
				Nav: []extsdk.UINavContribution{
					{
						ID:   "meetings",
						Path: "/meetings",
						Label: map[string]string{
							"en":    "Meetings",
							"zh-CN": "会议中心",
						},
						Icon:  "mic",
						Order: 45,
					},
				},
				Panels: []extsdk.UIPanelContribution{
					{
						ID:         "meeting-cowrite",
						URIPattern: "fdb://*/ext:meetings/meeting/*",
						Entry:      "./dist/meeting-panel.js",
						Title: map[string]string{
							"en":    "Meeting Co-Write",
							"zh-CN": "会议共写面板",
						},
					},
				},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				extsdk.EventSpaceDeleted,
			},
			Emits: []string{
				extsdk.EventKBSourceIndexed,
				"ext.meetings.ingested",
				"ext.meetings.enhanced",
				"ext.meetings.raw_purged",
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes: []string{
				"space:read",
				"kb:write_own_provider",
			},
		},
	}
}

// Init runs idempotent module-namespaced PostgreSQL migrations (`module_slug='meetings'`).
func (m *Module) Init(ctx context.Context, _ map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: meetings module is nil", ErrInvalidInput)
	}
	if m.pool != nil {
		if err := Migrate(ctx, m.pool); err != nil {
			return err
		}
	}
	return nil
}

// Start subscribes to declared CloudEvents on drivers.EventBus.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return fmt.Errorf("%w: meetings module is nil", ErrInvalidInput)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.started {
		return nil
	}

	if m.bus != nil {
		patterns := m.Manifest().Events.Subscribes
		subs := make([]drivers.Subscription, 0, len(patterns))
		for _, pattern := range patterns {
			sub, err := m.bus.Subscribe(pattern, func(ctx context.Context, evt drivers.Event) {
				t := evt.Time
				domainEvt := &extsdk.DomainEvent{
					SpecVersion:     evt.SpecVersion,
					ID:              evt.ID,
					Type:            evt.Type,
					Source:          evt.Source,
					DataContentType: "application/json",
					OrgID:           evt.OrgID,
					SpaceID:         evt.SpaceID,
					SubjectURI:      evt.SubjectURI,
					Subject:         evt.SubjectURI,
					OccurredAt:      evt.Time,
					Time:            &t,
					Data:            evt.Data,
				}
				_ = m.OnEvent(ctx, domainEvt)
			})
			if err != nil {
				for _, existing := range subs {
					existing.Unsubscribe()
				}
				return fmt.Errorf("meetings: subscribe event %q: %w", pattern, err)
			}
			subs = append(subs, sub)
		}
		m.subs = subs
	}

	m.started = true
	return nil
}

// Stop unsubscribes all EventBus listeners cleanly.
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
		sub.Unsubscribe()
	}
	return nil
}

// Health reports the live health status of mod-meetings for ext/registry probing.
func (m *Module) Health(ctx context.Context) extsdk.HealthStatus {
	now := time.Now().UTC()
	if m == nil {
		return extsdk.HealthStatus{
			Healthy:   false,
			State:     "unhealthy",
			Message:   "module is nil",
			CheckedAt: now,
		}
	}

	m.mu.RLock()
	started := m.started
	m.mu.RUnlock()

	if m.pool != nil {
		if err := m.pool.Ping(ctx); err != nil {
			return extsdk.HealthStatus{
				Healthy:   false,
				State:     "unhealthy",
				Message:   fmt.Sprintf("postgres ping failed: %v", err),
				CheckedAt: now,
			}
		}
	}

	state := "ready"
	if !started {
		state = "stopped"
	}
	return extsdk.HealthStatus{
		Healthy:   true,
		State:     state,
		CheckedAt: now,
		Details: map[string]string{
			"module_slug":     ModuleSlug,
			"source_provider": SourceProvider,
			"isolation":       string(extsdk.IsolationModuleNamespace),
		},
	}
}

// OnEvent implements extsdk.EventHandler for CloudEvents v1.0 delivery.
func (m *Module) OnEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if m == nil || m.service == nil {
		return nil
	}
	return m.service.HandleDomainEvent(ctx, evt)
}

// Sync implements extsdk.SourceExtension, exporting meetings in a space as canonical SourceDocuments.
func (m *Module) Sync(ctx context.Context, req extsdk.SourceSyncRequest) (*extsdk.SourceSyncResult, error) {
	if m == nil || m.pool == nil || m.service == nil {
		return &extsdk.SourceSyncResult{Documents: []extsdk.SourceDocument{}}, nil
	}
	var spaceID string
	if err := m.pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = $1 LIMIT 1`, req.SpaceSlug).Scan(&spaceID); err != nil {
		return &extsdk.SourceSyncResult{Documents: []extsdk.SourceDocument{}}, nil
	}
	limit := req.Limit
	if limit <= 0 {
		limit = 50
	}
	list, err := m.service.ListMeetings(ctx, spaceID, limit, 0)
	if err != nil {
		return nil, err
	}

	docs := make([]extsdk.SourceDocument, 0, len(list))
	for _, mtg := range list {
		content := mtg.EnhancedMD
		if content == "" {
			content = mtg.UserNotesMD
		}
		if content == "" {
			content = mtg.TranscriptMD
		}
		docs = append(docs, extsdk.SourceDocument{
			SourceURI: mtg.SourceURI,
			Provider:  SourceProvider,
			Kind:      SourceKind,
			Rev:       mtg.UpdatedAt.UTC().Format(time.RFC3339Nano),
			Title:     mtg.Title,
			Chunks: []extsdk.SourceChunk{
				{
					ChunkIndex:  0,
					HeadingPath: mtg.Title,
					Content:     content,
					AnchorMeta: map[string]any{
						"meeting_id": mtg.ID,
						"t":          "00:00:00",
					},
				},
			},
			UpdatedAt: mtg.UpdatedAt,
		})
	}

	return &extsdk.SourceSyncResult{
		Documents: docs,
	}, nil
}
