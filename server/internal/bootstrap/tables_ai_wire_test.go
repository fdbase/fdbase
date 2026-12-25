package bootstrap

import (
	"context"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
)

func TestWireTablesAIExecutor_AttachesAndCleansUpOnShutdown(t *testing.T) {
	c := extruntime.NewContainer()
	tblStore := tables.NewStore(nil)
	extruntime.Provide(c.RootScope(), CapTablesStore, tblStore)

	gw := &gateway.Store{}
	WireTablesAIExecutor(c, gw)

	if tblStore.AIFieldExecutor() == nil {
		t.Fatal("expected WireTablesAIExecutor to attach AIFieldExecutor to CapTablesStore")
	}

	if err := c.Shutdown(context.Background()); err != nil {
		t.Fatalf("Container.Shutdown: %v", err)
	}
	if tblStore.AIFieldExecutor() != nil {
		t.Fatal("expected AIFieldExecutor detached on Container.Shutdown")
	}
}
