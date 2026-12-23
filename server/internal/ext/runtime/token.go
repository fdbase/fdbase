package runtime

import (
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Token is a compile-time type-safe capability identifier (Go 1.26 generics, zero reflection).
// Plugins can either use the built-in platform tokens below or define custom Tokens for
// zero-import cross-plugin composition.
type Token[T any] struct {
	ID      string
	Version string
}

// NewToken constructs a typed capability Token with a canonical ID and major version constraint.
func NewToken[T any](id, version string) Token[T] {
	if version == "" {
		version = "v2"
	}
	return Token[T]{ID: id, Version: version}
}

// Key returns the canonical lookup key for this token.
func (t Token[T]) Key() string {
	if t.Version == "" {
		return t.ID + "@v2"
	}
	return t.ID + "@" + t.Version
}

// Built-in first-class FDBase v2 platform capability tokens.
var (
	CapResourceResolver = Token[extsdk.ResourceResolver]{ID: "fdb.resource.resolver", Version: "v2"}
	CapSearchProvider   = Token[extsdk.SearchProvider]{ID: "fdb.search.provider", Version: "v2"}
	CapToolProvider     = Token[extsdk.ToolProvider]{ID: "fdb.tool.provider", Version: "v2"}
	CapContextProvider  = Token[extsdk.ContextProvider]{ID: "fdb.context.provider", Version: "v2"}
	CapApprovalHook     = Token[extsdk.ApprovalHook]{ID: "fdb.approval.hook", Version: "v2"}
	CapSpaceDeleteHook  = Token[extsdk.SpaceDeleteHook]{ID: "fdb.space.delete_hook", Version: "v2"}
	CapChannelDriver    = Token[extsdk.ChannelDriver]{ID: "fdb.channel.driver", Version: "v2"}
	CapTextProjection   = Token[extsdk.TextProjector]{ID: "fdb.text.projector", Version: "v2"}
	CapUISlot           = Token[extsdk.UISlotContributor]{ID: "fdb.ui.slot", Version: "v2"}
	CapMetricProvider   = Token[MetricProvider]{ID: "fdb.dashboard.metric_provider", Version: "v2"}
)
