package compose

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ToolProvider is implemented by each domain or module to self-register its AI tools
// into FDBase's CompositeToolRegistry without centralizing every tool in cmd/fdbased/ai_wiring.go.
type ToolProvider interface {
	Name() string
	ListTools(ctx context.Context, req contracts.RunRequest) []contracts.ToolDef
	Handles(toolName string) bool
	Execute(ctx context.Context, inv contracts.ToolInvocation) (contracts.ToolResult, error)
}

type toolDispatchSnap struct {
	providers []ToolProvider
	byName    map[string]ToolProvider
}

// PublicChannelAttrsResolver resolves space-wide public visibility attributes (e.g.
// public container/resource IDs visible to every member of spaceID) when deriving a
// least-privilege channel_public Principal under DECISIONS #20 / L2-06.
type PublicChannelAttrsResolver func(ctx context.Context, orgID, spaceID string) map[string]any

// CompositeToolRegistry aggregates self-registering ToolProviders, maintains an O(1) lock-free
// dispatch index, bridges Cordis ext/runtime.ToolRegistry tools, and implements contracts.ToolExecutor.
type CompositeToolRegistry struct {
	mu                 sync.RWMutex
	providers          []ToolProvider
	runtimeTools       *extruntime.ToolRegistry
	mirrored           map[string][]extsdk.Disposer
	publicChannelAttrs PublicChannelAttrsResolver
	snap               atomic.Pointer[toolDispatchSnap]
}

var _ contracts.ToolExecutor = (*CompositeToolRegistry)(nil)

// NewCompositeToolRegistry constructs a tool registry preloaded with optional providers.
func NewCompositeToolRegistry(providers ...ToolProvider) *CompositeToolRegistry {
	r := &CompositeToolRegistry{}
	r.snap.Store(&toolDispatchSnap{byName: make(map[string]ToolProvider)})
	for _, p := range providers {
		r.Register(p)
	}
	return r
}

// NewCompositeToolRegistryWithRuntime constructs a CompositeToolRegistry backed by Cordis's
// unified O(1) ext/runtime.ToolRegistry so both Agent runners and MCP share one tool catalog.
func NewCompositeToolRegistryWithRuntime(rt *extruntime.ToolRegistry, providers ...ToolProvider) *CompositeToolRegistry {
	r := NewCompositeToolRegistry(providers...)
	r.BindRuntimeTools(rt)
	return r
}

// BindRuntimeTools attaches a Cordis ext/runtime.ToolRegistry for O(1) unified Agent + plugin dispatch.
func (r *CompositeToolRegistry) BindRuntimeTools(rt *extruntime.ToolRegistry) {
	if r == nil || rt == nil {
		return
	}
	r.mu.Lock()
	r.runtimeTools = rt
	providers := append([]ToolProvider(nil), r.providers...)
	r.mu.Unlock()

	for _, p := range providers {
		r.mirrorProviderIntoRuntime(rt, p)
	}
}

// RuntimeTools returns the attached Cordis ToolRegistry, if any.
func (r *CompositeToolRegistry) RuntimeTools() *extruntime.ToolRegistry {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	rt := r.runtimeTools
	r.mu.RUnlock()
	return rt
}

// SetPublicChannelAttrsResolver configures an optional space-scoped resolver for
// public-channel visibility attributes injected during DECISIONS #20 principal downgrade.
func (r *CompositeToolRegistry) SetPublicChannelAttrsResolver(fn PublicChannelAttrsResolver) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.publicChannelAttrs = fn
	r.mu.Unlock()
}

func (r *CompositeToolRegistry) resolvePublicChannelAttrs(ctx context.Context, orgID, spaceID string) map[string]any {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	fn := r.publicChannelAttrs
	r.mu.RUnlock()
	if fn == nil {
		return nil
	}
	return fn(ctx, orgID, spaceID)
}

// ProviderNames returns the names of all currently registered ToolProviders in registration order.
func (r *CompositeToolRegistry) ProviderNames() []string {
	snap := r.snapshot()
	out := make([]string, 0, len(snap.providers))
	for _, p := range snap.providers {
		out = append(out, p.Name())
	}
	return out
}

// HasProvider reports whether a ToolProvider with name is currently registered.
func (r *CompositeToolRegistry) HasProvider(name string) bool {
	if r == nil || name == "" {
		return false
	}
	snap := r.snapshot()
	for _, p := range snap.providers {
		if p.Name() == name {
			return true
		}
	}
	return false
}

// Register appends a non-nil ToolProvider (replacing any existing provider with the same Name),
// rebuilds the lock-free O(1) lookup table, and mirrors static specs into the Cordis ToolRegistry.
func (r *CompositeToolRegistry) Register(p ToolProvider) {
	if r == nil || p == nil {
		return
	}
	r.mu.Lock()
	replaced := false
	for i, existing := range r.providers {
		if existing.Name() == p.Name() {
			r.providers[i] = p
			replaced = true
			break
		}
	}
	if !replaced {
		r.providers = append(r.providers, p)
	}
	r.publishSnapLocked()
	rt := r.runtimeTools
	var oldDisposers []extsdk.Disposer
	if r.mirrored != nil {
		oldDisposers = r.mirrored[p.Name()]
		delete(r.mirrored, p.Name())
	}
	r.mu.Unlock()

	for i := len(oldDisposers) - 1; i >= 0; i-- {
		oldDisposers[i]()
	}
	if rt != nil {
		r.mirrorProviderIntoRuntime(rt, p)
	}
}

// Unregister removes a ToolProvider by name and rebuilds the lock-free O(1) dispatch snapshot.
func (r *CompositeToolRegistry) Unregister(name string) {
	if r == nil || name == "" {
		return
	}
	r.mu.Lock()
	for i, existing := range r.providers {
		if existing.Name() == name {
			r.providers = append(r.providers[:i], r.providers[i+1:]...)
			r.publishSnapLocked()
			break
		}
	}
	var oldDisposers []extsdk.Disposer
	if r.mirrored != nil {
		oldDisposers = r.mirrored[name]
		delete(r.mirrored, name)
	}
	r.mu.Unlock()

	for i := len(oldDisposers) - 1; i >= 0; i-- {
		oldDisposers[i]()
	}
}

// RegisterInScope registers a ToolProvider bound to Cordis Scope s, mirroring its static tools
// into s.RegisterTool(...) so disposing s atomically removes the tools from both CompositeToolRegistry
// and the unified Cordis ToolRegistry (and notifies MCP clients).
func (r *CompositeToolRegistry) RegisterInScope(s *extruntime.Scope, p ToolProvider) extsdk.Disposer {
	if r == nil || p == nil {
		return func() {}
	}
	if s == nil {
		r.Register(p)
		return func() { r.Unregister(p.Name()) }
	}
	r.mu.Lock()
	replaced := false
	for i, existing := range r.providers {
		if existing.Name() == p.Name() {
			r.providers[i] = p
			replaced = true
			break
		}
	}
	if !replaced {
		r.providers = append(r.providers, p)
	}
	var oldDisposers []extsdk.Disposer
	if r.mirrored != nil {
		oldDisposers = r.mirrored[p.Name()]
		delete(r.mirrored, p.Name())
	}
	r.publishSnapLocked()
	r.mu.Unlock()

	for i := len(oldDisposers) - 1; i >= 0; i-- {
		oldDisposers[i]()
	}

	provider := p
	var toolDisposers []extsdk.Disposer
	for _, def := range provider.ListTools(context.Background(), contracts.RunRequest{}) {
		if def.Name == "" {
			continue
		}
		var schema map[string]any
		if len(def.Parameters) > 0 {
			_ = json.Unmarshal(def.Parameters, &schema)
		}
		pluginSlug := s.PluginSlug()
		if pluginSlug == "" {
			pluginSlug = "builtin-" + provider.Name()
		}
		spec := extsdk.ToolSpec{
			Name:        def.Name,
			Description: def.Description,
			PluginSlug:  pluginSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: schema,
		}
		toolName := def.Name
		disp, err := s.RegisterToolE(spec, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			deptID, _ := req.Principal.Attrs["department_id"].(string)
			res, execErr := provider.Execute(ctx, contracts.ToolInvocation{
				OrgID:                  req.Principal.OrgID,
				SpaceSlug:              req.SpaceSlug,
				ConversationVisibility: req.ConversationVisibility,
				UserID:                 req.Principal.UserID,
				UserRole:               req.Principal.Role,
				CallerIdentity: contracts.CallerIdentity{
					OrgID:        req.Principal.OrgID,
					UserID:       req.Principal.UserID,
					DepartmentID: deptID,
					Role:         req.Principal.Role,
				},
				ToolName:  toolName,
				Arguments: req.Arguments,
			})
			if execErr != nil {
				return nil, execErr
			}
			return &extsdk.ToolResult{
				Content: res.Content,
				Data:    res.Data,
				IsError: res.IsError,
			}, nil
		})
		if err == nil && disp != nil {
			toolDisposers = append(toolDisposers, disp)
		}
	}

	name := p.Name()
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			for i := len(toolDisposers) - 1; i >= 0; i-- {
				toolDisposers[i]()
			}
			r.Unregister(name)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose
}

func (r *CompositeToolRegistry) publishSnapLocked() {
	provs := make([]ToolProvider, len(r.providers))
	copy(provs, r.providers)
	byName := make(map[string]ToolProvider, len(provs)*3)
	for _, p := range provs {
		for _, def := range p.ListTools(context.Background(), contracts.RunRequest{}) {
			if def.Name != "" {
				byName[def.Name] = p
			}
		}
	}
	r.snap.Store(&toolDispatchSnap{
		providers: provs,
		byName:    byName,
	})
}

func (r *CompositeToolRegistry) mirrorProviderIntoRuntime(rt *extruntime.ToolRegistry, p ToolProvider) {
	if rt == nil || p == nil {
		return
	}
	provider := p
	var disposers []extsdk.Disposer
	for _, def := range provider.ListTools(context.Background(), contracts.RunRequest{}) {
		if def.Name == "" {
			continue
		}
		if _, exists := rt.Lookup(def.Name); exists {
			continue
		}
		var schema map[string]any
		if len(def.Parameters) > 0 {
			_ = json.Unmarshal(def.Parameters, &schema)
		}
		spec := extsdk.ToolSpec{
			Name:        def.Name,
			Description: def.Description,
			PluginSlug:  "builtin-" + provider.Name(),
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: schema,
		}
		toolName := def.Name
		regID, err := rt.Register(spec.PluginSlug, spec, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			deptID, _ := req.Principal.Attrs["department_id"].(string)
			res, err := provider.Execute(ctx, contracts.ToolInvocation{
				OrgID:                  req.Principal.OrgID,
				SpaceSlug:              req.SpaceSlug,
				ConversationVisibility: req.ConversationVisibility,
				UserID:                 req.Principal.UserID,
				UserRole:               req.Principal.Role,
				CallerIdentity: contracts.CallerIdentity{
					OrgID:        req.Principal.OrgID,
					UserID:       req.Principal.UserID,
					DepartmentID: deptID,
					Role:         req.Principal.Role,
				},
				ToolName:  toolName,
				Arguments: req.Arguments,
			})
			if err != nil {
				return nil, err
			}
			return &extsdk.ToolResult{
				Content: res.Content,
				Data:    res.Data,
				IsError: res.IsError,
			}, nil
		})
		if err == nil && regID != 0 {
			id := regID
			disposers = append(disposers, func() { rt.Unregister(id) })
		}
	}
	if len(disposers) == 0 {
		return
	}
	r.mu.Lock()
	stillPresent := false
	for _, existing := range r.providers {
		if existing.Name() == provider.Name() {
			stillPresent = true
			break
		}
	}
	if stillPresent {
		if r.mirrored == nil {
			r.mirrored = make(map[string][]extsdk.Disposer)
		}
		r.mirrored[provider.Name()] = append(r.mirrored[provider.Name()], disposers...)
		r.mu.Unlock()
		return
	}
	r.mu.Unlock()
	for i := len(disposers) - 1; i >= 0; i-- {
		disposers[i]()
	}
}

func (r *CompositeToolRegistry) snapshot() *toolDispatchSnap {
	if r == nil {
		return &toolDispatchSnap{}
	}
	if s := r.snap.Load(); s != nil {
		return s
	}
	return &toolDispatchSnap{}
}

func (r *CompositeToolRegistry) ListTools(ctx context.Context, req contracts.RunRequest) []contracts.ToolDef {
	snap := r.snapshot()
	defs := make([]contracts.ToolDef, 0, len(snap.byName)+4)
	seen := make(map[string]struct{}, len(snap.byName)+4)
	for _, p := range snap.providers {
		for _, d := range p.ListTools(ctx, req) {
			if d.Name == "" {
				continue
			}
			if _, dup := seen[d.Name]; dup {
				continue
			}
			seen[d.Name] = struct{}{}
			defs = append(defs, d)
		}
	}
	// Also expose any dynamically registered Cordis runtime plugin tools (non-builtin).
	if rt := r.RuntimeTools(); rt != nil {
		for _, spec := range rt.List() {
			if _, dup := seen[spec.Name]; dup {
				continue
			}
			if len(spec.Name) > 7 && spec.Name[:7] == "fdbase_" {
				continue
			}
			params := json.RawMessage(`{"type":"object","properties":{}}`)
			if len(spec.InputSchema) > 0 {
				if raw, err := json.Marshal(spec.InputSchema); err == nil {
					params = raw
				}
			}
			seen[spec.Name] = struct{}{}
			defs = append(defs, contracts.ToolDef{
				Name:        spec.Name,
				Description: spec.Description,
				Parameters:  params,
			})
		}
	}
	return defs
}

func (r *CompositeToolRegistry) ExecuteTool(ctx context.Context, inv contracts.ToolInvocation) (contracts.ToolResult, error) {
	if r == nil {
		return contracts.ToolResult{IsError: true, Content: "tool registry unavailable"}, nil
	}
	snap := r.snapshot()
	// 1. O(1) zero-lock fast path for static active provider tools.
	if p, ok := snap.byName[inv.ToolName]; ok {
		return p.Execute(ctx, inv)
	}
	// 2. O(1) lock-free dispatch to Cordis ext/runtime.ToolRegistry for third-party / wire v2 / scoped plugin tools.
	if rt := r.RuntimeTools(); rt != nil {
		if _, ok := rt.Lookup(inv.ToolName); ok {
			userID := inv.UserID
			if userID == "" {
				userID = inv.CallerIdentity.UserID
			}
			orgID := inv.OrgID
			if orgID == "" {
				orgID = inv.CallerIdentity.OrgID
			}
			role := inv.UserRole
			if role == "" {
				role = inv.CallerIdentity.Role
			}
			var (
				attrs      map[string]any
				scopes     []string
				spaceRoles map[string]string
			)
			if p, ok := auth.PrincipalFromContext(ctx); ok && (userID == "" || p.User.ID == userID) {
				attrs = p.CloneAttrs()
				if len(p.Scopes) > 0 {
					scopes = append([]string(nil), p.Scopes...)
				}
				if orgID == "" {
					orgID = p.Org.ID
				}
				if userID == "" {
					userID = p.User.ID
				}
				if role == "" {
					role = p.User.Role
				}
			} else if sp, ok := extsdk.PrincipalFromContext(ctx); ok && (userID == "" || sp.UserID == userID) {
				attrs = sp.CloneAttrs()
				if len(sp.Scopes) > 0 {
					scopes = append([]string(nil), sp.Scopes...)
				}
				if len(sp.SpaceRoles) > 0 {
					spaceRoles = make(map[string]string, len(sp.SpaceRoles))
					for k, v := range sp.SpaceRoles {
						spaceRoles[k] = v
					}
				}
				if orgID == "" {
					orgID = sp.OrgID
				}
				if userID == "" {
					userID = sp.UserID
				}
				if role == "" {
					role = sp.Role
				}
			}
			if inv.CallerIdentity.DepartmentID != "" {
				if attrs == nil {
					attrs = make(map[string]any, 1)
				}
				if _, exists := attrs["department_id"]; !exists {
					attrs["department_id"] = inv.CallerIdentity.DepartmentID
				}
			}
			execPrincipal := extsdk.Principal{
				UserID:     userID,
				OrgID:      orgID,
				Role:       role,
				SpaceSlug:  inv.SpaceSlug,
				Scopes:     scopes,
				SpaceRoles: spaceRoles,
				Attrs:      attrs,
			}
			execCtx := ctx
			if extsdk.IsPublicChannelVisibility(inv.ConversationVisibility) {
				// L2-06 / DECISIONS #20: downgrade elevated caller principals in space-wide
				// public #channels to channel_public, strip all private Attrs, and sanitize ctx.
				publicAttrs := r.resolvePublicChannelAttrs(ctx, orgID, inv.SpaceID)
				execPrincipal = extsdk.DerivePublicChannelPrincipal(execPrincipal, inv.SpaceID, publicAttrs)
				if authP, ok := auth.PrincipalFromContext(execCtx); ok {
					execCtx = auth.WithPrincipal(execCtx, auth.DerivePublicChannelPrincipal(authP, inv.SpaceID, publicAttrs))
				}
				execCtx = extsdk.WithPrincipal(execCtx, execPrincipal)
			}
			res, err := rt.Execute(execCtx, extsdk.ToolInvocation{
				ToolName:               inv.ToolName,
				Arguments:              inv.Arguments,
				SpaceSlug:              inv.SpaceSlug,
				ConversationVisibility: inv.ConversationVisibility,
				Principal:              execPrincipal,
			})
			if err == nil && res != nil {
				return contracts.ToolResult{
					Content: res.Content,
					Data:    res.Data,
					IsError: res.IsError,
				}, nil
			}
			if err != nil && !errors.Is(err, extruntime.ErrToolNotFound) {
				return contracts.ToolResult{
					IsError: true,
					Content: err.Error(),
				}, nil
			}
		}
	}
	// 3. Dynamic/late-bound providers (e.g. external MCP tools, dynamic provider handlers).
	for _, p := range snap.providers {
		if p.Handles(inv.ToolName) {
			return p.Execute(ctx, inv)
		}
	}
	return contracts.ToolResult{
		IsError: true,
		Content: fmt.Sprintf("unknown tool %q", inv.ToolName),
	}, nil
}
