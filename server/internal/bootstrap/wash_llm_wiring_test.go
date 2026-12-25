package bootstrap

import (
	"context"
	"errors"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
)

func TestActivateCoreCapabilities_ProvidesWashLLMRunner(t *testing.T) {
	c := extruntime.NewContainer()
	st := &BuiltinBootstrapState{
		Container: c,
	}
	ActivateCoreCapabilities(st)

	runner, ok := extruntime.LookupOne(c, kb.CapWashLLMRunner)
	if !ok || runner == nil {
		t.Fatal("expected ActivateCoreCapabilities to provide contracts.WashLLMRunner matching kb.CapWashLLMRunner")
	}

	// Without a configured model provider, Complete must degrade gracefully with ErrUnavailable.
	if _, err := runner.Complete(context.Background(), contracts.WashLLMRequest{
		OrgID:      "org-1",
		Kind:       "markdown_refine",
		UserPrompt: "hello",
	}); !errors.Is(err, contracts.ErrUnavailable) {
		t.Fatalf("expected contracts.ErrUnavailable when unconfigured, got %v", err)
	}
}
