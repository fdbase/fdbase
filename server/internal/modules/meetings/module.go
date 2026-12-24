package meetings

import (
	"context"
	"fmt"
	"strings"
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
	pool          *pgxpool.Pool
	migrationPool *pgxpool.Pool
	bus           drivers.EventBus
	service       *Service

	mu      sync.RWMutex
	started bool
	subs    []drivers.Subscription
}

// SetMigrationPool configures the Direct() PostgreSQL pool used by Init() for DDL migrations.
func (m *Module) SetMigrationPool(directPool *pgxpool.Pool) {
	if m != nil {
		m.migrationPool = directPool
	}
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
// Manifest returns the authoritative v1 extension manifest for mod-meetings.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-meetings.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides, "cap.meetings")
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "2.0.0",
		Name: map[string]string{
			"en":    "AI Meetings Center",
			"zh-CN": "AI 会议中心与音视频采集",
		},
		Description: map[string]string{
			"en":    "FDBase AI Meetings Center: compliant audio/video recording & transcription, multi-format attachment parsing, dual-ink co-writing, scene templates, intelligent chapters, speaker analytics, and cross-meeting action Recipes.",
			"zh-CN": "FDBase AI 会议中心：多设备音视频采集转写、合规三件套（告知存证/禁跨会声纹库/阅后即焚）、黑灰双墨共写、多场景智能纪要与章节、多格式附件融合与跨会 Recipes 抽待办。",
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
					InputKinds:  []string{"srt", "vtt", "json", "markdown", "wav", "mp3", "webm", "docx", "pdf"},
					OutputKinds: []string{"meeting_markdown"},
					Async:       true,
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
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: meetings module is nil", ErrInvalidInput)
	}
	if skip, _ := cfg["skip_migrate"].(bool); skip {
		return nil
	}
	migPool := m.migrationPool
	if migPool == nil {
		if p, ok := cfg["direct_pool"].(*pgxpool.Pool); ok && p != nil {
			migPool = p
		}
	}
	if migPool == nil {
		migPool = m.pool
	}
	if migPool != nil {
		if err := Migrate(ctx, migPool); err != nil {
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

// Sync implements extsdk.SourceExtension, exporting meetings in a space as canonical SourceDocuments
// with both summary and millisecond-anchored transcript chunks.
func (m *Module) Sync(ctx context.Context, req extsdk.SourceSyncRequest) (*extsdk.SourceSyncResult, error) {
	if m == nil || m.service == nil || m.pool == nil {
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
		chunks := make([]extsdk.SourceChunk, 0, 2+len(mtg.Chapters))
		summaryContent := strings.TrimSpace(mtg.EnhancedMD)
		if summaryContent == "" {
			summaryContent = strings.TrimSpace(mtg.UserNotesMD)
		}
		if summaryContent != "" {
			chunks = append(chunks, extsdk.SourceChunk{
				ChunkIndex:  len(chunks),
				HeadingPath: mtg.Title + " / Notes & Summary",
				Content:     summaryContent,
				AnchorMeta: map[string]any{
					"meeting_id": mtg.ID,
					"t":          "00:00:00",
					"start_ms":   int64(0),
				},
			})
		}
		if mtg.RawPurgedAt == nil && len(mtg.Segments) > 0 {
			var cur strings.Builder
			var startMS int64 = -1
			var startTS string
			for _, seg := range mtg.Segments {
				line := formatSegmentLine(seg)
				if cur.Len() > 0 && cur.Len()+len(line) > 1200 {
					chunks = append(chunks, extsdk.SourceChunk{
						ChunkIndex:  len(chunks),
						HeadingPath: fmt.Sprintf("%s / Transcript [%s]", mtg.Title, startTS),
						Content:     cur.String(),
						AnchorMeta: map[string]any{
							"meeting_id": mtg.ID,
							"t":          startTS,
							"start_ms":   startMS,
						},
					})
					cur.Reset()
					startMS = -1
					startTS = ""
				}
				if startMS < 0 {
					startMS = seg.StartMS
					startTS = seg.Timestamp
				}
				if cur.Len() > 0 {
					cur.WriteByte('\n')
				}
				cur.WriteString(line)
			}
			if cur.Len() > 0 {
				chunks = append(chunks, extsdk.SourceChunk{
					ChunkIndex:  len(chunks),
					HeadingPath: fmt.Sprintf("%s / Transcript [%s]", mtg.Title, startTS),
					Content:     cur.String(),
					AnchorMeta: map[string]any{
						"meeting_id": mtg.ID,
						"t":          startTS,
						"start_ms":   startMS,
					},
				})
			}
		}
		if len(chunks) == 0 {
			chunks = append(chunks, extsdk.SourceChunk{
				ChunkIndex:  0,
				HeadingPath: mtg.Title,
				Content:     mtg.TranscriptMD,
				AnchorMeta: map[string]any{
					"meeting_id": mtg.ID,
					"t":          "00:00:00",
					"start_ms":   int64(0),
				},
			})
		}

		docs = append(docs, extsdk.SourceDocument{
			SourceURI: mtg.SourceURI,
			Provider:  SourceProvider,
			Kind:      SourceKind,
			Rev:       mtg.UpdatedAt.UTC().Format(time.RFC3339Nano),
			Title:     mtg.Title,
			Chunks:    chunks,
			UpdatedAt: mtg.UpdatedAt,
		})
	}

	return &extsdk.SourceSyncResult{
		Documents: docs,
	}, nil
}
