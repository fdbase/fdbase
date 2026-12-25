package kb

import (
	"context"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- Enterprise KB Governance, Taxonomy & Fine-Grained ACL Schemas ---

type ListSpaceGovernanceInput struct {
	Slug            string `path:"slug"`
	LifecycleStatus string `query:"lifecycle_status,omitempty" enum:",draft,in_review,published,deprecated,archived"`
	ReviewState     string `query:"review_state,omitempty" enum:",ok,due_soon,overdue"`
	OwnerID         string `query:"owner_id,omitempty"`
	Tag             string `query:"tag,omitempty"`
	Limit           int    `query:"limit" default:"100"`
	Offset          int    `query:"offset" default:"0"`
}

type ListSpaceGovernanceOutput struct {
	Body struct {
		Space string                `json:"space"`
		Items []modkb.DocGovernance `json:"items"`
	}
}

type FileGovernanceOutput struct {
	Body modkb.DocGovernance
}

type PatchFileGovernanceInput struct {
	Slug string `path:"slug"`
	Path string `query:"path,omitempty"`
	Body struct {
		Path            string               `json:"path,omitempty"`
		OwnerID         *string              `json:"owner_id,omitempty"`
		ReviewCycleDays *int                 `json:"review_cycle_days,omitempty"`
		AuthorityTier   *string              `json:"authority_tier,omitempty" enum:",canonical,standard,reference"`
		Tags            []modkb.FileTagInput `json:"tags,omitempty"`
	}
}

type PublishFileInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path            string `json:"path" minLength:"1"`
		PublishPolicy   string `json:"publish_policy,omitempty" enum:",direct_publish,require_hitl_approval"`
		Note            string `json:"note,omitempty"`
		ReviewCycleDays *int   `json:"review_cycle_days,omitempty"`
		AuthorityTier   string `json:"authority_tier,omitempty" enum:",canonical,standard,reference"`
		OwnerID         string `json:"owner_id,omitempty"`
	}
}

type PublishFileOutput struct {
	Body modkb.PublishDocResult
}

type VerifyFileInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path            string `json:"path" minLength:"1"`
		Note            string `json:"note,omitempty"`
		ReviewCycleDays *int   `json:"review_cycle_days,omitempty"`
	}
}

type DeprecateFileInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path            string `json:"path" minLength:"1"`
		TargetStatus    string `json:"target_status,omitempty" enum:",deprecated,archived"`
		Reason          string `json:"reason,omitempty"`
		RequireApproval *bool  `json:"require_approval,omitempty"`
	}
}

type DeprecateFileOutput struct {
	Body modkb.DeprecateDocResult
}

type ListTaxonomyOutput struct {
	Body struct {
		Space string               `json:"space"`
		Items []modkb.TaxonomyTerm `json:"items"`
	}
}

type CreateTaxonomyInput struct {
	Slug string `path:"slug"`
	Body struct {
		ParentID    string `json:"parent_id,omitempty"`
		Slug        string `json:"slug,omitempty"`
		Name        string `json:"name" minLength:"1"`
		Description string `json:"description,omitempty"`
		SortOrder   int    `json:"sort_order,omitempty"`
	}
}

type TaxonomyTermOutput struct {
	Body modkb.TaxonomyTerm
}

type DeleteTaxonomyInput struct {
	Slug   string `path:"slug"`
	ID     string `query:"id,omitempty"`
	TermID string `query:"term_id,omitempty"`
}

type DeleteResultOutput struct {
	Body struct {
		Deleted bool   `json:"deleted"`
		ID      string `json:"id,omitempty"`
	}
}

type ListACLPoliciesInput struct {
	Slug       string `path:"slug"`
	TargetKind string `query:"target_kind,omitempty" enum:",folder,file"`
	TargetPath string `query:"target_path,omitempty"`
}

type ListACLPoliciesOutput struct {
	Body struct {
		Space string            `json:"space"`
		Items []modkb.ACLPolicy `json:"items"`
	}
}

type UpsertACLPolicyInput struct {
	Slug string `path:"slug"`
	Body struct {
		TargetKind string           `json:"target_kind" enum:"folder,file"`
		TargetPath string           `json:"target_path"`
		Mode       string           `json:"mode" enum:"inherit,restricted"`
		Entries    []modkb.ACLEntry `json:"entries"`
	}
}

type ACLPolicyOutput struct {
	Body modkb.ACLPolicy
}

type DeleteACLPolicyInput struct {
	Slug       string `path:"slug"`
	PolicyID   string `query:"policy_id,omitempty"`
	TargetKind string `query:"target_kind,omitempty" enum:",folder,file"`
	TargetPath string `query:"target_path,omitempty"`
}

func (h *Handler) callerAndSpacePerm(ctx context.Context, spaceID string) (modkb.CallerIdentity, string) {
	caller, hasCaller := modkb.CallerFromContext(ctx)
	if h.Auth == nil {
		return caller, modkb.ACLPermAdmin
	}
	if !hasCaller {
		return caller, ""
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return caller, ""
	}
	perm, err := h.Auth.EffectiveSpacePerm(ctx, p.User.ID, spaceID)
	if err != nil {
		return caller, ""
	}
	return caller, perm
}

func (h *Handler) enforcePathACL(ctx context.Context, spaceID, relPath string, isDir bool, requiredPerm string) (string, error) {
	caller, l1Perm := h.callerAndSpacePerm(ctx, spaceID)
	if h.KBVFS == nil {
		return l1Perm, nil
	}
	eff, err := h.KBVFS.EnforcePathACL(ctx, spaceID, relPath, isDir, caller, l1Perm, requiredPerm)
	if err != nil {
		return "", httpx.MapErr(err)
	}
	return eff, nil
}

func (h *Handler) enforceMoveACL(ctx context.Context, spaceID, fromPath, toPath string) error {
	caller, l1Perm := h.callerAndSpacePerm(ctx, spaceID)
	if h.KBVFS == nil {
		return nil
	}
	if err := h.KBVFS.EnforceMoveACL(ctx, spaceID, fromPath, toPath, caller, l1Perm); err != nil {
		return httpx.MapErr(err)
	}
	return nil
}

func isVFSSearchProvider(provider string) bool {
	p := strings.TrimSpace(provider)
	return p == "" || p == modkb.SourceProviderVFS || p == "kb"
}

func (h *Handler) filterSearchHitsForCaller(ctx context.Context, hits []modkb.SearchHit) []modkb.SearchHit {
	if len(hits) == 0 {
		return hits
	}
	permCache := make(map[string]string)
	out := make([]modkb.SearchHit, 0, len(hits))
	for _, hit := range hits {
		l1Perm, cached := permCache[hit.SpaceID]
		var caller modkb.CallerIdentity
		if !cached {
			caller, l1Perm = h.callerAndSpacePerm(ctx, hit.SpaceID)
			permCache[hit.SpaceID] = l1Perm
		} else {
			caller, _ = modkb.CallerFromContext(ctx)
		}

		relPath := ""
		if hit.AnchorMeta != nil {
			if rp, ok := hit.AnchorMeta["rel_path"].(string); ok {
				relPath = strings.TrimSpace(rp)
			}
		}

		isVFS := isVFSSearchProvider(hit.SourceProvider)
		if !isVFS && relPath == "" {
			// Cross-source non-VFS hits (e.g. ext:git-kb, ext:meetings, ext:calendar, conv)
			// do not live in space_files and are governed by L1 space read permission.
			if auth.PermissionRank(l1Perm) >= auth.PermissionRank(auth.PermRead) {
				out = append(out, hit)
			}
			continue
		}

		// Fail-closed for VFS/path-backed hits: if VFS/ACL service is unavailable, never pass through.
		if h.KBVFS == nil {
			continue
		}
		if relPath == "" && strings.TrimSpace(hit.SourceURI) != "" {
			if parsedURI, uErr := extsdk.ParseURI(hit.SourceURI); uErr == nil {
				if meta, ok := h.KBVFS.LookupSpaceFile(ctx, hit.SpaceID, parsedURI.ResourceID); ok && meta != nil {
					relPath = strings.TrimSpace(meta.RelPath)
				}
			}
		}
		// Fail-closed: if a VFS hit's rel_path cannot be resolved from AnchorMeta or SourceURI,
		// drop the hit rather than bypassing fine-grained intersection ACL.
		if relPath == "" {
			continue
		}
		if _, err := h.KBVFS.EnforcePathACL(ctx, hit.SpaceID, relPath, false, caller, l1Perm, auth.PermRead); err == nil {
			out = append(out, hit)
		}
	}
	return out
}

// filterSearchHitsForPublicChannel enforces DECISIONS #20 / Red Team S3 public-channel visibility
// so context_scope="public" searches NEVER expose or probe restricted documents.
func (h *Handler) filterSearchHitsForPublicChannel(ctx context.Context, spaceID string, hits []modkb.SearchHit) []modkb.SearchHit {
	if len(hits) == 0 {
		return hits
	}
	out := make([]modkb.SearchHit, 0, len(hits))
	for _, hit := range hits {
		relPath := ""
		if hit.AnchorMeta != nil {
			if rp, ok := hit.AnchorMeta["rel_path"].(string); ok {
				relPath = strings.TrimSpace(rp)
			}
		}
		isVFS := isVFSSearchProvider(hit.SourceProvider)
		if !isVFS && relPath == "" {
			if strings.EqualFold(hit.SpaceID, spaceID) {
				out = append(out, hit)
			}
			continue
		}
		if h.KBVFS == nil {
			continue
		}
		if relPath == "" && strings.TrimSpace(hit.SourceURI) != "" {
			if parsedURI, uErr := extsdk.ParseURI(hit.SourceURI); uErr == nil {
				if meta, ok := h.KBVFS.LookupSpaceFile(ctx, hit.SpaceID, parsedURI.ResourceID); ok && meta != nil {
					relPath = strings.TrimSpace(meta.RelPath)
				}
			}
		}
		if relPath == "" {
			continue
		}
		if _, err := h.KBVFS.EnforcePublicChannelPathACL(ctx, hit.SpaceID, relPath, false, auth.PermRead); err == nil {
			out = append(out, hit)
		}
	}
	return out
}

func (h *Handler) registerGovernanceRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-kb-governance",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/governance",
		Summary:     "List enterprise KB document governance records filtered by lifecycle_status, review_state, owner_id, or tag",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *ListSpaceGovernanceInput) (*ListSpaceGovernanceOutput, error) {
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
		items, err := h.KBVFS.ListSpaceGovernance(ctx, sp.Slug, modkb.ListGovernanceFilter{
			LifecycleStatus: in.LifecycleStatus,
			ReviewState:     in.ReviewState,
			OwnerID:         in.OwnerID,
			Tag:             in.Tag,
			Limit:           in.Limit,
			Offset:          in.Offset,
		}, &caller, l1Perm)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListSpaceGovernanceOutput{}
		out.Body.Space = sp.Slug
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-space-file-governance",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/files/governance",
		Summary:     "Get enterprise governance metadata (lifecycle, SLA, owner, tags, ACL scope) for a space document",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *SpaceFilePathInput) (*FileGovernanceOutput, error) {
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
		targetPath := strings.TrimSpace(in.Path)
		if resolvedPath, found := h.KBVFS.ResolveSpaceFilePathByID(ctx, sp.ID, targetPath); found {
			targetPath = resolvedPath
		}
		if _, err := h.enforcePathACL(ctx, sp.ID, targetPath, false, auth.PermRead); err != nil {
			return nil, err
		}
		gov, err := h.KBVFS.GetFileGovernance(ctx, sp.Slug, targetPath)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &FileGovernanceOutput{Body: *gov}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "patch-space-file-governance",
		Method:      http.MethodPatch,
		Path:        "/api/v1/spaces/{slug}/files/governance",
		Summary:     "Update document owner, review cycle SLA, authority tier, and controlled taxonomy tags",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *PatchFileGovernanceInput) (*FileGovernanceOutput, error) {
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
		targetPath := strings.TrimSpace(in.Path)
		if targetPath == "" {
			targetPath = strings.TrimSpace(in.Body.Path)
		}
		if targetPath == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "path is required")
		}
		if _, err := h.enforcePathACL(ctx, sp.ID, targetPath, false, auth.PermWrite); err != nil {
			return nil, err
		}
		gov, err := h.KBVFS.PatchFileGovernance(ctx, sp.Slug, targetPath, modkb.PatchGovernanceInput{
			OwnerID:         in.Body.OwnerID,
			ReviewCycleDays: in.Body.ReviewCycleDays,
			AuthorityTier:   in.Body.AuthorityTier,
			Tags:            in.Body.Tags,
			ReplaceTags:     in.Body.Tags != nil,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &FileGovernanceOutput{Body: *gov}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "publish-space-file",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/files/publish",
		Summary:     "Publish a document directly or initiate L1 HITL kb:doc_publish approval with unified diff",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *PublishFileInput) (*PublishFileOutput, error) {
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
		if _, err := h.enforcePathACL(ctx, sp.ID, in.Body.Path, false, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.KBVFS.PublishDocument(ctx, sp.Slug, httpx.CurrentUserID(ctx), modkb.PublishDocInput{
			Path:            in.Body.Path,
			PublishPolicy:   in.Body.PublishPolicy,
			Note:            in.Body.Note,
			ReviewCycleDays: in.Body.ReviewCycleDays,
			AuthorityTier:   in.Body.AuthorityTier,
			OwnerID:         in.Body.OwnerID,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &PublishFileOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "verify-space-file",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/files/verify",
		Summary:     "Confirm a document is still valid, extend next_review_at, and write an audit log entry",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *VerifyFileInput) (*FileGovernanceOutput, error) {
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
		if _, err := h.enforcePathACL(ctx, sp.ID, in.Body.Path, false, auth.PermWrite); err != nil {
			return nil, err
		}
		actorID := httpx.CurrentUserID(ctx)
		gov, err := h.KBVFS.VerifyDocument(ctx, sp.Slug, actorID, modkb.VerifyDocInput{
			Path:            in.Body.Path,
			Note:            in.Body.Note,
			ReviewCycleDays: in.Body.ReviewCycleDays,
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
				Action:     "kb.doc.verified",
				TargetType: "kb_document",
				TargetID:   gov.FileID,
				Detail: map[string]any{
					"rel_path":       gov.RelPath,
					"review_state":   gov.ReviewState,
					"next_review_at": gov.NextReviewAt,
					"note":           strings.TrimSpace(in.Body.Note),
				},
			})
		}
		return &FileGovernanceOutput{Body: *gov}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deprecate-space-file",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/files/deprecate",
		Summary:     "Deprecate or archive a space document directly or through L1 HITL kb:doc_deprecate approval",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *DeprecateFileInput) (*DeprecateFileOutput, error) {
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
		if _, err := h.enforcePathACL(ctx, sp.ID, in.Body.Path, false, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.KBVFS.DeprecateDocument(ctx, sp.Slug, httpx.CurrentUserID(ctx), modkb.DeprecateDocInput{
			Path:            in.Body.Path,
			TargetStatus:    in.Body.TargetStatus,
			Reason:          in.Body.Reason,
			RequireApproval: in.Body.RequireApproval,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &DeprecateFileOutput{Body: *res}, nil
	})

	// --- Taxonomy Endpoints ---

	huma.Register(api, huma.Operation{
		OperationID: "list-space-kb-taxonomy",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/taxonomy",
		Summary:     "List controlled taxonomy terms in a space",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListTaxonomyOutput, error) {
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
		items, err := h.KBVFS.ListTaxonomyTerms(ctx, sp.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListTaxonomyOutput{}
		out.Body.Space = sp.Slug
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-kb-taxonomy",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/kb/taxonomy",
		Summary:       "Create a controlled taxonomy term inside a space (PermAdmin)",
		Tags:          []string{"KB"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateTaxonomyInput) (*TaxonomyTermOutput, error) {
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
		term, err := h.KBVFS.CreateTaxonomyTerm(ctx, sp.Slug, modkb.CreateTaxonomyTermInput{
			ParentID:    in.Body.ParentID,
			Slug:        in.Body.Slug,
			Name:        in.Body.Name,
			Description: in.Body.Description,
			SortOrder:   in.Body.SortOrder,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TaxonomyTermOutput{Body: *term}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-kb-taxonomy",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/kb/taxonomy",
		Summary:     "Delete a controlled taxonomy term from a space (PermAdmin)",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *DeleteTaxonomyInput) (*DeleteResultOutput, error) {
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
		tid := strings.TrimSpace(in.ID)
		if tid == "" {
			tid = strings.TrimSpace(in.TermID)
		}
		if tid == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "id or term_id query parameter is required")
		}
		if err := h.KBVFS.DeleteTaxonomyTerm(ctx, sp.Slug, tid); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &DeleteResultOutput{}
		out.Body.Deleted = true
		out.Body.ID = tid
		return out, nil
	})

	// --- Fine-Grained Intersection ACL Endpoints ---

	huma.Register(api, huma.Operation{
		OperationID: "list-space-kb-acl",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/acl",
		Summary:     "List folder/document fine-grained ACL policies in a space (PermAdmin)",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *ListACLPoliciesInput) (*ListACLPoliciesOutput, error) {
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
		items, err := h.KBVFS.ListACLPolicies(ctx, sp.Slug, in.TargetKind, in.TargetPath)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListACLPoliciesOutput{}
		out.Body.Space = sp.Slug
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-space-kb-acl",
		Method:      http.MethodPut,
		Path:        "/api/v1/spaces/{slug}/kb/acl",
		Summary:     "Create or replace a folder/document fine-grained ACL policy and reproject allowed_principals (PermAdmin)",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *UpsertACLPolicyInput) (*ACLPolicyOutput, error) {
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
		policy, err := h.KBVFS.UpsertACLPolicy(ctx, sp.Slug, httpx.CurrentUserID(ctx), modkb.UpsertACLPolicyInput{
			TargetKind: in.Body.TargetKind,
			TargetPath: in.Body.TargetPath,
			Mode:       in.Body.Mode,
			Entries:    in.Body.Entries,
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
				Action:     "kb.acl.updated",
				TargetType: "kb_acl_policy",
				TargetID:   policy.ID,
				Detail: map[string]any{
					"target_kind": policy.TargetKind,
					"target_path": policy.TargetPath,
					"mode":        policy.Mode,
					"entry_count": len(policy.Entries),
				},
			})
		}
		return &ACLPolicyOutput{Body: *policy}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-kb-acl",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/kb/acl",
		Summary:     "Delete a folder/document ACL policy (reverting to inherit) and reproject allowed_principals (PermAdmin)",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *DeleteACLPolicyInput) (*DeleteResultOutput, error) {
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
		if err := h.KBVFS.DeleteACLPolicy(ctx, sp.Slug, httpx.CurrentUserID(ctx), in.PolicyID, in.TargetKind, in.TargetPath); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &DeleteResultOutput{}
		out.Body.Deleted = true
		out.Body.ID = strings.TrimSpace(in.PolicyID)
		return out, nil
	})
}
