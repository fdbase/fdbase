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

type PreviewWashRouteInput struct {
	Slug string `path:"slug"`
	Body struct {
		RelPath      string `json:"rel_path" minLength:"1"`
		TargetMode   string `json:"target_mode,omitempty" enum:",auto,markdown,table,summary_card"`
		TargetFolder string `json:"target_folder,omitempty"`
		SheetName    string `json:"sheet_name,omitempty"`
	}
}

type PreviewWashRouteOutput struct {
	Body modkb.WashPreviewResult
}

type CommitWashRouteInput struct {
	Slug string `path:"slug"`
	Body struct {
		SourceRelPath    string               `json:"source_rel_path" minLength:"1"`
		TargetMode       string               `json:"target_mode,omitempty" enum:",markdown,table,summary_card"`
		TargetRelPath    string               `json:"target_rel_path,omitempty"`
		Title            string               `json:"title,omitempty"`
		CleanedMarkdown  string               `json:"cleaned_markdown,omitempty"`
		SummaryPoints    []string             `json:"summary_points,omitempty"`
		SubmitAsProposal bool                 `json:"submit_as_proposal,omitempty"`
		TablePlan        *modkb.TableWashPlan `json:"table_plan,omitempty"`
	}
}

type CommitWashRouteOutput struct {
	Body modkb.WashCommitResult
}

func (h *Handler) registerWashRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "preview-space-kb-wash",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/wash/preview",
		Summary:     "Stage 1 & 2 Wash-on-Ingest preview: extract raw document/sheet, refine or infer deterministic TableWashPlan, and run numeric zero-tampering audit",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *PreviewWashRouteInput) (*PreviewWashRouteOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		res, err := h.KBVFS.PreviewWash(ctx, sp.Slug, caller, l1Perm, modkb.WashPreviewInput{
			RelPath:      in.Body.RelPath,
			TargetMode:   in.Body.TargetMode,
			TargetFolder: in.Body.TargetFolder,
			SheetName:    in.Body.SheetName,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &PreviewWashRouteOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "commit-space-kb-wash",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/wash/commit",
		Summary:     "Stage 3 Wash-on-Ingest commit: materialize confirmed Markdown handbook or Go-normalized native table while archiving original file as read-only evidence",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *CommitWashRouteInput) (*CommitWashRouteOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		res, err := h.KBVFS.CommitWash(ctx, sp.Slug, httpx.CurrentUserID(ctx), caller, l1Perm, modkb.WashCommitInput{
			SourceRelPath:    in.Body.SourceRelPath,
			TargetMode:       in.Body.TargetMode,
			TargetRelPath:    in.Body.TargetRelPath,
			Title:            in.Body.Title,
			CleanedMarkdown:  in.Body.CleanedMarkdown,
			SummaryPoints:    in.Body.SummaryPoints,
			SubmitAsProposal: in.Body.SubmitAsProposal,
			TablePlan:        in.Body.TablePlan,
		})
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
				Action:     "kb.wash.committed",
				TargetType: "space_file",
				TargetID:   res.SourceRelPath,
				Detail: map[string]any{
					"target_mode":     res.TargetMode,
					"target_rel_path": res.TargetRelPath,
					"source_archived": res.SourceArchived,
				},
			})
		}
		return &CommitWashRouteOutput{Body: *res}, nil
	})
}
