package providers

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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

// BindApprovalHooksBridge subscribes the Cordis ApprovalHookRegistry to Layer 1
// approval.decided CloudEvents on bus, with LIFO cleanup bound to scope.
func BindApprovalHooksBridge(
	scope *extruntime.Scope,
	bus drivers.EventBus,
	approvalSvc *approvals.Service,
	hooks *extruntime.ApprovalHookRegistry,
) {
	if scope == nil || bus == nil || approvalSvc == nil || hooks == nil {
		return
	}
	sub, err := bus.Subscribe(approvals.EventApprovalDecided, func(evtCtx context.Context, evt drivers.Event) {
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
		if apv, gErr := approvalSvc.Get(evtCtx, data.ApprovalID); gErr == nil {
			hookEvt.Payload = apv.Payload
			if len(apv.ContextSummary) > 0 {
				var summary map[string]any
				if json.Unmarshal(apv.ContextSummary, &summary) == nil {
					if uri, ok := summary["subject_uri"].(string); ok && uri != "" {
						hookEvt.SubjectURI = uri
					}
				}
			}
		}
		if dErr := hooks.Dispatch(evtCtx, hookEvt); dErr != nil {
			slog.Warn("approval hook dispatch failed", "approval_id", data.ApprovalID, "kind", data.Kind, "error", dErr)
		}
	})
	if err != nil {
		slog.Warn("failed to subscribe ApprovalHooks bridge", "error", err)
		return
	}
	scope.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
}
