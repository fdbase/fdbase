package synergy

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	// ErrHostScopeRequired is returned when attempting to mount synergy.Router onto a non-host plugin scope.
	ErrHostScopeRequired = errors.New("synergy: router must be mounted on Cordis host RootScope")
	// ErrScopeMismatch is returned when an approval event fails strict (Kind, OrgID, SpaceID, ConvID) ownership verification.
	ErrScopeMismatch = errors.New("synergy: approval event scope verification failed")
	// ErrReservedRoutePattern is returned when RegisterRoute attempts to register host-reserved patterns
	// (approval.*, core.*, *); scoped approval forwarding must use RegisterApprovalHandler.
	ErrReservedRoutePattern = errors.New("synergy: host-reserved pattern requires RegisterApprovalHandler")
)

// ApprovalScope identifies the verified least-privilege scope of an approval CloudEvent.
type ApprovalScope struct {
	Kind           string
	OrgID          string
	SpaceID        string
	ConversationID string
}

// ApprovalScopeVerifier verifies that an approval event's (Kind, OrgID, SpaceID, ConversationID)
// ownership tuple is genuine (e.g., conversationID belongs to orgID & spaceID).
type ApprovalScopeVerifier func(ctx context.Context, scope ApprovalScope) error

// ApprovalScopeFilter restricts which approval events a trusted host handler is permitted to receive.
// Empty OrgID/SpaceID/ConversationID matches any verified non-empty value; non-empty fields require exact match.
// AllowedKinds (if non-empty) restricts forwarding to the declared approval kinds only (least privilege).
type ApprovalScopeFilter struct {
	AllowedKinds   []string
	OrgID          string
	SpaceID        string
	ConversationID string
}

func (f ApprovalScopeFilter) matches(scope ApprovalScope) bool {
	if f.OrgID != "" && f.OrgID != scope.OrgID {
		return false
	}
	if f.SpaceID != "" && f.SpaceID != scope.SpaceID {
		return false
	}
	if f.ConversationID != "" && f.ConversationID != scope.ConversationID {
		return false
	}
	if len(f.AllowedKinds) > 0 {
		matched := false
		for _, k := range f.AllowedKinds {
			if k == scope.Kind {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

// ScopedApprovalEvent is the least-privilege projection delivered to trusted approval card handlers
// after strict (Kind, OrgID, SpaceID, ConversationID) verification.
type ScopedApprovalEvent struct {
	EventID    string
	EventType  string // extsdk.EventApprovalCreated | extsdk.EventApprovalDecided
	EventDepth int
	Scope      ApprovalScope
	ApprovalID string
	RunID      string
	Status     string
	Decision   string
	Created    *extsdk.ApprovalCreatedPayload
	Decided    *extsdk.ApprovalDecidedPayload
}

// ApprovalEventHandler handles a verified ScopedApprovalEvent (e.g. SYN-3 inline Thread approval cards).
type ApprovalEventHandler func(ctx context.Context, evt ScopedApprovalEvent) error

// RouterConfig configures the host-scoped synergy event router & storm breaker.
type RouterConfig struct {
	// MaxDepth is the exclusive storm-breaker ceiling (events with depth >= MaxDepth are hard-halted).
	// Defaults to extsdk.MaxEventDepth (3).
	MaxDepth int

	// MaxPayloadBytes is the strict exclusive payload byte ceiling (must be < MaxPayloadBytes).
	// Defaults to extsdk.MaxEventDataBytes (7500).
	MaxPayloadBytes int

	// VerifyApprovalScope optionally verifies (Kind, OrgID, SpaceID, ConversationID) ownership
	// before forwarding approval.created / approval.decided events.
	VerifyApprovalScope ApprovalScopeVerifier
}

// RouterMetrics exposes lock-free observability counters for the synergy router.
type RouterMetrics struct {
	EventsProcessed      uint64
	EventsRouted         uint64
	ApprovalForwarded    uint64
	ApprovalDroppedScope uint64
	StormTripped         uint64
	PayloadRejected      uint64
	HandlerErrors        uint64
}

type namedRoute struct {
	id      uint64
	name    string
	pattern string
	handler extsdk.EventHandlerFunc
}

type namedApprovalHandler struct {
	id      uint64
	name    string
	filter  ApprovalScopeFilter
	handler ApprovalEventHandler
}

// Router is the host-scoped L2 cross-brick synergy event router and storm breaker.
// Mounted strictly on Container.RootScope().OnEvent so ext/runtime/events.go keeps its
// absolute ban on third-party plugin subscriptions to approval.* / core.* / *.
//
// Invariants enforced on every event:
//  1. CloudEvents v1.0 validity & strict payload size < 7,500 bytes.
//  2. Recursive storm-breaker hard circuit break at event_depth >= 3 (MaxDepth).
//  3. Approval events (approval.created / approval.decided) undergo strict
//     (Kind, OrgID, SpaceID, ConversationID) ownership & consistency checks before
//     least-privilege forwarding; kb:doc_publish state transitions are NEVER executed here.
type Router struct {
	maxDepth        int
	maxPayloadBytes int
	verifyApproval  ApprovalScopeVerifier

	mu               sync.RWMutex
	nextID           uint64
	routes           []namedRoute
	approvalHandlers []namedApprovalHandler

	eventsProcessed      atomic.Uint64
	eventsRouted         atomic.Uint64
	approvalForwarded    atomic.Uint64
	approvalDroppedScope atomic.Uint64
	stormTripped         atomic.Uint64
	payloadRejected      atomic.Uint64
	handlerErrors        atomic.Uint64
}

// NewRouter constructs a host-scoped synergy Router with safe defaults (MaxDepth=3, MaxPayloadBytes=7500).
func NewRouter(cfg RouterConfig) *Router {
	maxDepth := cfg.MaxDepth
	if maxDepth <= 0 {
		maxDepth = extsdk.MaxEventDepth
	}
	maxPayload := cfg.MaxPayloadBytes
	if maxPayload <= 0 || maxPayload > extsdk.MaxEventDataBytes {
		maxPayload = extsdk.MaxEventDataBytes
	}
	return &Router{
		maxDepth:        maxDepth,
		maxPayloadBytes: maxPayload,
		verifyApproval:  cfg.VerifyApprovalScope,
	}
}

// MaxDepth returns the configured recursive storm-breaker ceiling.
func (r *Router) MaxDepth() int { return r.maxDepth }

// MaxPayloadBytes returns the strict exclusive payload byte ceiling (< MaxPayloadBytes).
func (r *Router) MaxPayloadBytes() int { return r.maxPayloadBytes }

// Metrics returns a point-in-time snapshot of router counters.
func (r *Router) Metrics() RouterMetrics {
	return RouterMetrics{
		EventsProcessed:      r.eventsProcessed.Load(),
		EventsRouted:         r.eventsRouted.Load(),
		ApprovalForwarded:    r.approvalForwarded.Load(),
		ApprovalDroppedScope: r.approvalDroppedScope.Load(),
		StormTripped:         r.stormTripped.Load(),
		PayloadRejected:      r.payloadRejected.Load(),
		HandlerErrors:        r.handlerErrors.Load(),
	}
}

// NextEventDepth computes the next recursive event_depth for a derived event emitted while
// handling parent, failing fast with extsdk.ErrEventDepthExceeded if the next hop would trip
// the storm breaker.
func (r *Router) NextEventDepth(parent *extsdk.DomainEvent) (int, error) {
	next := extsdk.ExtractEventDepth(parent) + 1
	if next >= r.maxDepth {
		return next, fmt.Errorf("%w: next depth %d >= max %d", extsdk.ErrEventDepthExceeded, next, r.maxDepth)
	}
	return next, nil
}

// RegisterRoute registers a trusted synergy handler for a non-reserved event pattern
// (such as one of the 16 standard synergy events or a prefix like "kb.doc.*").
// Host-reserved patterns ("*", "core.*", "approval.*") are rejected; use RegisterApprovalHandler
// for scoped approval forwarding.
func (r *Router) RegisterRoute(name, pattern string, fn extsdk.EventHandlerFunc) (extsdk.Disposer, error) {
	if r == nil {
		return nil, errors.New("synergy: router is nil")
	}
	pattern = strings.TrimSpace(pattern)
	if pattern == "" || fn == nil {
		return nil, errors.New("synergy: route pattern and handler are required")
	}
	if extruntime.IsReservedEventPattern(pattern) {
		return nil, fmt.Errorf("%w: pattern %q", ErrReservedRoutePattern, pattern)
	}

	r.mu.Lock()
	r.nextID++
	id := r.nextID
	r.routes = append(r.routes, namedRoute{
		id:      id,
		name:    strings.TrimSpace(name),
		pattern: pattern,
		handler: fn,
	})
	r.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			r.mu.Lock()
			for i := range r.routes {
				if r.routes[i].id == id {
					r.routes = append(r.routes[:i], r.routes[i+1:]...)
					break
				}
			}
			r.mu.Unlock()
		})
	}, nil
}

// RegisterApprovalHandler registers a least-privilege host handler for verified
// (Kind, OrgID, SpaceID, ConversationID) approval.created / approval.decided events.
func (r *Router) RegisterApprovalHandler(name string, filter ApprovalScopeFilter, fn ApprovalEventHandler) (extsdk.Disposer, error) {
	if r == nil {
		return nil, errors.New("synergy: router is nil")
	}
	if fn == nil {
		return nil, errors.New("synergy: approval handler is required")
	}

	r.mu.Lock()
	r.nextID++
	id := r.nextID
	r.approvalHandlers = append(r.approvalHandlers, namedApprovalHandler{
		id:      id,
		name:    strings.TrimSpace(name),
		filter:  filter,
		handler: fn,
	})
	r.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			r.mu.Lock()
			for i := range r.approvalHandlers {
				if r.approvalHandlers[i].id == id {
					r.approvalHandlers = append(r.approvalHandlers[:i], r.approvalHandlers[i+1:]...)
					break
				}
			}
			r.mu.Unlock()
		})
	}, nil
}

// MountOnHost attaches the synergy Router exclusively to a Cordis Host RootScope
// (Level == ScopeLevelHost and PluginSlug == ""). Non-host plugin scopes are rejected
// with ErrHostScopeRequired so plugin isolation on approval.* is never relaxed.
func (r *Router) MountOnHost(rootScope *extruntime.Scope) (extsdk.Disposer, error) {
	if r == nil {
		return nil, errors.New("synergy: router is nil")
	}
	if rootScope == nil || rootScope.Level() != extsdk.ScopeLevelHost || rootScope.PluginSlug() != "" {
		return nil, ErrHostScopeRequired
	}

	patterns := make([]string, 0, 2+len(extsdk.SynergyEventTypes()))
	patterns = append(patterns, extsdk.EventApprovalCreated, extsdk.EventApprovalDecided)
	patterns = append(patterns, extsdk.SynergyEventTypes()...)

	disposers := make([]extsdk.Disposer, 0, len(patterns))
	for _, pat := range patterns {
		disp, err := rootScope.OnEventE(pat, r.HandleEvent)
		if err != nil {
			for i := len(disposers) - 1; i >= 0; i-- {
				disposers[i]()
			}
			return nil, fmt.Errorf("synergy: mount host event %q: %w", pat, err)
		}
		if disp != nil {
			disposers = append(disposers, disp)
		}
	}

	var once sync.Once
	return func() {
		once.Do(func() {
			for i := len(disposers) - 1; i >= 0; i-- {
				disposers[i]()
			}
		})
	}, nil
}

// HandleEvent enforces payload size (< 7,500 B), storm-breaker depth (< 3), and strict
// approval scope isolation before dispatching evt to matching handlers.
func (r *Router) HandleEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if r == nil || evt == nil {
		return nil
	}
	r.eventsProcessed.Add(1)

	if len(evt.Data) >= r.maxPayloadBytes {
		r.payloadRejected.Add(1)
		return fmt.Errorf("%w: %d bytes (limit < %d)", extsdk.ErrEventPayloadTooLarge, len(evt.Data), r.maxPayloadBytes)
	}
	if err := evt.Validate(); err != nil {
		if errors.Is(err, extsdk.ErrEventPayloadTooLarge) {
			r.payloadRejected.Add(1)
		}
		return err
	}

	depth := extsdk.ExtractEventDepth(evt)
	if depth >= r.maxDepth {
		r.stormTripped.Add(1)
		return fmt.Errorf("%w: event %q (%s) depth=%d >= max=%d", extsdk.ErrEventDepthExceeded, evt.ID, evt.Type, depth, r.maxDepth)
	}

	if evt.Type == extsdk.EventApprovalCreated || evt.Type == extsdk.EventApprovalDecided {
		return r.handleApprovalEvent(ctx, evt, depth)
	}

	r.mu.RLock()
	routes := make([]namedRoute, len(r.routes))
	copy(routes, r.routes)
	r.mu.RUnlock()

	var errs []error
	for _, rt := range routes {
		if !extsdk.MatchEventPattern(rt.pattern, evt.Type) {
			continue
		}
		r.eventsRouted.Add(1)
		if err := invokeSynergyHandlerSafe(ctx, rt.name, rt.handler, evt); err != nil {
			r.handlerErrors.Add(1)
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (r *Router) handleApprovalEvent(ctx context.Context, evt *extsdk.DomainEvent, depth int) error {
	scoped, ok, err := buildScopedApprovalEvent(evt, depth)
	if err != nil {
		r.approvalDroppedScope.Add(1)
		return err
	}
	if !ok {
		// Unscoped approval (missing OrgID, SpaceID, or ConversationID): not eligible for
		// conversation-scoped card forwarding. Drop cleanly without cross-space broadcast.
		r.approvalDroppedScope.Add(1)
		return nil
	}

	if r.verifyApproval != nil {
		if err := r.verifyApproval(ctx, scoped.Scope); err != nil {
			r.approvalDroppedScope.Add(1)
			return fmt.Errorf("%w: %v", ErrScopeMismatch, err)
		}
	}

	r.mu.RLock()
	handlers := make([]namedApprovalHandler, len(r.approvalHandlers))
	copy(handlers, r.approvalHandlers)
	r.mu.RUnlock()

	var errs []error
	for _, h := range handlers {
		if !h.filter.matches(scoped.Scope) {
			continue
		}
		r.approvalForwarded.Add(1)
		if err := invokeApprovalHandlerSafe(ctx, h.name, h.handler, scoped); err != nil {
			r.handlerErrors.Add(1)
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func buildScopedApprovalEvent(evt *extsdk.DomainEvent, depth int) (ScopedApprovalEvent, bool, error) {
	out := ScopedApprovalEvent{
		EventID:    evt.ID,
		EventType:  evt.Type,
		EventDepth: depth,
	}

	var pOrg, pSpace, pConv, pKind string
	switch evt.Type {
	case extsdk.EventApprovalCreated:
		p, err := extsdk.DecodeEventData[extsdk.ApprovalCreatedPayload](evt)
		if err != nil {
			return ScopedApprovalEvent{}, false, fmt.Errorf("%w: decode approval.created: %v", ErrScopeMismatch, err)
		}
		pOrg = strings.TrimSpace(p.OrgID)
		pSpace = strings.TrimSpace(p.SpaceID)
		pConv = strings.TrimSpace(p.ConversationID)
		pKind = strings.TrimSpace(p.Kind)
		out.ApprovalID = strings.TrimSpace(p.ApprovalID)
		out.RunID = strings.TrimSpace(p.RunID)
		out.Status = strings.TrimSpace(p.Status)
		out.Created = &p
	case extsdk.EventApprovalDecided:
		p, err := extsdk.DecodeEventData[extsdk.ApprovalDecidedPayload](evt)
		if err != nil {
			return ScopedApprovalEvent{}, false, fmt.Errorf("%w: decode approval.decided: %v", ErrScopeMismatch, err)
		}
		pOrg = strings.TrimSpace(p.OrgID)
		pSpace = strings.TrimSpace(p.SpaceID)
		pConv = strings.TrimSpace(p.ConversationID)
		pKind = strings.TrimSpace(p.Kind)
		out.ApprovalID = strings.TrimSpace(p.ApprovalID)
		out.RunID = strings.TrimSpace(p.RunID)
		out.Status = strings.TrimSpace(p.Status)
		out.Decision = strings.TrimSpace(p.Decision)
		out.Decided = &p
	default:
		return ScopedApprovalEvent{}, false, nil
	}

	envOrg := strings.TrimSpace(evt.OrgID)
	envSpace := strings.TrimSpace(evt.SpaceID)

	if envOrg != "" && pOrg != "" && envOrg != pOrg {
		return ScopedApprovalEvent{}, false, fmt.Errorf("%w: envelope org_id %q != payload org_id %q", ErrScopeMismatch, envOrg, pOrg)
	}
	if envSpace != "" && pSpace != "" && envSpace != pSpace {
		return ScopedApprovalEvent{}, false, fmt.Errorf("%w: envelope space_id %q != payload space_id %q", ErrScopeMismatch, envSpace, pSpace)
	}

	orgID := envOrg
	if orgID == "" {
		orgID = pOrg
	}
	spaceID := envSpace
	if spaceID == "" {
		spaceID = pSpace
	}

	if pKind == "" || orgID == "" || spaceID == "" || pConv == "" || out.ApprovalID == "" {
		return ScopedApprovalEvent{}, false, nil
	}

	out.Scope = ApprovalScope{
		Kind:           pKind,
		OrgID:          orgID,
		SpaceID:        spaceID,
		ConversationID: pConv,
	}
	return out, true, nil
}

func invokeSynergyHandlerSafe(ctx context.Context, name string, fn extsdk.EventHandlerFunc, evt *extsdk.DomainEvent) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("synergy: route handler %q panicked: %v", name, r)
		}
	}()
	return fn(ctx, evt)
}

func invokeApprovalHandlerSafe(ctx context.Context, name string, fn ApprovalEventHandler, evt ScopedApprovalEvent) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("synergy: approval handler %q panicked: %v", name, r)
		}
	}()
	return fn(ctx, evt)
}

// MountHostRouter idempotently creates, mounts, and provides the host-scoped synergy Router on container.
// When a ThreadContextReader capability is registered in container, approval scope verification
// automatically validates that (OrgID, SpaceID, ConversationID) matches the authoritative channel audience.
func MountHostRouter(container *extruntime.Container) (*Router, error) {
	if container == nil {
		return nil, nil
	}
	if existing, ok := extruntime.LookupOne(container, CapRouter); ok && existing != nil {
		return existing, nil
	}
	router := NewRouter(RouterConfig{
		VerifyApprovalScope: func(ctx context.Context, scope ApprovalScope) error {
			reader, ok := extruntime.LookupOne(container, CapThreadContextReader)
			if !ok || reader == nil {
				return nil
			}
			aud, err := reader.GetChannelAudience(ctx, scope.OrgID, scope.SpaceID, scope.ConversationID)
			if err != nil {
				return err
			}
			if aud == nil {
				return contracts.ErrSynergyNotFound
			}
			if aud.OrgID != scope.OrgID || aud.SpaceID != scope.SpaceID || aud.ConversationID != scope.ConversationID {
				return fmt.Errorf("channel audience mismatch for conv %q", scope.ConversationID)
			}
			return nil
		},
	})
	rootScope := container.RootScope()
	if _, err := router.MountOnHost(rootScope); err != nil {
		return nil, err
	}
	extruntime.Provide(rootScope, CapRouter, router)
	return router, nil
}
