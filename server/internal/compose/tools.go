package compose

import (
	"context"
	"fmt"
	"sync"

	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
)

// ToolProvider is implemented by each domain or module to self-register its AI tools
// into FDBase's CompositeToolRegistry without centralizing every tool in cmd/fdbased/ai_wiring.go.
type ToolProvider interface {
	Name() string
	ListTools(ctx context.Context, req conversations.RunRequest) []conversations.ToolDef
	Handles(toolName string) bool
	Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error)
}

// CompositeToolRegistry aggregates self-registering ToolProviders and implements conversations.ToolExecutor.
type CompositeToolRegistry struct {
	mu        sync.RWMutex
	providers []ToolProvider
}

var _ conversations.ToolExecutor = (*CompositeToolRegistry)(nil)

// NewCompositeToolRegistry constructs a tool registry preloaded with optional providers.
func NewCompositeToolRegistry(providers ...ToolProvider) *CompositeToolRegistry {
	r := &CompositeToolRegistry{}
	for _, p := range providers {
		r.Register(p)
	}
	return r
}

// Register appends a non-nil ToolProvider (replacing any existing provider with the same Name).
func (r *CompositeToolRegistry) Register(p ToolProvider) {
	if r == nil || p == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, existing := range r.providers {
		if existing.Name() == p.Name() {
			r.providers[i] = p
			return
		}
	}
	r.providers = append(r.providers, p)
}

func (r *CompositeToolRegistry) snapshot() []ToolProvider {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	out := make([]ToolProvider, len(r.providers))
	copy(out, r.providers)
	r.mu.RUnlock()
	return out
}

func (r *CompositeToolRegistry) ListTools(ctx context.Context, req conversations.RunRequest) []conversations.ToolDef {
	providers := r.snapshot()
	defs := make([]conversations.ToolDef, 0, 16)
	for _, p := range providers {
		defs = append(defs, p.ListTools(ctx, req)...)
	}
	return defs
}

func (r *CompositeToolRegistry) ExecuteTool(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if r == nil {
		return conversations.ToolResult{IsError: true, Content: "tool registry unavailable"}, nil
	}
	for _, p := range r.snapshot() {
		if p.Handles(inv.ToolName) {
			return p.Execute(ctx, inv)
		}
	}
	return conversations.ToolResult{
		IsError: true,
		Content: fmt.Sprintf("unknown tool %q", inv.ToolName),
	}, nil
}
