package bootstrap

import (
	"context"
	"testing"

	"github.com/fdbase/fdbase/server/internal/config"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
)

func TestSliceConnectors_InjectsTakeoverSchemaDiscovererAndCleansUpLIFO(t *testing.T) {
	ctx := context.Background()
	container := extruntime.NewContainer()
	tblStore := tables.NewStore(nil)

	// Provide CapTablesStore on RootScope before activating sliceConnectors.
	extruntime.Provide(container.RootScope(), CapTablesStore, tblStore)

	st := &BuiltinBootstrapState{
		Cfg:       config.Config{Port: "0"},
		Container: container,
	}
	pl := sliceConnectors().BuildPlugin(ctx, st)
	if pl == nil {
		t.Fatal("expected non-nil connectors plugin")
	}
	if err := container.Register(pl); err != nil {
		t.Fatalf("Register connectors plugin: %v", err)
	}
	if err := container.ActivatePlugin(ctx, connectors.ModuleSlug); err != nil {
		t.Fatalf("ActivatePlugin(%s): %v", connectors.ModuleSlug, err)
	}
	if tblStore.TakeoverSchemaDiscoverer() == nil {
		t.Fatal("expected sliceConnectors to inject TakeoverSchemaDiscoverer onto CapTablesStore")
	}

	// Deactivating connectors MUST detach the discoverer cleanly in LIFO order.
	if err := container.DeactivatePlugin(ctx, connectors.ModuleSlug); err != nil {
		t.Fatalf("DeactivatePlugin(%s): %v", connectors.ModuleSlug, err)
	}
	if tblStore.TakeoverSchemaDiscoverer() != nil {
		t.Fatal("expected TakeoverSchemaDiscoverer detached after connectors deactivation")
	}
}
