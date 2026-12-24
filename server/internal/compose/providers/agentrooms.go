package providers

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// AgentProfileResolver resolves `fdb://<space>/agentrooms/agent/<agent_slug>` URIs
// (and `ext:agentrooms`) with Space ACL and strict cross-space / cross-org IDOR isolation.
type AgentProfileResolver struct {
	Store      storage.Store
	Auth       *auth.Service
	AgentRooms *agentrooms.Service
}

func (r *AgentProfileResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return (uri.Provider == extsdk.URIProviderAgentRooms || uri.Provider == "ext:agentrooms") &&
		uri.Kind == extsdk.URIKindAgent
}

func (r *AgentProfileResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.AgentRooms == nil {
		return nil, nil
	}
	if err := uri.Validate(); err != nil {
		return nil, fmt.Errorf("%w: %v", storage.ErrInvalid, err)
	}
	if strings.IndexByte(uri.ResourceID, '/') >= 0 {
		return nil, fmt.Errorf("%w: invalid agent slug %q", storage.ErrInvalid, uri.ResourceID)
	}

	sp, ok, err := resolveSpaceForURI(ctx, r.Store, r.Auth, uri.Space)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, nil
	}

	orgID := strings.TrimSpace(sp.OrgID)
	if orgID == "" {
		orgID = CurrentOrgID(ctx)
	}

	prof, err := r.AgentRooms.GetProfileBySlug(ctx, orgID, uri.ResourceID)
	if err != nil {
		if errors.Is(err, agentrooms.ErrNotFound) || errors.Is(err, agentrooms.ErrInvalidInput) {
			return nil, nil
		}
		return nil, err
	}

	// Enforce strict cross-org and cross-space IDOR isolation:
	// org-wide profiles (SpaceID == "") are visible within the same org; space-scoped profiles
	// must belong strictly to the URI's resolved space.
	if prof.OrgID != "" && orgID != "" && prof.OrgID != orgID {
		return nil, nil
	}
	if prof.SpaceID != "" && prof.SpaceID != sp.ID {
		return nil, nil
	}

	title := strings.TrimSpace(prof.Name)
	if title == "" {
		title = prof.Slug
	}
	meta := SetResolveRouteHint(map[string]any{
		"profile_id":   prof.ID,
		"slug":         prof.Slug,
		"kind":         prof.Kind,
		"engine":       prof.Engine,
		"billing_mode": prof.BillingMode,
		"model_alias":  prof.ModelAlias,
		"status":       prof.Status,
		"space_id":     prof.SpaceID,
		"org_wide":     prof.SpaceID == "",
	}, fmt.Sprintf("/spaces/%s/agents/%s", sp.Slug, prof.Slug))

	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     title,
		Kind:      extsdk.URIKindAgent,
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		Summary:   TruncateSnippet(prof.PersonaMD, 240),
		Metadata:  meta,
	}, nil
}
