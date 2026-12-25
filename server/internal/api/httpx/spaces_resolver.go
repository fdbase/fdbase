package httpx

import (
	"strings"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// DefaultSpaceSlugEnterprise is the canonical legacy shared organization space slug.
const DefaultSpaceSlugEnterprise = "org-all"

// DefaultSpaceResolver resolves default workspace space semantics and list convergence
// according to the organization mode (`opc` personal single-space vs `enterprise` shared org-all)
// while keeping all direct `/api/v1/spaces/org-all` routes and `fdb://org-all/...` URIs 100% compatible.
type DefaultSpaceResolver struct{}

// NewDefaultSpaceResolver returns a stateless DefaultSpaceResolver.
func NewDefaultSpaceResolver() DefaultSpaceResolver {
	return DefaultSpaceResolver{}
}

// ResolveDefault picks the authoritative default space for (orgMode, username) from spaces.
//   - ModeOPC: prefers `personal-<username>`, then any `kind == "personal"` space, then `org-all`, then `spaces[0]`.
//   - ModeEnterprise: prefers `org-all`, then first non-personal space, then `spaces[0]`.
func (DefaultSpaceResolver) ResolveDefault(orgMode, username string, spaces []storage.Space) (storage.Space, bool) {
	if len(spaces) == 0 {
		return storage.Space{}, false
	}
	mode := auth.NormalizeMode(orgMode)
	uname := strings.ToLower(strings.TrimSpace(username))

	if mode == auth.ModeOPC {
		if uname != "" {
			wantSlug := "personal-" + uname
			for _, sp := range spaces {
				if sp.Slug == wantSlug {
					return sp, true
				}
			}
		}
		for _, sp := range spaces {
			if sp.Kind == "personal" {
				return sp, true
			}
		}
		for _, sp := range spaces {
			if sp.Slug == DefaultSpaceSlugEnterprise {
				return sp, true
			}
		}
		return spaces[0], true
	}

	// Enterprise mode: prefer org-all, then first non-personal space, then first space.
	for _, sp := range spaces {
		if sp.Slug == DefaultSpaceSlugEnterprise {
			return sp, true
		}
	}
	for _, sp := range spaces {
		if sp.Kind != "personal" {
			return sp, true
		}
	}
	return spaces[0], true
}

// DefaultSpaceSlug returns the slug of the resolved default space, or "" if spaces is empty.
func (r DefaultSpaceResolver) DefaultSpaceSlug(orgMode, username string, spaces []storage.Space) string {
	if sp, ok := r.ResolveDefault(orgMode, username, spaces); ok {
		return sp.Slug
	}
	return ""
}

// ConvergeList returns the mode-appropriate space list for workspace listing endpoints.
// In personal mode (`opc`), when includeAll is false and the caller already has a personal space
// (e.g. `personal-<username>` or `kind == "personal"`), the redundant seeded enterprise `org-all`
// space is omitted from default listings and the default personal space is placed first.
// Direct `/api/v1/spaces/org-all` routes, `include_all=true`, enterprise mode, and single-space
// fallback fixtures without a personal space remain 100% backward compatible.
func (r DefaultSpaceResolver) ConvergeList(orgMode, username string, spaces []storage.Space, includeAll bool) []storage.Space {
	if len(spaces) == 0 {
		return []storage.Space{}
	}
	if includeAll || auth.NormalizeMode(orgMode) != auth.ModeOPC {
		return spaces
	}

	uname := strings.ToLower(strings.TrimSpace(username))
	wantPersonalSlug := ""
	if uname != "" {
		wantPersonalSlug = "personal-" + uname
	}
	hasPersonal := false
	for _, sp := range spaces {
		if sp.Kind == "personal" || (wantPersonalSlug != "" && sp.Slug == wantPersonalSlug) {
			hasPersonal = true
			break
		}
	}
	if !hasPersonal {
		return spaces
	}

	defaultSp, hasDefault := r.ResolveDefault(orgMode, username, spaces)
	out := make([]storage.Space, 0, len(spaces))
	if hasDefault && !(defaultSp.Slug == DefaultSpaceSlugEnterprise && defaultSp.Kind == "enterprise") {
		out = append(out, defaultSp)
	}
	for _, sp := range spaces {
		if sp.Slug == DefaultSpaceSlugEnterprise && sp.Kind == "enterprise" {
			continue
		}
		if hasDefault && sp.ID == defaultSp.ID && sp.Slug == defaultSp.Slug {
			continue
		}
		out = append(out, sp)
	}
	if len(out) == 0 {
		return spaces
	}
	return out
}
