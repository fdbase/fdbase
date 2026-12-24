package agentrooms

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Compile-time assertion proving mod-agent-rooms implements FDBase Extension Architecture v1.0.
var _ extsdk.Extension = (*Module)(nil)

// ServiceOption customizes the mod-agent-rooms Service.
type ServiceOption func(*Service)

// WithTurnExecutor injects a custom TurnExecutor (default: DeterministicTurnExecutor).
func WithTurnExecutor(exec TurnExecutor) ServiceOption {
	return func(s *Service) {
		if exec != nil {
			s.executor = exec
		}
	}
}

// WithConversationBridge injects a custom ConversationBridge (default: PGConversationBridge).
func WithConversationBridge(bridge ConversationBridge) ServiceOption {
	return func(s *Service) {
		if bridge != nil {
			s.bridge = bridge
			s.customBridge = true
		}
	}
}

// WithConversationRoomBridge injects the Layer 2 ConversationRoomBridge SPI implemented by
// ext-conversations so mod-agent-rooms performs zero direct SQL against conversations* tables.
func WithConversationRoomBridge(spi contracts.ConversationRoomBridge) ServiceOption {
	return func(s *Service) {
		s.roomBridge = spi
	}
}

// WithMessageObserver registers a MessageObserver callback invoked whenever the bridge appends a message
// (e.g. publishing conversations.EventMessageCreated to the live SSE Hub).
func WithMessageObserver(fn MessageObserver) ServiceOption {
	return func(s *Service) {
		if fn != nil {
			s.messageObserver = fn
		}
	}
}

// WithEventBus attaches the CloudEvents EventBus for emitting room events.
func WithEventBus(bus drivers.EventBus) ServiceOption {
	return func(s *Service) {
		s.bus = bus
	}
}

// WithMaxImportBytes overrides the default 20 MiB single-import ceiling.
func WithMaxImportBytes(limit int64) ServiceOption {
	return func(s *Service) {
		if limit > 0 {
			s.maxImportBytes = limit
		}
	}
}

// Service is the cohesive entry point for mod-agent-rooms:
//   - agent_profiles CRUD & local_only external-agent blocking
//   - 6-mode multi-agent room orchestrator + Kill Switch
//   - omnichannel chat history streaming import + message-to-KB promotion
type Service struct {
	pool            *pgxpool.Pool
	bus             drivers.EventBus
	pgBridge        *PGConversationBridge
	bridge          ConversationBridge
	customBridge    bool
	messageObserver MessageObserver
	executor        TurnExecutor
	orchestrator    *Orchestrator
	maxImportBytes  int64

	roomMu     sync.RWMutex
	roomBridge contracts.ConversationRoomBridge

	kbMu      sync.RWMutex
	kbIndexer KBChunkIndexer
	kbIdxSet  bool
}

// SetConversationRoomBridge attaches (or detaches when nil) the Layer 2 ConversationRoomBridge SPI.
func (s *Service) SetConversationRoomBridge(spi contracts.ConversationRoomBridge) {
	if s == nil {
		return
	}
	s.roomMu.Lock()
	s.roomBridge = spi
	pgb := s.pgBridge
	s.roomMu.Unlock()
	if pgb != nil {
		pgb.SetRoomBridge(spi)
	}
}

// HasConversationRoomBridge reports whether a non-nil ConversationRoomBridge SPI is attached.
func (s *Service) HasConversationRoomBridge() bool {
	return s.resolveRoomBridge() != nil
}

func (s *Service) resolveRoomBridge() contracts.ConversationRoomBridge {
	if s == nil {
		return nil
	}
	s.roomMu.RLock()
	spi := s.roomBridge
	s.roomMu.RUnlock()
	return spi
}

// SetKBChunkIndexer attaches (or detaches when nil) an explicit KBChunkIndexer for promoted messages.
func (s *Service) SetKBChunkIndexer(idx KBChunkIndexer) {
	if s == nil {
		return
	}
	s.kbMu.Lock()
	s.kbIndexer = idx
	s.kbIdxSet = true
	s.kbMu.Unlock()
}

// SetChunkIndex attaches (or detaches when nil) an optional contracts.ChunkIndexStore for promoted messages.
func (s *Service) SetChunkIndex(store contracts.ChunkIndexStore) {
	if store == nil {
		s.SetKBChunkIndexer(nil)
		return
	}
	s.SetKBChunkIndexer(NewChunkStoreIndexer(store))
}

func (s *Service) resolveKBIndexer() KBChunkIndexer {
	if s == nil {
		return NewChunkStoreIndexer(nil)
	}
	s.kbMu.RLock()
	idx := s.kbIndexer
	set := s.kbIdxSet
	s.kbMu.RUnlock()
	if set {
		if idx == nil {
			return NewChunkStoreIndexer(nil)
		}
		return idx
	}
	return NewPGKBIndexer(s.pool)
}

// NewService constructs a mod-agent-rooms Service.
func NewService(pool *pgxpool.Pool, opts ...ServiceOption) *Service {
	pgb := NewPGConversationBridge(nil)
	s := &Service{
		pool:           pool,
		pgBridge:       pgb,
		executor:       DeterministicTurnExecutor{},
		maxImportBytes: DefaultMaxImportBytes,
	}
	if pool != nil {
		s.bridge = pgb
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	if s.roomBridge != nil {
		pgb.SetRoomBridge(s.roomBridge)
		if !s.customBridge && s.bridge == nil {
			s.bridge = pgb
		}
	}
	if s.messageObserver != nil && s.bridge != nil {
		if observable, ok := s.bridge.(interface{ OnMessageAppended(MessageObserver) }); ok {
			observable.OnMessageAppended(s.messageObserver)
		}
	}
	s.orchestrator = NewOrchestrator(s.bridge, s.executor)
	return s
}

// Orchestrator returns the underlying multi-agent room orchestrator.
func (s *Service) Orchestrator() *Orchestrator {
	if s == nil {
		return nil
	}
	return s.orchestrator
}

// RunRoomTurn resolves missing room metadata (space model_policy, room mode/policy, active agent profiles)
// through the Layer 2 ConversationRoomBridge SPI when available, then executes the orchestrated room turn.
func (s *Service) RunRoomTurn(ctx context.Context, in RoomTurnInput) (RoomTurnResult, error) {
	if s == nil || s.orchestrator == nil {
		return RoomTurnResult{}, fmt.Errorf("%w: service not initialized", ErrInvalidInput)
	}

	if roomSPI := s.resolveRoomBridge(); roomSPI != nil && strings.TrimSpace(in.ConversationID) != "" {
		if _, err := uuid.Parse(strings.TrimSpace(in.ConversationID)); err == nil {
			meta, found, err := roomSPI.LookupRoomConversationMeta(ctx, in.ConversationID)
			if err != nil {
				return RoomTurnResult{}, mapRoomBridgeError(err)
			}
			if found {
				if in.OrgID == "" {
					in.OrgID = meta.OrgID
				}
				if in.SpaceID == "" {
					in.SpaceID = meta.SpaceID
				}
				if in.SpaceModelPolicy == "" {
					in.SpaceModelPolicy = meta.SpaceModelPolicy
				}
				if in.Mode == "" && meta.Mode != "" {
					in.Mode = meta.Mode
				}
				if in.Policy == (RoomPolicy{}) && len(meta.Policy) > 0 {
					var parsed RoomPolicy
					if json.Unmarshal(meta.Policy, &parsed) == nil {
						in.Policy = parsed
					}
				}
				if len(in.Agents) == 0 && s.pool != nil {
					listFilter := ListProfilesFilter{
						OrgID:          meta.OrgID,
						SpaceID:        meta.SpaceID,
						IncludeOrgWide: true,
						Status:         ProfileStatusActive,
					}
					if strings.EqualFold(strings.TrimSpace(in.SpaceModelPolicy), SpaceModelPolicyLocalOnly) {
						listFilter.Kind = AgentKindInternal
					}
					profiles, listErr := s.ListProfiles(ctx, listFilter)
					if listErr == nil {
						in.Agents = profiles
					}
				}
			}
		}
	}

	return s.orchestrator.RunRoomTurn(ctx, in)
}

func mapRoomBridgeError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, contracts.ErrRoomConversationNotFound):
		return fmt.Errorf("%w: %v", ErrNotFound, err)
	case errors.Is(err, contracts.ErrRoomConversationInvalid):
		return fmt.Errorf("%w: %v", ErrInvalidInput, err)
	case errors.Is(err, contracts.ErrRoomConversationConflict):
		return fmt.Errorf("%w: %v", ErrConflict, err)
	default:
		return mapPGError(err)
	}
}

// StopRoom triggers the one-click Kill Switch for roomID (<= 3s).
func (s *Service) StopRoom(roomID string) StopRoomResult {
	if s == nil || s.orchestrator == nil {
		return StopRoomResult{RoomID: roomID, AllStopped: true}
	}
	return s.orchestrator.StopRoom(roomID)
}

// Module is the official Tier B in-process FDBase extension wrapper for mod-agent-rooms.
type Module struct {
	pool          *pgxpool.Pool
	migrationPool *pgxpool.Pool
	service       *Service

	mu      sync.RWMutex
	started bool
}

// SetMigrationPool configures the Direct() PostgreSQL pool used by Init() for DDL migrations.
func (m *Module) SetMigrationPool(directPool *pgxpool.Pool) {
	if m != nil {
		m.migrationPool = directPool
	}
}

// NewModule constructs the official mod-agent-rooms Extension ready for internal/ext/registry.Registry.
func NewModule(pool *pgxpool.Pool, opts ...ServiceOption) *Module {
	return &Module{
		pool:    pool,
		service: NewService(pool, opts...),
	}
}

// Service returns the underlying agent-rooms Service for HTTP route mounting.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest declares the canonical fdbase-extension.json v1.0 manifest for mod-agent-rooms.
// Manifest returns the authoritative v1 extension manifest for mod-agent-rooms.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-agent-rooms.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides, "cap.agentrooms")
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Agent Rooms & Omnichannel Inbox",
			"zh-CN": "多 AI 群聊编排与全渠道收件箱",
		},
		Description: map[string]string{
			"en":    "Reusable agent_profiles roster, 6-mode multi-agent room orchestrator with loop/budget circuit breakers & <=3s Kill Switch, omnichannel chat export importer, and message-to-KB promotion.",
			"zh-CN": "复用微核统一会话的多 AI 群聊六模式编排引擎、回路/预算熔断与一键急停、全渠道历史导出安全流式导入及消息提升进知识库。",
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
			App: &extsdk.AppContribution{
				BasePath: "/api/v1/agent-profiles",
			},
			UI: &extsdk.UIContributions{
				Nav: []extsdk.UINavContribution{
					{
						ID:   "agent-rooms",
						Path: "/hub",
						Label: map[string]string{
							"en":    "Agent Rooms",
							"zh-CN": "AI 群聊",
						},
						Icon:  "messages-square",
						Order: 15,
					},
				},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{},
			Emits: []string{
				"ext.agent-rooms.turn.completed",
				"ext.agent-rooms.room.stopped",
				"ext.agent-rooms.history.imported",
				"ext.agent-rooms.message.promoted",
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes: []string{
				"space:read",
				"conv:write",
				"kb:write_own_provider",
			},
		},
	}
}

// Init idempotently runs mod-agent-rooms PostgreSQL migrations (1 table: agent_profiles).
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: agent-rooms module is nil", ErrInvalidInput)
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

// Start marks the module active.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return fmt.Errorf("%w: agent-rooms module is nil", ErrInvalidInput)
	}
	m.mu.Lock()
	m.started = true
	m.mu.Unlock()
	return nil
}

// Stop halts all active multi-agent room executions via Kill Switch and marks the module stopped.
func (m *Module) Stop(_ context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	m.started = false
	m.mu.Unlock()

	if m.service != nil && m.service.orchestrator != nil {
		m.service.orchestrator.StopAllRooms()
	}
	return nil
}

// Health reports live health status of mod-agent-rooms for ext/registry probing.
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
			"module_slug": ModuleSlug,
			"isolation":   string(extsdk.IsolationModuleNamespace),
		},
	}
}
