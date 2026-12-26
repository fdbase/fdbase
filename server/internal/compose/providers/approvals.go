package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ApprovalsSearchProvider adapts core/approvals.Service into a Cordis SearchProvider.
type ApprovalsSearchProvider struct {
	Approvals *approvals.Service
}

func (p *ApprovalsSearchProvider) SearchProviderName() string { return "approvals" }

func (p *ApprovalsSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Approvals == nil {
		return &extsdk.SearchResponse{}, nil
	}
	sc, ok := SearchScopeFromContext(ctx)
	if !ok || len(sc.AllowedSpaceIDs) == 0 {
		return &extsdk.SearchResponse{}, nil
	}
	limit := sc.PerTypeLimit
	if q.Limit > 0 && q.Limit < limit {
		limit = q.Limit
	}
	if limit <= 0 {
		limit = 12
	}
	apvs, err := p.Approvals.List(ctx, approvals.ListFilter{
		OrgID: sc.OrgID,
		Limit: 100,
	})
	if err != nil {
		return &extsdk.SearchResponse{}, err
	}
	qLower := strings.ToLower(strings.TrimSpace(q.Query))
	hits := make([]extsdk.SearchHit, 0, min(len(apvs), limit))
	for _, apv := range apvs {
		spSlug := sc.DefaultSpaceSlug
		if apv.SpaceID != "" {
			sp, allowed := sc.SpaceByID[apv.SpaceID]
			if !allowed {
				continue
			}
			spSlug = sp.Slug
		} else if sc.ExplicitSpace || !sc.IsAdminOrOwner {
			continue
		}
		title, snippet, searchText := ExtractApprovalSearchText(apv)
		if qLower != "" && !MatchesAny(qLower, title, apv.Kind, apv.Status, snippet, searchText, apv.DecisionNote) {
			continue
		}
		uri := CanonicalURI(spSlug, "approvals", "approval", apv.ID)
		ts := apv.UpdatedAt
		if ts.IsZero() {
			ts = apv.CreatedAt
		}
		meta := SetHitHints(map[string]any{
			"kind":       apv.Kind,
			"status":     apv.Status,
			"risk_level": apv.RiskLevel,
		}, "approvals", apv.ID, apv.SpaceID, fmt.Sprintf("/approvals/%s", apv.ID))
		hits = append(hits, extsdk.SearchHit{
			URI:       uri,
			Title:     title,
			Snippet:   snippet,
			Kind:      "approval",
			Provider:  "approvals",
			SpaceSlug: spSlug,
			UpdatedAt: ts,
			Metadata:  meta,
		})
		if len(hits) >= limit {
			break
		}
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

// ApprovalsResolver resolves `fdb://<space>/approvals/(approval|request)/<id>`.
type ApprovalsResolver struct {
	Store     storage.Store
	Approvals *approvals.Service
}

func (r *ApprovalsResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == "approvals" && (uri.Kind == "approval" || uri.Kind == "request")
}

func (r *ApprovalsResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.Approvals == nil {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}
	orgID := CurrentOrgID(ctx)
	apv, err := r.Approvals.Get(ctx, uri.ResourceID)
	if err != nil || apv.OrgID != orgID || (apv.SpaceID != "" && apv.SpaceID != sp.ID) {
		return nil, nil
	}
	title, snippet, _ := ExtractApprovalSearchText(apv)
	meta := SetResolveRouteHint(map[string]any{
		"approval_id": apv.ID,
		"kind":        apv.Kind,
		"status":      apv.Status,
	}, fmt.Sprintf("/approvals/%s", apv.ID))
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     title,
		Kind:      uri.Kind,
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		Summary:   snippet,
		Metadata:  meta,
	}, nil
}

// ExtractApprovalSearchText builds clean title, snippet, and full-text tokens from an ApprovalRequest.
func ExtractApprovalSearchText(apv approvals.ApprovalRequest) (title, snippet, fullText string) {
	var ctxMap map[string]any
	if len(apv.ContextSummary) > 0 {
		_ = json.Unmarshal(apv.ContextSummary, &ctxMap)
	}
	pickStr := func(keys ...string) string {
		for _, k := range keys {
			if ctxMap == nil {
				break
			}
			if raw, ok := ctxMap[k]; ok && raw != nil {
				if s := strings.TrimSpace(fmt.Sprintf("%v", raw)); s != "" {
					return s
				}
			}
		}
		return ""
	}
	title = pickStr("title", "summary", "action")
	if title == "" {
		title = fmt.Sprintf("Approval (%s)", apv.Kind)
	}
	parts := make([]string, 0, 5)
	for _, k := range []string{"summary", "action", "customer", "customer_name", "reason", "delta", "table_slug"} {
		if ctxMap == nil {
			break
		}
		if raw, ok := ctxMap[k]; ok && raw != nil {
			s := strings.TrimSpace(fmt.Sprintf("%v", raw))
			if s != "" && s != title {
				parts = append(parts, s)
			}
		}
	}
	snippet = TruncateSnippet(strings.Join(parts, " · "), 180)
	if snippet == "" {
		snippet = apv.Status
	}
	allVals := make([]string, 0, len(ctxMap))
	for _, v := range ctxMap {
		if v != nil {
			allVals = append(allVals, fmt.Sprintf("%v", v))
		}
	}
	fullText = strings.Join(allVals, " ")
	return title, snippet, fullText
}

// NewWireApprovalCreator builds the host-side `approval.create` callback for ext/wire Hub.
// It enforces tenant/org/principal scoping and space write ACLs before persisting a real L1
// approval_requests record via core/approvals.Service.
func NewWireApprovalCreator(
	approvalSvc *approvals.Service,
	authSvc *auth.Service,
	store storage.Store,
) func(ctx context.Context, pluginSlug string, req extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error) {
	return func(ctx context.Context, pluginSlug string, req extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error) {
		if approvalSvc == nil {
			return nil, errors.New("host approvals service is unavailable")
		}
		slug := strings.TrimSpace(pluginSlug)
		if slug == "" {
			return nil, errors.New("plugin slug is required for approval creation")
		}
		if err := req.Validate(); err != nil {
			return nil, err
		}
		kind := strings.TrimSpace(req.Kind)
		if !approvals.IsValidKind(kind) {
			return nil, fmt.Errorf("invalid approval kind %q", req.Kind)
		}
		if req.Principal.IsPublicChannelPrincipal() {
			return nil, errors.New("public channel principal cannot create approval requests")
		}

		userID := strings.TrimSpace(req.Principal.UserID)
		reqOrgID := strings.TrimSpace(req.OrgID)
		principalOrgID := strings.TrimSpace(req.Principal.OrgID)
		if reqOrgID != "" && principalOrgID != "" && reqOrgID != principalOrgID {
			return nil, errors.New("cross-organization approval creation forbidden: org_id does not match principal.org_id")
		}
		orgID := reqOrgID
		if orgID == "" {
			orgID = principalOrgID
		}

		var (
			actorUser auth.User
			haveUser  bool
		)
		if authSvc != nil {
			u, err := authSvc.GetUser(ctx, userID)
			if err != nil {
				return nil, fmt.Errorf("resolve principal user %q: %w", userID, err)
			}
			if u.Status != auth.StatusActive {
				return nil, fmt.Errorf("principal user %q is not active", userID)
			}
			if orgID != "" && u.OrgID != orgID {
				return nil, errors.New("cross-organization approval creation forbidden: principal belongs to another organization")
			}
			orgID = u.OrgID
			actorUser = u
			haveUser = true
		}

		spaceID := strings.TrimSpace(req.SpaceID)
		spaceSlug := strings.TrimSpace(req.SpaceSlug)
		if store != nil {
			sp, err := resolveWireApprovalSpace(ctx, store, orgID, spaceID, spaceSlug)
			if err != nil {
				return nil, err
			}
			if orgID != "" && sp.OrgID != orgID {
				return nil, errors.New("cross-organization approval creation forbidden: space belongs to another organization")
			}
			if spaceSlug != "" && spaceSlug != sp.Slug && spaceSlug != sp.ID {
				return nil, fmt.Errorf("space_slug %q does not match space_id %q", spaceSlug, spaceID)
			}
			orgID = sp.OrgID
			spaceID = sp.ID
			spaceSlug = sp.Slug
		} else if spaceID != "" {
			if _, err := uuid.Parse(spaceID); err != nil {
				if spaceSlug != "" && spaceSlug != spaceID {
					return nil, fmt.Errorf("space_slug %q does not match space_id %q", spaceSlug, spaceID)
				}
				spaceSlug = spaceID
				spaceID = ""
			}
		}

		if authSvc != nil && haveUser {
			if spaceID == "" {
				return nil, errors.New("space_id could not be resolved for approval ACL verification")
			}
			allowed, err := authSvc.CanAccessSpace(ctx, actorUser, spaceID, auth.PermWrite)
			if err != nil {
				return nil, fmt.Errorf("verify principal space access: %w", err)
			}
			if !allowed {
				return nil, fmt.Errorf("principal %q lacks write access to space %q", userID, spaceID)
			}
		}

		mergedSummary, err := buildWireApprovalContextSummary(slug, req)
		if err != nil {
			return nil, err
		}

		apv, err := approvalSvc.Create(ctx, approvals.CreateInput{
			OrgID:          orgID,
			SpaceID:        spaceID,
			SpaceSlug:      spaceSlug,
			Kind:           kind,
			ContextSummary: mergedSummary,
			Payload:        req.Payload,
			RequestedBy:    userID,
			ActorType:      "user",
			ActorID:        userID,
		})
		if err != nil {
			return nil, err
		}
		return &extsdk.ApprovalCreateResponse{
			ApprovalID: apv.ID,
			Status:     apv.Status,
		}, nil
	}
}

type spaceByIDLookup interface {
	GetSpaceByID(ctx context.Context, spaceID string) (storage.Space, error)
}

func resolveWireApprovalSpace(ctx context.Context, store storage.Store, orgID, spaceID, spaceSlug string) (storage.Space, error) {
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err == nil {
			if getter, ok := store.(spaceByIDLookup); ok {
				sp, err := getter.GetSpaceByID(ctx, spaceID)
				if err != nil {
					return storage.Space{}, fmt.Errorf("resolve space %q: %w", spaceID, err)
				}
				return sp, nil
			}
			spaces, err := store.ListSpaces(ctx)
			if err != nil {
				return storage.Space{}, fmt.Errorf("list spaces for %q: %w", spaceID, err)
			}
			for _, sp := range spaces {
				if sp.ID == spaceID {
					return sp, nil
				}
			}
			return storage.Space{}, fmt.Errorf("space %q not found", spaceID)
		}
		// Non-UUID opaque space identifier (e.g. plugin passing space slug in both space_id and space_slug).
		if spaceSlug != "" && spaceSlug != spaceID {
			return storage.Space{}, fmt.Errorf("space_slug %q does not match space_id %q", spaceSlug, spaceID)
		}
		sp, err := store.GetSpaceBySlug(ctx, orgID, spaceID)
		if err != nil {
			return storage.Space{}, fmt.Errorf("resolve space %q: %w", spaceID, err)
		}
		return sp, nil
	}
	if spaceSlug != "" {
		sp, err := store.GetSpaceBySlug(ctx, orgID, spaceSlug)
		if err != nil {
			return storage.Space{}, fmt.Errorf("resolve space %q: %w", spaceSlug, err)
		}
		return sp, nil
	}
	return storage.Space{}, errors.New("space_id or space_slug is required")
}

func buildWireApprovalContextSummary(pluginSlug string, req extsdk.ApprovalCreateRequest) (json.RawMessage, error) {
	summary := map[string]any{}
	if trimmed := bytes.TrimSpace(req.ContextSummary); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		if err := json.Unmarshal(trimmed, &summary); err != nil {
			return nil, fmt.Errorf("approval context_summary must be a JSON object: %w", err)
		}
		if summary == nil {
			summary = map[string]any{}
		}
	}
	summary["plugin_slug"] = pluginSlug
	if uri := strings.TrimSpace(req.SubjectURI); uri != "" {
		summary["subject_uri"] = uri
	}
	mappedRisk := mapWireRiskLevel(req.RiskLevel)
	if mappedRisk != "" {
		existing, _ := summary["risk_level"].(string)
		existingNorm := strings.ToLower(strings.TrimSpace(existing))
		if existingNorm == "" {
			summary["risk_level"] = mappedRisk
		} else if req.RiskLevel == extsdk.RiskL3 && existingNorm != approvals.RiskHigh && existingNorm != approvals.RiskCritical {
			// Prevent a plugin from downgrading an L3 high-risk approval inside context_summary.
			summary["risk_level"] = approvals.RiskHigh
		}
	}
	raw, err := json.Marshal(summary)
	if err != nil {
		return nil, fmt.Errorf("marshal approval context_summary: %w", err)
	}
	return raw, nil
}

func mapWireRiskLevel(level extsdk.RiskLevel) string {
	switch level {
	case extsdk.RiskL1:
		return approvals.RiskLow
	case extsdk.RiskL2:
		return approvals.RiskMedium
	case extsdk.RiskL3:
		return approvals.RiskHigh
	default:
		return ""
	}
}

// NewWireApprovalOwnerResolver queries persistent L1 PG `approval_requests.context_summary->>'plugin_slug'`
// so `approval.decided` callbacks survive host restarts and cross-replica HA failovers.
func NewWireApprovalOwnerResolver(approvalSvc *approvals.Service) func(ctx context.Context, approvalID string) (string, string, bool) {
	return func(ctx context.Context, approvalID string) (string, string, bool) {
		if approvalSvc == nil || strings.TrimSpace(approvalID) == "" {
			return "", "", false
		}
		if ctx == nil {
			ctx = context.Background()
		}
		req, err := approvalSvc.Get(ctx, strings.TrimSpace(approvalID))
		if err != nil || len(bytes.TrimSpace(req.ContextSummary)) == 0 {
			return "", "", false
		}
		var summary map[string]any
		if uErr := json.Unmarshal(req.ContextSummary, &summary); uErr != nil || summary == nil {
			return "", "", false
		}
		slug, _ := summary["plugin_slug"].(string)
		slug = strings.TrimSpace(slug)
		if slug == "" {
			return "", "", false
		}
		return slug, strings.TrimSpace(req.OrgID), true
	}
}

// BindApprovalHooksBridge subscribes the Cordis ApprovalHookRegistry to Layer 1
// approval.decided CloudEvents on bus, with async/safe dispatch and LIFO cleanup bound to scope.
func BindApprovalHooksBridge(
	scope *extruntime.Scope,
	bus drivers.EventBus,
	approvalSvc *approvals.Service,
	hooks *extruntime.ApprovalHookRegistry,
) {
	if scope == nil || bus == nil || approvalSvc == nil || hooks == nil {
		return
	}
	bridgeCtx, bridgeCancel := context.WithCancel(context.Background())
	sub, err := bus.Subscribe(approvals.EventApprovalDecided, func(_ context.Context, evt drivers.Event) {
		if hooks.Count() == 0 {
			return
		}
		var data approvals.ApprovalEventData
		if uErr := json.Unmarshal(evt.Data, &data); uErr != nil || data.ApprovalID == "" {
			return
		}
		hookEvt := extsdk.ApprovalEvent{
			ApprovalID: data.ApprovalID,
			Kind:       data.Kind,
			SpaceID:    data.SpaceID,
			SubjectURI: evt.SubjectURI,
			Status:     data.Status,
			ActorID:    data.DecidedBy,
		}
		if data.DecidedAt != nil {
			hookEvt.DecidedAt = *data.DecidedAt
		} else {
			hookEvt.DecidedAt = time.Now().UTC()
		}
		go func(ev extsdk.ApprovalEvent) {
			defer func() {
				if r := recover(); r != nil {
					slog.Error("approval hook dispatch panicked", "approval_id", ev.ApprovalID, "kind", ev.Kind, "panic", r)
				}
			}()
			if bridgeCtx.Err() != nil {
				return
			}
			dispatchCtx, cancel := context.WithTimeout(bridgeCtx, 10*time.Second)
			defer cancel()
			if apv, gErr := approvalSvc.Get(dispatchCtx, ev.ApprovalID); gErr == nil {
				ev.Payload = apv.Payload
				if len(apv.ContextSummary) > 0 {
					var summary map[string]any
					if json.Unmarshal(apv.ContextSummary, &summary) == nil {
						if uri, ok := summary["subject_uri"].(string); ok && uri != "" {
							ev.SubjectURI = uri
						}
					}
				}
			} else {
				slog.Warn("approval hook bridge failed to load approval details", "approval_id", ev.ApprovalID, "kind", ev.Kind, "error", gErr)
			}
			if dErr := hooks.Dispatch(dispatchCtx, ev); dErr != nil {
				slog.Warn("approval hook dispatch failed", "approval_id", ev.ApprovalID, "kind", ev.Kind, "error", dErr)
			}
		}(hookEvt)
	})
	if err != nil {
		bridgeCancel()
		slog.Warn("failed to subscribe ApprovalHooks bridge", "error", err)
		return
	}
	scope.Defer(func(context.Context) error {
		sub.Unsubscribe()
		bridgeCancel()
		return nil
	})
}
