package compose

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type phantomProvider struct {
	name    string
	handles string
}

func (p phantomProvider) Name() string { return p.name }
func (p phantomProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	return nil
}
func (p phantomProvider) Handles(toolName string) bool { return toolName == p.handles }
func (p phantomProvider) Execute(_ context.Context, _ conversations.ToolInvocation) (conversations.ToolResult, error) {
	return conversations.ToolResult{IsError: true, Content: "phantom provider should not shadow cordis tool"}, nil
}

func TestCompositeToolRegistry_UnifiedCordisDispatchAndPhantomIsolation(t *testing.T) {
	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	reg := NewCompositeToolRegistryWithRuntime(c.Tools())

	// 1. Phantom empty provider is superseded by a real Cordis tool registered in Container.Tools(),
	//    and Unregister cleanly removes it from ProviderNames / HasProvider.
	reg.Register(phantomProvider{name: "phantom_kb", handles: "kb_search"})
	if !reg.HasProvider("phantom_kb") {
		t.Fatal("expected HasProvider(phantom_kb) == true")
	}

	pluginScope := c.RootScope().ForkPlugin("plugin:ext-search", "ext-search", extsdk.ScopeLevelHost, nil)
	pluginScope.RegisterTool(extsdk.ToolSpec{
		Name:        "kb_search",
		Description: "Cordis plugin KB search",
		RiskLevel:   extsdk.RiskL0,
		InputSchema: map[string]any{"type": "object"},
	}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "cordis-kb-ok"}, nil
	})

	res, err := reg.ExecuteTool(ctx, conversations.ToolInvocation{ToolName: "kb_search"})
	if err != nil || res.IsError || res.Content != "cordis-kb-ok" {
		t.Fatalf("expected Cordis tool to take precedence over phantom Handles, got res=%+v err=%v", res, err)
	}

	reg.Unregister("phantom_kb")
	if reg.HasProvider("phantom_kb") {
		t.Fatal("expected HasProvider(phantom_kb) == false after Unregister")
	}
	for _, n := range reg.ProviderNames() {
		if n == "phantom_kb" {
			t.Fatalf("phantom_kb still present in ProviderNames: %v", reg.ProviderNames())
		}
	}

	// 2. Register -> RegisterInScope replacement with same provider name cleans stale mirrored disposers cleanly.
	pV1 := &mockToolProvider{
		name:  "mod_x",
		tools: []conversations.ToolDef{{Name: "mod_x_op", Description: "v1"}},
	}
	reg.Register(pV1)
	if _, ok := c.Tools().Lookup("mod_x_op"); !ok {
		t.Fatal("expected mod_x_op mirrored in Cordis ToolRegistry")
	}

	modScope := c.RootScope().ForkPlugin("plugin:mod-x", "mod-x", extsdk.ScopeLevelHost, nil)
	pV2 := &mockToolProvider{
		name:  "mod_x",
		tools: []conversations.ToolDef{{Name: "mod_x_op", Description: "v2"}},
		dynamic: map[string]func(context.Context, conversations.ToolInvocation) (conversations.ToolResult, error){
			"mod_x_op": func(_ context.Context, _ conversations.ToolInvocation) (conversations.ToolResult, error) {
				return conversations.ToolResult{Content: "scoped-v2"}, nil
			},
		},
	}
	reg.RegisterInScope(modScope, pV2)

	// ListTools must contain mod_x_op and kb_search with zero duplicates.
	defs := reg.ListTools(ctx, conversations.RunRequest{})
	counts := map[string]int{}
	for _, d := range defs {
		counts[d.Name]++
	}
	if counts["mod_x_op"] != 1 || counts["kb_search"] != 1 {
		t.Fatalf("expected exactly 1 entry each for mod_x_op and kb_search, got %+v", counts)
	}

	// Direct execution through Cordis ToolRegistry invokes the scoped v2 handler cleanly.
	rtRes, rtErr := c.Tools().Execute(ctx, extsdk.ToolInvocation{ToolName: "mod_x_op", Arguments: json.RawMessage(`{}`)})
	if rtErr != nil || rtRes == nil || rtRes.Content != "scoped-v2" {
		t.Fatalf("expected scoped-v2 via Cordis ToolRegistry, got res=%+v err=%v", rtRes, rtErr)
	}

	// Disposing modScope removes mod_x_op from both CompositeToolRegistry and Cordis ToolRegistry.
	if err := modScope.Dispose(ctx); err != nil {
		t.Fatalf("modScope.Dispose: %v", err)
	}
	if _, ok := c.Tools().Lookup("mod_x_op"); ok {
		t.Fatal("expected mod_x_op removed from Cordis ToolRegistry after scope dispose")
	}
	if r, _ := reg.ExecuteTool(ctx, conversations.ToolInvocation{ToolName: "mod_x_op"}); !r.IsError || !strings.Contains(r.Content, "unknown tool") {
		t.Fatalf("expected unknown tool after scope dispose, got %+v", r)
	}
}
