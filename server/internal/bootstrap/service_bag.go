package bootstrap

import (
	"context"
	"fmt"
	"sync"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/ext/netsecproxy"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// capProxyTokenStore publishes the netsec HTTP CONNECT proxy token registry into Cordis RootScope.
var capProxyTokenStore = extruntime.NewToken[*netsecproxy.MemoryTokenStore]("core.svc.netsec_proxy_tokens", "v2")

// capPluginSupervisor publishes the live PluginProcessSupervisor into Cordis RootScope for UDS dynamic UID checks.
var capPluginSupervisor = extruntime.NewToken[*supervisor.PluginProcessSupervisor]("core.svc.plugin_supervisor", "v2")

// ServiceBag stores optional pre-constructed module instances keyed by typed Cordis tokens
// prior to plugin Scope activation. Publishing into Cordis Container happens exclusively
// inside each enabled module's own Scope so disabled modules leak zero capabilities.
type ServiceBag struct {
	mu     sync.RWMutex
	values map[string]any
}

// NewServiceBag creates an empty typed ServiceBag.
func NewServiceBag() *ServiceBag {
	return &ServiceBag{values: make(map[string]any)}
}

// SetService stores val under tok in b. Safe for nil b (no-op).
func SetService[T any](b *ServiceBag, tok extruntime.Token[T], val T) {
	if b == nil {
		return
	}
	b.mu.Lock()
	if b.values == nil {
		b.values = make(map[string]any)
	}
	b.values[tok.Key()] = val
	b.mu.Unlock()
}

// GetService retrieves the typed value registered under tok from b.
func GetService[T any](b *ServiceBag, tok extruntime.Token[T]) (T, bool) {
	var zero T
	if b == nil {
		return zero, false
	}
	b.mu.RLock()
	raw, ok := b.values[tok.Key()]
	b.mu.RUnlock()
	if !ok {
		return zero, false
	}
	typed, ok := raw.(T)
	if !ok {
		return zero, false
	}
	return typed, true
}

// SpaceRootEnsurer decouples auth/spaces bootstrap callbacks from concrete kb.VFSService.
type SpaceRootEnsurer interface {
	EnsureSpaceRootForMount(mountPath, orgID, spaceID, slug, name, description string) (string, error)
}

// ConversationsRunControl decouples HA run-cancel and kill-switch callbacks from concrete conversations.Service.
type ConversationsRunControl interface {
	AbortConversation(ctx context.Context, convID string) error
	KillSwitchAll(ctx context.Context, orgID string) error
}

// SearchEnricher binds active optional search enrichment services onto a compose.SearchService.
type SearchEnricher func(svc *compose.SearchService)

// SliceEventSubscriber binds a module's Cordis EventBus listener on Scope activation.
type SliceEventSubscriber struct {
	Pattern string
	Handler extsdk.EventHandlerFunc
}

// BuiltinSlice is a declarative vertical-slice descriptor for a first-party Layer 3 module.
// Each slice loads its authoritative ManifestV2 directly from the module itself and wires
// its RouteRegistrar, ToolProvider, SearchProvider, DeleteHook, and EventSubscribers into
// its isolated Cordis plugin Scope.
type BuiltinSlice struct {
	Slug             string
	Manifest         func() extsdk.ManifestV2
	BuildPlugin      func(ctx context.Context, st *BuiltinBootstrapState) extruntime.Plugin
	OpenAPIRegistrar func() httpx.RouteRegistrar

	// Optional declarative hooks automatically bound inside the plugin Scope when BuildPlugin is nil.
	Apply            func(ctx context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error
	RouteRegistrar   func(s *extruntime.Scope, st *BuiltinBootstrapState) httpx.RouteRegistrar
	ToolProvider     func(s *extruntime.Scope, st *BuiltinBootstrapState) compose.ToolProvider
	SearchProvider   func(s *extruntime.Scope, st *BuiltinBootstrapState) (extsdk.SearchProvider, []extruntime.SearchOption)
	DeleteHook       func(s *extruntime.Scope, st *BuiltinBootstrapState) (name string, guard storage.SpaceInUseGuard, hook storage.SpaceDeleteHook)
	EventSubscribers []SliceEventSubscriber
}

// ModuleRegistrar holds an ordered registry of first-party BuiltinSlice descriptors.
type ModuleRegistrar struct {
	slices []BuiltinSlice
}

// NewModuleRegistrar constructs a ModuleRegistrar seeded with slices.
func NewModuleRegistrar(slices ...BuiltinSlice) *ModuleRegistrar {
	out := &ModuleRegistrar{slices: make([]BuiltinSlice, 0, len(slices))}
	out.slices = append(out.slices, slices...)
	return out
}

// Register appends a BuiltinSlice descriptor to the registrar.
func (r *ModuleRegistrar) Register(slice BuiltinSlice) {
	if r == nil {
		return
	}
	r.slices = append(r.slices, slice)
}

// Slices returns a copy of the registered slices in deterministic boot order.
func (r *ModuleRegistrar) Slices() []BuiltinSlice {
	if r == nil {
		return nil
	}
	cp := make([]BuiltinSlice, len(r.slices))
	copy(cp, r.slices)
	return cp
}

// OpenAPIRegistrars returns empty route registrars for every slice that exposes HTTP routes,
// powering `--dump-openapi` without hand-listing L3 handlers in router.go.
func (r *ModuleRegistrar) OpenAPIRegistrars() []httpx.RouteRegistrar {
	if r == nil {
		return nil
	}
	out := make([]httpx.RouteRegistrar, 0, len(r.slices))
	for _, sl := range r.slices {
		if sl.OpenAPIRegistrar != nil {
			if reg := sl.OpenAPIRegistrar(); reg != nil {
				out = append(out, reg)
			}
		}
	}
	return out
}

// BuildPlugin converts a BuiltinSlice into a Cordis extruntime.Plugin whose manifest is loaded
// directly from the module itself.
func (sl BuiltinSlice) toPlugin(ctx context.Context, st *BuiltinBootstrapState) extruntime.Plugin {
	if sl.BuildPlugin != nil {
		return sl.BuildPlugin(ctx, st)
	}
	return builtinPlugin{
		manifest: sl.Manifest(),
		apply: func(s *extruntime.Scope) error {
			if sl.Apply != nil {
				if err := sl.Apply(ctx, s, st); err != nil {
					return err
				}
			}
			if sl.DeleteHook != nil {
				name, guard, hook := sl.DeleteHook(s, st)
				if guard != nil {
					RegisterSpaceInUseGuardInScope(s, st.Store, name, guard)
				}
				if hook != nil {
					RegisterSpaceDeleteHookInScope(s, st.Store, name, hook)
				}
			}
			if sl.SearchProvider != nil {
				if prov, opts := sl.SearchProvider(s, st); prov != nil {
					s.RegisterSearchProvider(prov, opts...)
				}
			}
			if sl.ToolProvider != nil && st.ToolRegistry != nil {
				if tp := sl.ToolProvider(s, st); tp != nil {
					st.ToolRegistry.RegisterInScope(s, tp)
				}
			}
			for _, sub := range sl.EventSubscribers {
				if sub.Handler == nil || sub.Pattern == "" {
					continue
				}
				if extruntime.IsReservedEventPattern(sub.Pattern) && st.Container != nil {
					disp := st.Container.RootScope().OnEvent(sub.Pattern, sub.Handler)
					s.Defer(func(context.Context) error { disp(); return nil })
				} else {
					s.OnEvent(sub.Pattern, sub.Handler)
				}
			}
			if sl.RouteRegistrar != nil {
				if reg := sl.RouteRegistrar(s, st); reg != nil {
					extruntime.Provide(s, CapRouteRegistrar, reg)
				}
			}
			return nil
		},
	}
}

// BootEnabled registers every slice in the Cordis Container and boots ONLY those whose
// slug is enabled in enabledModules via Kahn DAG topological activation (Container.Boot).
func (r *ModuleRegistrar) BootEnabled(ctx context.Context, st *BuiltinBootstrapState, enabledModules map[string]bool) error {
	if r == nil || st == nil || st.Container == nil {
		return nil
	}
	enabledSlugs := make([]string, 0, len(r.slices))
	for _, sl := range r.slices {
		if err := st.Container.Register(sl.toPlugin(ctx, st)); err != nil {
			return err
		}
		if enabledModules[sl.Slug] {
			enabledSlugs = append(enabledSlugs, sl.Slug)
		}
	}
	if len(enabledSlugs) == 0 {
		return nil
	}
	if err := st.Container.Boot(ctx, extsdk.PatchConfig{
		Profile: extsdk.ProfileMinimal,
		Enable:  enabledSlugs,
	}); err != nil {
		return fmt.Errorf("boot enabled builtin plugins: %w", err)
	}
	return nil
}
