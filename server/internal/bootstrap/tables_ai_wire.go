package bootstrap

import (
	"github.com/fdbase/fdbase/server/internal/compose/tablesaiwire"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

// WireTablesAIExecutor attaches the host Model Gateway AIFieldExecutor onto the Cordis Tables store.
func WireTablesAIExecutor(c *extruntime.Container, gw *gateway.Store) {
	if c == nil || gw == nil {
		return
	}
	if tbl, ok := extruntime.LookupOne(c, CapTablesStore); ok && tbl != nil {
		c.RootScope().Defer(tablesaiwire.AttachGatewayExecutor(tbl, gw))
	}
}
