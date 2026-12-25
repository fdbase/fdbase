package runtime

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestToolRegistry_RegisterBatch_AtomicAndSingleNotify(t *testing.T) {
	tr := NewToolRegistry()
	var notifyCount atomic.Int32
	unsub := tr.OnToolsChanged(func(_ uint64, _ []extsdk.ToolSpec) {
		notifyCount.Add(1)
	})
	defer unsub()

	noop := func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "ok"}, nil
	}

	const n = 50
	batch := make([]ToolRegistration, n)
	for i := 0; i < n; i++ {
		batch[i] = ToolRegistration{
			Spec: extsdk.ToolSpec{
				Name:        fmt.Sprintf("batch_tool_%03d", n-1-i),
				Description: "batch test tool",
			},
			Handler: noop,
		}
	}

	ids, err := tr.RegisterBatch("ontology", batch)
	if err != nil {
		t.Fatalf("RegisterBatch: %v", err)
	}
	if len(ids) != n {
		t.Fatalf("expected %d ids, got %d", n, len(ids))
	}
	if got := tr.Version(); got != 1 {
		t.Fatalf("expected single snapshot version=1, got %d", got)
	}
	if got := notifyCount.Load(); got != 1 {
		t.Fatalf("expected 1 OnToolsChanged notification, got %d", got)
	}
	listed := tr.List()
	if len(listed) != n {
		t.Fatalf("expected %d listed tools, got %d", n, len(listed))
	}
	for i := 1; i < len(listed); i++ {
		if listed[i-1].Name >= listed[i].Name {
			t.Fatalf("tools not sorted deterministically at %d: %q >= %q", i, listed[i-1].Name, listed[i].Name)
		}
	}

	// Intra-batch duplicate must fail atomically with zero side effects.
	_, err = tr.RegisterBatch("ontology", []ToolRegistration{
		{Spec: extsdk.ToolSpec{Name: "fresh_a"}, Handler: noop},
		{Spec: extsdk.ToolSpec{Name: "fresh_a"}, Handler: noop},
	})
	if !errors.Is(err, ErrToolConflict) {
		t.Fatalf("expected ErrToolConflict on intra-batch dup, got %v", err)
	}
	if _, found := tr.Lookup("fresh_a"); found {
		t.Fatalf("fresh_a must not be registered after failed batch")
	}

	// Conflict with existing tool must fail atomically with zero side effects.
	_, err = tr.RegisterBatch("ontology", []ToolRegistration{
		{Spec: extsdk.ToolSpec{Name: "fresh_b"}, Handler: noop},
		{Spec: extsdk.ToolSpec{Name: "batch_tool_000"}, Handler: noop},
	})
	if !errors.Is(err, ErrToolConflict) {
		t.Fatalf("expected ErrToolConflict on existing tool collision, got %v", err)
	}
	if _, found := tr.Lookup("fresh_b"); found {
		t.Fatalf("fresh_b must not be registered after failed batch")
	}
	if got := tr.Version(); got != 1 || notifyCount.Load() != 1 {
		t.Fatalf("failed batch mutated version=%d or notifyCount=%d", got, notifyCount.Load())
	}

	// UnregisterBatch removes all N tools in a single publish & notification.
	tr.UnregisterBatch(ids)
	if len(tr.List()) != 0 {
		t.Fatalf("expected 0 tools after UnregisterBatch, got %d", len(tr.List()))
	}
	if got := tr.Version(); got != 2 {
		t.Fatalf("expected version=2 after UnregisterBatch, got %d", got)
	}
	if got := notifyCount.Load(); got != 2 {
		t.Fatalf("expected 2 notifications total, got %d", got)
	}
}

func TestScope_RegisterToolBatch_EnforcesManifestAndLIFODispose(t *testing.T) {
	c := NewContainer(nil)
	var notifyCount atomic.Int32
	unsub := c.Tools().OnToolsChanged(func(_ uint64, _ []extsdk.ToolSpec) {
		notifyCount.Add(1)
	})
	defer unsub()

	manifest := &extsdk.ManifestV2{
		Slug: "demo",
		Permissions: extsdk.Permissions{
			RequiredRole: "admin",
			Scopes:       []string{"ontology:read"},
		},
	}
	sc := c.RootScope().ForkPlugin("demo-scope", "demo", extsdk.ScopeLevelSpace, manifest)
	noop := func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "ok"}, nil
	}

	_, err := sc.RegisterToolBatchE([]ToolRegistration{
		{Spec: extsdk.ToolSpec{Name: "demo_t1"}, Handler: noop},
		{Spec: extsdk.ToolSpec{Name: "demo_t2"}, Handler: noop},
		{Spec: extsdk.ToolSpec{Name: "demo_t3"}, Handler: noop},
	})
	if err != nil {
		t.Fatalf("RegisterToolBatchE: %v", err)
	}
	if got := notifyCount.Load(); got != 1 {
		t.Fatalf("expected 1 notification for 3-tool batch, got %d", got)
	}

	// Member without admin role / required scope must be denied.
	_, err = c.Tools().Execute(context.Background(), extsdk.ToolInvocation{
		ToolName:  "demo_t1",
		Principal: extsdk.Principal{Role: "member"},
	})
	if !errors.Is(err, ErrToolForbidden) {
		t.Fatalf("expected ErrToolForbidden for unauthorized member, got %v", err)
	}

	// Admin with required scope succeeds.
	res, err := c.Tools().Execute(context.Background(), extsdk.ToolInvocation{
		ToolName:  "demo_t1",
		Principal: extsdk.Principal{Role: "admin", Scopes: []string{"ontology:read"}},
	})
	if err != nil || res == nil || res.Content != "ok" {
		t.Fatalf("expected admin execution success, got res=%+v err=%v", res, err)
	}

	// Disposing scope removes all 3 tools in ONE batch notification.
	if err := sc.Dispose(context.Background()); err != nil {
		t.Fatalf("Dispose: %v", err)
	}
	if len(c.Tools().List()) != 0 {
		t.Fatalf("expected 0 tools after scope dispose, got %d", len(c.Tools().List()))
	}
	if got := notifyCount.Load(); got != 2 {
		t.Fatalf("expected 2 total notifications (1 register + 1 dispose), got %d", got)
	}
}

func BenchmarkToolRegistry_Register100_Single(b *testing.B) {
	noop := func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "ok"}, nil
	}
	specs := make([]extsdk.ToolSpec, 100)
	for i := range specs {
		specs[i] = extsdk.ToolSpec{Name: fmt.Sprintf("ont_tool_%03d", i)}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		tr := NewToolRegistry()
		for _, sp := range specs {
			if _, err := tr.Register("ontology", sp, noop); err != nil {
				b.Fatal(err)
			}
		}
	}
}

func BenchmarkToolRegistry_Register100_Batch(b *testing.B) {
	noop := func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "ok"}, nil
	}
	items := make([]ToolRegistration, 100)
	for i := range items {
		items[i] = ToolRegistration{
			Spec:    extsdk.ToolSpec{Name: fmt.Sprintf("ont_tool_%03d", i)},
			Handler: noop,
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		tr := NewToolRegistry()
		if _, err := tr.RegisterBatch("ontology", items); err != nil {
			b.Fatal(err)
		}
	}
}
