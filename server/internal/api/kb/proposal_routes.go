package kb

import (
	"context"
	"net/http"
	"path"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
)

type ListSpaceKBProposalsInput struct {
	Slug           string `path:"slug"`
	Status         string `query:"status,omitempty" enum:",pending,approved,applied,rejected,superseded,conflict,expired,quarantined"`
	TargetPath     string `query:"target_path,omitempty"`
	TriggerSource  string `query:"trigger_source,omitempty"`
	DigestBatchKey string `query:"digest_batch_key,omitempty"`
	SummaryOnly    bool   `query:"summary_only" default:"false"`
	Limit          int    `query:"limit" default:"50"`
	Offset         int    `query:"offset" default:"0"`
}

type ListSpaceKBProposalsOutput struct {
	Body modkb.ListProposalsResult
}

type CreateSpaceKBProposalInput struct {
	Slug string `path:"slug"`
	Body struct {
		ProposalType    string              `json:"proposal_type,omitempty" enum:",update_doc,create_doc,update_storefront,deprecate_doc,fill_gap,verify_renew"`
		TargetRelPath   string              `json:"target_rel_path" minLength:"1"`
		Title           string              `json:"title" minLength:"1"`
		Rationale       string              `json:"rationale,omitempty"`
		SummaryPoints   []string            `json:"summary_points,omitempty"`
		ProposedContent string              `json:"proposed_content"`
		BaseSHA256      string              `json:"base_sha256,omitempty"`
		EvidenceURIs    []modkb.EvidenceRef `json:"evidence_uris,omitempty"`
		TriggerSource   string              `json:"trigger_source,omitempty"`
		GapID           string              `json:"gap_id,omitempty"`
		DigestBatchKey  string              `json:"digest_batch_key,omitempty"`
	}
}

type KBProposalOutput struct {
	Body modkb.KBProposal
}

type GetSpaceKBProposalInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
}

type DecideSpaceKBProposalInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
	Body struct {
		Decision      string `json:"decision" enum:"approved,rejected,approve,reject"`
		Note          string `json:"note,omitempty"`
		EditedContent string `json:"edited_content,omitempty"`
	}
}

type DecideSpaceKBProposalOutput struct {
	Body modkb.DecideProposalResult
}

type BatchDecideSpaceKBProposalsInput struct {
	Slug string `path:"slug"`
	Body struct {
		ProposalIDs []string `json:"proposal_ids,omitempty"`
		IDs         []string `json:"ids,omitempty"`
		Decision    string   `json:"decision" enum:"approved,rejected,approve,reject"`
		Note        string   `json:"note,omitempty"`
	}
}

type BatchDecideSpaceKBProposalsOutput struct {
	Body modkb.BatchDecideProposalsResult
}

type TriggerGardenerScanInput struct {
	Slug string `path:"slug"`
	Body struct {
		FolderPath     string   `json:"folder_path,omitempty"`
		SourceRelPaths []string `json:"source_rel_paths,omitempty"`
		TargetRelPath  string   `json:"target_rel_path,omitempty"`
	}
}

type TriggerGardenerScanOutput struct {
	Body modkb.GardenerScanResult
}

type CaptureToKBRouteInput struct {
	Slug string `path:"slug"`
	Body struct {
		Title            string `json:"title" minLength:"1"`
		Content          string `json:"content" minLength:"1"`
		TargetFolder     string `json:"target_folder,omitempty"`
		TargetRelPath    string `json:"target_rel_path,omitempty"`
		SourceChannelID  string `json:"source_channel_id,omitempty"`
		SourceMessageRef string `json:"source_message_ref,omitempty"`
		Rationale        string `json:"rationale,omitempty"`
	}
}

func (h *Handler) registerProposalRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-kb-proposals",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/proposals",
		Summary:     "List Living KB update proposals filtered by ACL (quarantined visible only to admins)",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *ListSpaceKBProposalsInput) (*ListSpaceKBProposalsOutput, error) {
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
		res, err := h.KBVFS.ListProposals(ctx, sp.Slug, modkb.ListProposalsFilter{
			Status:         in.Status,
			TargetPath:     in.TargetPath,
			TriggerSource:  in.TriggerSource,
			DigestBatchKey: in.DigestBatchKey,
			SummaryOnly:    in.SummaryOnly,
			Limit:          in.Limit,
			Offset:         in.Offset,
		}, caller, l1Perm)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ListSpaceKBProposalsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "create-space-kb-proposal",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/proposals",
		Summary:     "Create a governed Living KB update proposal with S1/S2/S5 physical security gates",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *CreateSpaceKBProposalInput) (*KBProposalOutput, error) {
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
		if _, aclErr := h.KBVFS.EnforcePathACL(ctx, sp.ID, in.Body.TargetRelPath, false, caller, l1Perm, modkb.ACLPermWrite); aclErr != nil {
			return nil, httpx.MapErr(aclErr)
		}
		uid := httpx.CurrentUserID(ctx)
		prop, err := h.KBVFS.CreateProposal(ctx, sp.Slug, modkb.CreateProposalInput{
			ProposalType:    in.Body.ProposalType,
			TargetRelPath:   in.Body.TargetRelPath,
			Title:           in.Body.Title,
			Rationale:       in.Body.Rationale,
			SummaryPoints:   in.Body.SummaryPoints,
			ProposedContent: in.Body.ProposedContent,
			BaseSHA256:      in.Body.BaseSHA256,
			EvidenceURIs:    in.Body.EvidenceURIs,
			TriggerSource:   in.Body.TriggerSource,
			GapID:           in.Body.GapID,
			DigestBatchKey:  in.Body.DigestBatchKey,
			OriginActorID:   uid,
			CreatedBy:       uid,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &KBProposalOutput{Body: *prop}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-space-kb-proposal",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/proposals/{id}",
		Summary:     "Get a single Living KB update proposal with summary points, diff, and evidence",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *GetSpaceKBProposalInput) (*KBProposalOutput, error) {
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
		prop, err := h.KBVFS.GetProposal(ctx, sp.Slug, in.ID, caller, l1Perm)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &KBProposalOutput{Body: *prop}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "decide-space-kb-proposal",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/proposals/{id}/decide",
		Summary:     "Approve or reject a Living KB update proposal with optimistic locking and anti-self-approval",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *DecideSpaceKBProposalInput) (*DecideSpaceKBProposalOutput, error) {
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
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		uid := httpx.CurrentUserID(ctx)
		res, err := h.KBVFS.DecideProposal(ctx, sp.Slug, in.ID, uid, modkb.DecideProposalInput{
			Decision:         in.Body.Decision,
			Note:             in.Body.Note,
			EditedContent:    in.Body.EditedContent,
			EnforceCallerACL: true,
			Caller:           caller,
			L1SpacePerm:      l1Perm,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Audit != nil && res.Proposal != nil {
			actor := httpx.CurrentActor(ctx)
			h.Audit.Record(ctx, coreops.AuditWriteInput{
				OrgID:      sp.OrgID,
				SpaceID:    sp.ID,
				ActorType:  actor.Type,
				ActorID:    actor.ID,
				Action:     "kb.proposal.decided",
				TargetType: "kb_proposal",
				TargetID:   res.Proposal.ID,
				Detail: map[string]any{
					"decision":        in.Body.Decision,
					"status":          res.Proposal.Status,
					"target_rel_path": res.Proposal.TargetRelPath,
					"conflict":        res.Conflict,
				},
			})
		}
		return &DecideSpaceKBProposalOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "batch-decide-space-kb-proposals",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/proposals/batch-decide",
		Summary:     "Batch approve or reject low/medium-risk proposals strictly scoped to this space (S2 hardened)",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *BatchDecideSpaceKBProposalsInput) (*BatchDecideSpaceKBProposalsOutput, error) {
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
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		ids := in.Body.ProposalIDs
		if len(ids) == 0 {
			ids = in.Body.IDs
		}
		res, err := h.KBVFS.BatchDecideProposals(ctx, sp.Slug, httpx.CurrentUserID(ctx), l1Perm, modkb.BatchDecideProposalsInput{
			ProposalIDs:      ids,
			Decision:         in.Body.Decision,
			Note:             in.Body.Note,
			EnforceCallerACL: true,
			Caller:           caller,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &BatchDecideSpaceKBProposalsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "trigger-space-kb-gardener-scan",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/gardener/scan",
		Summary:     "Immediately run Knowledge Gardener scan (bypassing 5-minute debounce) under S1 Security Lattice",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *TriggerGardenerScanInput) (*TriggerGardenerScanOutput, error) {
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
		normFolder := strings.Trim(strings.TrimSpace(in.Body.FolderPath), "/")
		if normFolder == "." {
			normFolder = ""
		}
		targetPath := strings.TrimSpace(in.Body.TargetRelPath)
		if targetPath == "" {
			if normFolder == "" {
				targetPath = "README.md"
			} else {
				targetPath = path.Join(normFolder, "README.md")
			}
		} else if normFolder == "" {
			if dir := path.Dir(targetPath); dir != "." && dir != "/" {
				normFolder = dir
			}
		}
		if _, aclErr := h.KBVFS.EnforcePathACL(ctx, sp.ID, targetPath, false, caller, l1Perm, modkb.ACLPermWrite); aclErr != nil {
			return nil, httpx.MapErr(aclErr)
		}
		if normFolder != "" {
			if _, aclErr := h.KBVFS.EnforcePathACL(ctx, sp.ID, normFolder, true, caller, l1Perm, modkb.ACLPermRead); aclErr != nil {
				return nil, httpx.MapErr(aclErr)
			}
		}
		for _, srcPath := range in.Body.SourceRelPaths {
			if trimmed := strings.TrimSpace(srcPath); trimmed != "" {
				if _, aclErr := h.KBVFS.EnforcePathACL(ctx, sp.ID, trimmed, false, caller, l1Perm, modkb.ACLPermRead); aclErr != nil {
					return nil, httpx.MapErr(aclErr)
				}
			}
		}
		uid := httpx.CurrentUserID(ctx)
		res, err := h.KBVFS.RunGardenerScan(ctx, sp.Slug, uid, modkb.GardenerScanInput{
			FolderPath:       in.Body.FolderPath,
			SourceRelPaths:   in.Body.SourceRelPaths,
			TargetRelPath:    in.Body.TargetRelPath,
			TriggerSource:    modkb.TriggerSourceSourceUpsert,
			OriginActorID:    uid,
			EnforceCallerACL: true,
			Caller:           caller,
			L1SpacePerm:      l1Perm,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TriggerGardenerScanOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "capture-to-space-kb",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/capture",
		Summary:     "Explicitly capture a conversation conclusion into a pending Living KB update proposal",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *CaptureToKBRouteInput) (*KBProposalOutput, error) {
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
		prop, err := h.KBVFS.CaptureToKnowledgeBase(ctx, sp.Slug, httpx.CurrentUserID(ctx), caller, l1Perm, modkb.CaptureToKBInput{
			Title:            in.Body.Title,
			Content:          in.Body.Content,
			TargetFolder:     in.Body.TargetFolder,
			TargetRelPath:    in.Body.TargetRelPath,
			SourceChannelID:  in.Body.SourceChannelID,
			SourceMessageRef: in.Body.SourceMessageRef,
			Rationale:        in.Body.Rationale,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &KBProposalOutput{Body: *prop}, nil
	})
}
