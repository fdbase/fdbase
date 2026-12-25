package kb

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
)

type GetSpaceKBHealthInput struct {
	Slug string `path:"slug"`
	Path string `query:"path,omitempty"`
}

type GetSpaceKBHealthOutput struct {
	Body modkb.SpaceKBHealth
}

type ListSpaceKBGapsInput struct {
	Slug   string `path:"slug"`
	Status string `query:"status,omitempty" enum:",open,resolved,dismissed,in_progress,ignored"`
	Limit  int    `query:"limit" default:"50"`
}

type ListSpaceKBGapsOutput struct {
	Body modkb.ListKnowledgeGapsResult
}

type PatchSpaceKBGapInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
	Body struct {
		Status            *string `json:"status,omitempty" enum:",open,resolved,dismissed,in_progress,ignored"`
		ResolvedTargetURI *string `json:"resolved_target_uri,omitempty"`
		PinnedAnswerMD    *string `json:"pinned_answer_md,omitempty"`
	}
}

type PatchSpaceKBGapOutput struct {
	Body modkb.KnowledgeGap
}

func (h *Handler) registerLivingRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-space-kb-health",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/health",
		Summary:     "Get aggregated knowledge base health metrics, freshness rate, and ACL-filtered attention documents",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *GetSpaceKBHealthInput) (*GetSpaceKBHealthOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		health, err := h.KBVFS.GetSpaceKBHealth(ctx, sp.Slug, in.Path, caller, l1Perm)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &GetSpaceKBHealthOutput{Body: *health}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-kb-gaps",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/gaps",
		Summary:     "List k-anonymized knowledge gaps (unique_askers >= 3) for space administrators",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *ListSpaceKBGapsInput) (*ListSpaceKBGapsOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		res, err := h.KBVFS.ListKnowledgeGaps(ctx, sp.Slug, in.Status, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ListSpaceKBGapsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "patch-space-kb-gap",
		Method:      http.MethodPatch,
		Path:        "/api/v1/spaces/{slug}/kb/gaps/{id}",
		Summary:     "Update status, resolved target URI, or pinned answer for a k-anonymized knowledge gap",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *PatchSpaceKBGapInput) (*PatchSpaceKBGapOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		gap, err := h.KBVFS.PatchKnowledgeGap(ctx, sp.Slug, in.ID, modkb.PatchKnowledgeGapInput{
			Status:            in.Body.Status,
			ResolvedTargetURI: in.Body.ResolvedTargetURI,
			PinnedAnswerMD:    in.Body.PinnedAnswerMD,
		}, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Audit != nil {
			actor := httpx.CurrentActor(ctx)
			h.Audit.Record(ctx, coreops.AuditWriteInput{
				OrgID:      sp.OrgID,
				SpaceID:    sp.ID,
				ActorType:  actor.Type,
				ActorID:    actor.ID,
				Action:     "kb.gap.updated",
				TargetType: "kb_knowledge_gap",
				TargetID:   gap.ID,
				Detail: map[string]any{
					"status":              gap.Status,
					"resolved_target_uri": gap.ResolvedTargetURI,
				},
			})
		}
		return &PatchSpaceKBGapOutput{Body: *gap}, nil
	})
}
