package runtime

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"sync/atomic"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	// ErrToolNotFound is returned when Execute cannot locate a registered tool.
	ErrToolNotFound = errors.New("runtime: tool not found")
	// ErrToolConflict is returned when two active plugins register the same tool name.
	ErrToolConflict = errors.New("runtime: tool name already registered")
	// ErrToolForbidden is returned when the caller principal lacks required tool scopes.
	ErrToolForbidden = errors.New("runtime: principal lacks required tool scopes")
)

// ToolVisibilityFunc optionally filters whether a registered tool is visible to
// a caller during discovery (tools/list, /api/v1/mcp/catalog, node-catalog).
type ToolVisibilityFunc func(ctx context.Context, p extsdk.Principal) bool

type registeredTool struct {
	id           uint64
	spec         extsdk.ToolSpec
	requiredRole string
	visibility   ToolVisibilityFunc
	handler      extsdk.ToolHandler
}

type toolSnapshot struct {
	version uint64
	byName  map[string]*registeredTool
	specs   []extsdk.ToolSpec
}

// ToolsChangedCallback is invoked whenever tools are added or removed so MCP servers
// can emit notifications/tools/list_changed without rebuilding per request.
type ToolsChangedCallback func(version uint64, specs []extsdk.ToolSpec)

// ToolRegistry is the unified O(1) lock-free dispatch table shared by Agent runners
// and the singleton MCP Server.
type ToolRegistry struct {
	mu       sync.Mutex
	nextID   uint64
	version  uint64
	byID     map[uint64]*registeredTool
	byName   map[string]*registeredTool
	snap     atomic.Pointer[toolSnapshot]
	cbMu     sync.RWMutex
	nextCBID uint64
	changed  map[uint64]ToolsChangedCallback
}

// NewToolRegistry creates an empty ToolRegistry.
func NewToolRegistry() *ToolRegistry {
	tr := &ToolRegistry{
		byID:    make(map[uint64]*registeredTool),
		byName:  make(map[string]*registeredTool),
		changed: make(map[uint64]ToolsChangedCallback),
	}
	tr.snap.Store(&toolSnapshot{
		byName: make(map[string]*registeredTool),
	})
	return tr
}

// Register adds a tool to the unified registry and atomically publishes a new immutable snapshot.
func (tr *ToolRegistry) Register(pluginSlug string, spec extsdk.ToolSpec, fn extsdk.ToolHandler) (uint64, error) {
	return tr.RegisterWithPolicy(pluginSlug, spec, "", fn)
}

// RegisterWithPolicy adds a tool with an optional manifest-enforced minimum RBAC role.
func (tr *ToolRegistry) RegisterWithPolicy(pluginSlug string, spec extsdk.ToolSpec, requiredRole string, fn extsdk.ToolHandler) (uint64, error) {
	return tr.RegisterWithVisibility(pluginSlug, spec, requiredRole, nil, fn)
}

// RegisterWithVisibility adds a tool with an optional minimum RBAC role and dynamic
// caller visibility guard evaluated during tool discovery (fail-closed for scoped tools).
func (tr *ToolRegistry) RegisterWithVisibility(
	pluginSlug string,
	spec extsdk.ToolSpec,
	requiredRole string,
	visible ToolVisibilityFunc,
	fn extsdk.ToolHandler,
) (uint64, error) {
	if fn == nil {
		return 0, errors.New("runtime: tool handler must not be nil")
	}
	if err := spec.Validate(); err != nil {
		return 0, err
	}
	if pluginSlug != "" {
		spec.PluginSlug = pluginSlug
	}
	if spec.RiskLevel == "" {
		spec.RiskLevel = extsdk.RiskL0
	}

	tr.mu.Lock()
	if existing, dup := tr.byName[spec.Name]; dup {
		tr.mu.Unlock()
		return 0, fmt.Errorf("%w: %q (owned by %q)", ErrToolConflict, spec.Name, existing.spec.PluginSlug)
	}
	tr.nextID++
	id := tr.nextID
	entry := &registeredTool{
		id:           id,
		spec:         spec,
		requiredRole: requiredRole,
		visibility:   visible,
		handler:      fn,
	}
	tr.byID[id] = entry
	tr.byName[spec.Name] = entry
	snap := tr.publishLocked()
	tr.mu.Unlock()

	tr.notifyChanged(snap)
	return id, nil
}

// Unregister removes a tool by registration ID and publishes a new immutable snapshot.
func (tr *ToolRegistry) Unregister(id uint64) {
	if id == 0 {
		return
	}
	tr.mu.Lock()
	entry, ok := tr.byID[id]
	if !ok {
		tr.mu.Unlock()
		return
	}
	delete(tr.byID, id)
	if cur := tr.byName[entry.spec.Name]; cur == entry {
		delete(tr.byName, entry.spec.Name)
	}
	snap := tr.publishLocked()
	tr.mu.Unlock()

	tr.notifyChanged(snap)
}

// Execute dispatches a tool invocation in O(1) time with zero locks and zero heap allocations
// on the dispatch path.
func (tr *ToolRegistry) Execute(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	snap := tr.snap.Load()
	entry, ok := snap.byName[req.ToolName]
	if !ok {
		return nil, ErrToolNotFound
	}
	if entry.requiredRole != "" && !req.Principal.HasMinRole(entry.requiredRole) {
		return nil, ErrToolForbidden
	}
	if len(entry.spec.RequiredScopes) > 0 && !req.Principal.HasAllScopes(entry.spec.RequiredScopes) {
		return nil, ErrToolForbidden
	}
	return entry.handler(ctx, req)
}

// Lookup returns a tool's specification in O(1) time without acquiring locks.
func (tr *ToolRegistry) Lookup(name string) (extsdk.ToolSpec, bool) {
	snap := tr.snap.Load()
	entry, ok := snap.byName[name]
	if !ok {
		return extsdk.ToolSpec{}, false
	}
	return entry.spec, true
}

// List returns all registered tool specifications in deterministic name order.
func (tr *ToolRegistry) List() []extsdk.ToolSpec {
	snap := tr.snap.Load()
	out := make([]extsdk.ToolSpec, len(snap.specs))
	copy(out, snap.specs)
	return out
}

// ListForPrincipal filters registered tools to those authorized for principal.
func (tr *ToolRegistry) ListForPrincipal(p extsdk.Principal) []extsdk.ToolSpec {
	return tr.ListVisible(context.Background(), p)
}

// IsVisible reports whether the named tool is authorized and visible to the caller in ctx.
func (tr *ToolRegistry) IsVisible(ctx context.Context, name string, p extsdk.Principal) bool {
	if tr == nil {
		return false
	}
	snap := tr.snap.Load()
	entry, ok := snap.byName[name]
	if !ok {
		return false
	}
	return entryVisible(ctx, entry, p)
}

// ListVisible filters registered tools to those authorized and visible for ctx + principal.
func (tr *ToolRegistry) ListVisible(ctx context.Context, p extsdk.Principal) []extsdk.ToolSpec {
	snap := tr.snap.Load()
	out := make([]extsdk.ToolSpec, 0, len(snap.specs))
	for _, spec := range snap.specs {
		entry := snap.byName[spec.Name]
		if entry != nil && !entryVisible(ctx, entry, p) {
			continue
		}
		out = append(out, spec)
	}
	return out
}

func entryVisible(ctx context.Context, entry *registeredTool, p extsdk.Principal) bool {
	if entry.requiredRole != "" && !p.HasMinRole(entry.requiredRole) {
		return false
	}
	if len(entry.spec.RequiredScopes) > 0 && !p.HasAllScopes(entry.spec.RequiredScopes) {
		return false
	}
	if entry.visibility != nil && !entry.visibility(ctx, p) {
		return false
	}
	return true
}

// Version returns the monotonically increasing snapshot version.
func (tr *ToolRegistry) Version() uint64 {
	return tr.snap.Load().version
}

// OnToolsChanged subscribes to tool catalog mutations and returns an idempotent Disposer.
func (tr *ToolRegistry) OnToolsChanged(fn ToolsChangedCallback) extsdk.Disposer {
	if fn == nil {
		return func() {}
	}
	tr.cbMu.Lock()
	tr.nextCBID++
	id := tr.nextCBID
	tr.changed[id] = fn
	tr.cbMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			tr.cbMu.Lock()
			delete(tr.changed, id)
			tr.cbMu.Unlock()
		})
	}
}

func (tr *ToolRegistry) publishLocked() *toolSnapshot {
	tr.version++
	byName := make(map[string]*registeredTool, len(tr.byName))
	specs := make([]extsdk.ToolSpec, 0, len(tr.byName))
	for name, entry := range tr.byName {
		byName[name] = entry
		specs = append(specs, entry.spec)
	}
	sort.Slice(specs, func(i, j int) bool {
		return specs[i].Name < specs[j].Name
	})
	snap := &toolSnapshot{
		version: tr.version,
		byName:  byName,
		specs:   specs,
	}
	tr.snap.Store(snap)
	return snap
}

func (tr *ToolRegistry) notifyChanged(snap *toolSnapshot) {
	tr.cbMu.RLock()
	if len(tr.changed) == 0 {
		tr.cbMu.RUnlock()
		return
	}
	callbacks := make([]ToolsChangedCallback, 0, len(tr.changed))
	for _, fn := range tr.changed {
		callbacks = append(callbacks, fn)
	}
	tr.cbMu.RUnlock()

	for _, fn := range callbacks {
		specsCopy := make([]extsdk.ToolSpec, len(snap.specs))
		copy(specsCopy, snap.specs)
		func(cb ToolsChangedCallback) {
			defer func() { _ = recover() }()
			cb(snap.version, specsCopy)
		}(fn)
	}
}
