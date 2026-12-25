package spaces

import "github.com/fdbase/fdbase/server/internal/api/httpx"

// DefaultSpaceResolver resolves default workspace space semantics and ModeOPC single-space
// list convergence (SSOT: internal/api/httpx.DefaultSpaceResolver).
type DefaultSpaceResolver = httpx.DefaultSpaceResolver

// NewDefaultSpaceResolver constructs a DefaultSpaceResolver.
func NewDefaultSpaceResolver() DefaultSpaceResolver {
	return httpx.NewDefaultSpaceResolver()
}
