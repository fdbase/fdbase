package approvals

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// StagedBatchLister is an optional Layer 3 callback (wired from mod-tables when active)
// that appends pending table diff-staging batches to the unified approvals inbox summary.
type StagedBatchLister func(ctx context.Context, orgID string, spaceByID map[string]string, limit int) []StagedBatchInboxItem

// Handler exposes pure Layer 1 HITL Approvals HTTP endpoints.
type Handler struct {
	PublicURL         string
	Auth              *auth.Service
	Store             storage.Store
	Approvals         *approvals.Service
	ListStagedBatches StagedBatchLister
	HA                *ha.ControlBus
	Jobs              *platformjobs.WorkerPool
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

type ListApprovalsInput struct {
	Status    string `query:"status"`
	SpaceSlug string `query:"space_slug"`
	Kind      string `query:"kind"`
	Risk      string `query:"risk"`
	Q         string `query:"q"`
	Sort      string `query:"sort"`
	Limit     int    `query:"limit" default:"50"`
	Offset    int    `query:"offset" default:"0"`
}

type ListApprovalsOutput struct {
	Body struct {
		Items     []approvals.ApprovalRequest `json:"items"`
		Total     int64                       `json:"total"`
		Counts    approvals.ApprovalCounts    `json:"counts"`
		CanDecide bool                        `json:"can_decide"`
	}
}

type ApprovalTimelineOutput struct {
	Body struct {
		Items []approvals.ApprovalTimelineEvent `json:"items"`
	}
}

type StagedBatchInboxItem struct {
	ID          string    `json:"id"`
	TableID     string    `json:"table_id"`
	TableName   string    `json:"table_name"`
	TableSlug   string    `json:"table_slug"`
	SpaceID     string    `json:"space_id"`
	SpaceSlug   string    `json:"space_slug"`
	SummaryText string    `json:"summary_text"`
	ExtractMode string    `json:"extract_mode"`
	RowCount    int       `json:"row_count"`
	CreatedAt   time.Time `json:"created_at"`
	ExpiresAt   time.Time `json:"expires_at"`
	URI         string    `json:"uri"`
}

type ApprovalInboxSummaryOutput struct {
	Body struct {
		Counts        approvals.ApprovalCounts `json:"counts"`
		StagedBatches []StagedBatchInboxItem   `json:"staged_batches"`
		CanDecide     bool                     `json:"can_decide"`
	}
}

type ApprovalCountInput struct {
	Status    string `query:"status" default:"pending"`
	SpaceSlug string `query:"space_slug"`
}

type ApprovalCountOutput struct {
	Body struct {
		Count     int64 `json:"count"`
		Pending   int64 `json:"pending"`
		Approved  int64 `json:"approved"`
		Rejected  int64 `json:"rejected"`
		Expired   int64 `json:"expired"`
		Cancelled int64 `json:"cancelled"`
		Total     int64 `json:"total"`
	}
}

type ApprovalOutput struct {
	Body approvals.ApprovalRequest
}

type CreateApprovalInput struct {
	Body struct {
		SpaceID        string         `json:"space_id,omitempty"`
		SpaceSlug      string         `json:"space_slug,omitempty"`
		ConversationID string         `json:"conversation_id,omitempty"`
		RunID          string         `json:"run_id,omitempty"`
		Kind           string         `json:"kind,omitempty"`
		Action         string         `json:"action,omitempty"`
		Summary        string         `json:"summary,omitempty"`
		ContextSummary map[string]any `json:"context_summary,omitempty"`
		Payload        map[string]any `json:"payload,omitempty"`
	}
}

type CreateApprovalOutput struct {
	Body struct {
		ApprovalID string                    `json:"approval_id"`
		Status     string                    `json:"status"`
		Approval   approvals.ApprovalRequest `json:"approval"`
		Card       *extsdk.AbstractCardIR    `json:"card,omitempty"`
	}
}

type DecideApprovalInput struct {
	ID   string `path:"id"`
	Body struct {
		Decision string `json:"decision" minLength:"1"`
		Note     string `json:"note,omitempty"`
		Reason   string `json:"reason,omitempty"`
	}
}

type DecideApprovalOutput struct {
	Body struct {
		ID       string                    `json:"id"`
		Status   string                    `json:"status"`
		Approval approvals.ApprovalRequest `json:"approval"`
	}
}

type BatchDecideApprovalsInput struct {
	Body struct {
		IDs           []string `json:"ids" minItems:"1"`
		Decision      string   `json:"decision" minLength:"1"`
		Note          string   `json:"note,omitempty"`
		Reason        string   `json:"reason,omitempty"`
		AllowHighRisk bool     `json:"allow_high_risk,omitempty"`
	}
}

type BatchDecideApprovalsOutput struct {
	Body approvals.BatchDecideResult
}

type ImpactSummaryInput struct {
	Days int `query:"days" default:"7"`
}

type ImpactSummaryOutput struct {
	Body struct {
		OrgID               string    `json:"org_id"`
		Days                int       `json:"days"`
		Since               time.Time `json:"since"`
		DocsProcessed       int64     `json:"docs_processed"`
		DocumentsProcessed  int64     `json:"documents_processed"`
		ExceptionsBlocked   int64     `json:"exceptions_blocked"`
		RisksBlocked        int64     `json:"risks_blocked"`
		ApprovalsCreated    int64     `json:"approvals_created"`
		ApprovalsDecided    int64     `json:"approvals_decided"`
		ApprovalsApproved   int64     `json:"approvals_approved"`
		ApprovalsRejected   int64     `json:"approvals_rejected"`
		PendingApprovals    int64     `json:"pending_approvals"`
		AIDraftsAccepted    int64     `json:"ai_drafts_accepted"`
		AIDraftsEdited      int64     `json:"ai_drafts_edited"`
		EstimatedHoursSaved float64   `json:"estimated_hours_saved"`
		TotalAuditEvents    int64     `json:"total_audit_events"`
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-approvals",
		Method:      http.MethodGet,
		Path:        "/api/v1/approvals",
		Summary:     "List unified 0-memory HITL approval requests",
		Tags:        []string{"Approvals"},
	}, func(ctx context.Context, in *ListApprovalsInput) (*ListApprovalsOutput, error) {
		canDecide := true
		callerID := httpx.CurrentUserID(ctx)
		if h.Auth != nil {
			canDecide = false
			if p, ok := auth.PrincipalFromContext(ctx); ok && (p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin) {
				canDecide = true
			}
		}
		if h.Approvals == nil {
			out := &ListApprovalsOutput{}
			out.Body.Items = []approvals.ApprovalRequest{}
			out.Body.CanDecide = canDecide
			return out, nil
		}
		if slug := strings.TrimSpace(in.SpaceSlug); slug != "" && h.Auth != nil && h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), slug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
		}
		restrictSpaces, allowedSpaceIDs, err := h.resolveSpaceAccessFilter(ctx)
		if err != nil {
			return nil, err
		}
		items, total, counts, err := h.Approvals.ListWithMeta(ctx, approvals.ListFilter{
			OrgID:               httpx.CurrentOrgID(ctx),
			SpaceSlug:           strings.TrimSpace(in.SpaceSlug),
			AllowedSpaceIDs:     allowedSpaceIDs,
			RestrictSpaceAccess: restrictSpaces,
			Status:              strings.TrimSpace(in.Status),
			Kind:                strings.TrimSpace(in.Kind),
			Risk:                strings.TrimSpace(in.Risk),
			Query:               strings.TrimSpace(in.Q),
			Sort:                strings.TrimSpace(in.Sort),
			Limit:               in.Limit,
			Offset:              in.Offset,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []approvals.ApprovalRequest{}
		}
		for i := range items {
			selfHighRisk := callerID != "" && strings.EqualFold(items[i].RequestedBy, callerID) && approvals.IsHighRisk(items[i].RiskLevel)
			items[i].CanDecide = canDecide && items[i].Status == approvals.StatusPending && !selfHighRisk
			items[i].CanCancel = items[i].Status == approvals.StatusPending &&
				(canDecide || (callerID != "" && items[i].RequestedBy == callerID))
		}
		out := &ListApprovalsOutput{}
		out.Body.Items = items
		out.Body.Total = total
		out.Body.Counts = counts
		out.Body.CanDecide = canDecide
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "count-approvals",
		Method:      http.MethodGet,
		Path:        "/api/v1/approvals/count",
		Summary:     "Lightweight approval count endpoint backed by SQL COUNT(*) without loading full approval payloads",
		Tags:        []string{"Approvals"},
	}, func(ctx context.Context, in *ApprovalCountInput) (*ApprovalCountOutput, error) {
		out := &ApprovalCountOutput{}
		if h.Approvals == nil {
			return out, nil
		}
		if slug := strings.TrimSpace(in.SpaceSlug); slug != "" && h.Auth != nil && h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), slug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
		}
		restrictSpaces, allowedSpaceIDs, err := h.resolveSpaceAccessFilter(ctx)
		if err != nil {
			return nil, err
		}
		_, _, counts, err := h.Approvals.ListWithMeta(ctx, approvals.ListFilter{
			OrgID:               httpx.CurrentOrgID(ctx),
			SpaceSlug:           strings.TrimSpace(in.SpaceSlug),
			AllowedSpaceIDs:     allowedSpaceIDs,
			RestrictSpaceAccess: restrictSpaces,
			Limit:               1,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out.Body.Pending = counts.Pending
		out.Body.Approved = counts.Approved
		out.Body.Rejected = counts.Rejected
		out.Body.Expired = counts.Expired
		out.Body.Cancelled = counts.Cancelled
		out.Body.Total = counts.Total
		switch strings.ToLower(strings.TrimSpace(in.Status)) {
		case approvals.StatusApproved:
			out.Body.Count = counts.Approved
		case approvals.StatusRejected:
			out.Body.Count = counts.Rejected
		case approvals.StatusExpired:
			out.Body.Count = counts.Expired
		case approvals.StatusCancelled:
			out.Body.Count = counts.Cancelled
		case "", approvals.StatusPending:
			out.Body.Count = counts.Pending
		default:
			out.Body.Count = counts.Total
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-approval-inbox-summary",
		Method:      http.MethodGet,
		Path:        "/api/v1/approvals/inbox-summary",
		Summary:     "Unified inbox summary aggregating HITL approval counts and pending table AI staged batches",
		Tags:        []string{"Approvals"},
	}, func(ctx context.Context, _ *struct{}) (*ApprovalInboxSummaryOutput, error) {
		out := &ApprovalInboxSummaryOutput{}
		out.Body.StagedBatches = []StagedBatchInboxItem{}
		canDecide := true
		if h.Auth != nil {
			canDecide = false
			if p, ok := auth.PrincipalFromContext(ctx); ok && (p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin) {
				canDecide = true
			}
		}
		out.Body.CanDecide = canDecide
		orgID := httpx.CurrentOrgID(ctx)
		if h.Approvals != nil {
			restrictSpaces, allowedSpaceIDs, err := h.resolveSpaceAccessFilter(ctx)
			if err != nil {
				return nil, err
			}
			if _, _, counts, err := h.Approvals.ListWithMeta(ctx, approvals.ListFilter{
				OrgID:               orgID,
				AllowedSpaceIDs:     allowedSpaceIDs,
				RestrictSpaceAccess: restrictSpaces,
				Limit:               1,
			}); err == nil {
				out.Body.Counts = counts
			}
		}
		if h.ListStagedBatches != nil && h.Store != nil {
			accessible, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
			if err == nil && len(accessible) > 0 {
				spaceByID := make(map[string]string, len(accessible))
				for _, sp := range accessible {
					spaceByID[sp.ID] = sp.Slug
				}
				if items := h.ListStagedBatches(ctx, orgID, spaceByID, 20); len(items) > 0 {
					out.Body.StagedBatches = append(out.Body.StagedBatches, items...)
				}
			}
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-approval-timeline",
		Method:      http.MethodGet,
		Path:        "/api/v1/approvals/{id}/timeline",
		Summary:     "Fetch chronological audit timeline for an approval request",
		Tags:        []string{"Approvals"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ApprovalTimelineOutput, error) {
		if h.Approvals == nil {
			return &ApprovalTimelineOutput{Body: struct {
				Items []approvals.ApprovalTimelineEvent `json:"items"`
			}{Items: []approvals.ApprovalTimelineEvent{}}}, nil
		}
		req, err := h.Approvals.Get(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil {
			if req.OrgID != "" && req.OrgID != httpx.CurrentOrgID(ctx) {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "approval not found")
			}
			if req.SpaceID != "" {
				if err := httpx.CheckSpacePermission(ctx, h.Auth, req.SpaceID, auth.PermRead); err != nil {
					return nil, err
				}
			}
		}
		events, err := h.Approvals.GetTimeline(ctx, req.OrgID, req.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if events == nil {
			events = []approvals.ApprovalTimelineEvent{}
		}
		out := &ApprovalTimelineOutput{}
		out.Body.Items = events
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-approval",
		Method:      http.MethodGet,
		Path:        "/api/v1/approvals/{id}",
		Summary:     "Get a single HITL approval request",
		Tags:        []string{"Approvals"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ApprovalOutput, error) {
		if h.Approvals == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "approvals service unavailable")
		}
		req, err := h.Approvals.Get(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil {
			if req.OrgID != "" && req.OrgID != httpx.CurrentOrgID(ctx) {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "approval not found")
			}
			if req.SpaceID != "" {
				if err := httpx.CheckSpacePermission(ctx, h.Auth, req.SpaceID, auth.PermRead); err != nil {
					return nil, err
				}
			}
		}
		return &ApprovalOutput{Body: req}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-approval",
		Method:        http.MethodPost,
		Path:          "/api/v1/approvals",
		Summary:       "Create a pending L3 HITL approval request (returns HTTP 202 Accepted for CLI exit code 10)",
		Tags:          []string{"Approvals"},
		DefaultStatus: http.StatusAccepted,
	}, func(ctx context.Context, in *CreateApprovalInput) (*CreateApprovalOutput, error) {
		if h.Approvals == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "approvals service requires PostgreSQL backend")
		}
		kind := strings.TrimSpace(in.Body.Kind)
		if !approvals.IsValidKind(kind) {
			kind = approvals.KindToolL3
		}
		spaceID := strings.TrimSpace(in.Body.SpaceID)
		spaceSlug := strings.TrimSpace(in.Body.SpaceSlug)
		if spaceID == "" && spaceSlug == "" {
			spaceSlug = "org-all"
		}
		if h.Auth != nil {
			resolvedSpaceID, err := httpx.ResolveSpaceID(ctx, h.Store, spaceID, spaceSlug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if resolvedSpaceID != "" {
				spaceID = resolvedSpaceID
				if err := httpx.CheckSpacePermission(ctx, h.Auth, resolvedSpaceID, auth.PermWrite); err != nil {
					return nil, err
				}
			} else if _, err := httpx.RequireMemberOrWriteAccess(ctx, h.Auth, h.Store); err != nil {
				return nil, err
			}
		}

		ctxSummary := make(map[string]any)
		for k, v := range in.Body.ContextSummary {
			ctxSummary[k] = v
		}
		if strings.TrimSpace(in.Body.Action) != "" {
			ctxSummary["action"] = strings.TrimSpace(in.Body.Action)
		}
		if strings.TrimSpace(in.Body.Summary) != "" {
			ctxSummary["summary"] = strings.TrimSpace(in.Body.Summary)
			if _, ok := ctxSummary["title"]; !ok {
				ctxSummary["title"] = strings.TrimSpace(in.Body.Summary)
			}
		}
		ctxRaw, _ := json.Marshal(ctxSummary)
		payloadMap := in.Body.Payload
		if payloadMap == nil {
			payloadMap = map[string]any{}
		}
		if strings.TrimSpace(in.Body.Action) != "" {
			payloadMap["action"] = strings.TrimSpace(in.Body.Action)
		}
		payloadRaw, _ := json.Marshal(payloadMap)

		meta := httpx.MetaFromContext(ctx)
		uid := httpx.CurrentUserID(ctx)
		created, err := h.Approvals.Create(ctx, approvals.CreateInput{
			OrgID:          httpx.CurrentOrgID(ctx),
			SpaceID:        spaceID,
			SpaceSlug:      spaceSlug,
			ConversationID: strings.TrimSpace(in.Body.ConversationID),
			RunID:          strings.TrimSpace(in.Body.RunID),
			Kind:           kind,
			ContextSummary: ctxRaw,
			Payload:        payloadRaw,
			RequestedBy:    uid,
			ActorType:      "user",
			ActorID:        uid,
			IPAddr:         meta.ClientIP,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		card, _ := h.Approvals.BuildAbstractCard(created, h.PublicURL)
		out := &CreateApprovalOutput{}
		out.Body.ApprovalID = created.ID
		out.Body.Status = created.Status
		out.Body.Approval = created
		out.Body.Card = card
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "decide-approval",
		Method:      http.MethodPost,
		Path:        "/api/v1/approvals/{id}/decide",
		Summary:     "Atomically approve or reject a pending HITL approval request (409 Conflict if already decided)",
		Tags:        []string{"Approvals"},
	}, func(ctx context.Context, in *DecideApprovalInput) (*DecideApprovalOutput, error) {
		if h.Approvals == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "approvals service requires PostgreSQL backend")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if h.Auth != nil {
			existing, getErr := h.Approvals.Get(ctx, in.ID)
			if getErr != nil {
				return nil, httpx.MapErr(getErr)
			}
			if existing.OrgID != "" && existing.OrgID != p.Org.ID {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "approval not found")
			}
		}
		decision := strings.ToLower(strings.TrimSpace(in.Body.Decision))
		switch decision {
		case "approve":
			decision = approvals.DecisionApproved
		case "reject":
			decision = approvals.DecisionRejected
		}
		note := strings.TrimSpace(in.Body.Note)
		if note == "" {
			note = strings.TrimSpace(in.Body.Reason)
		}
		updated, err := h.Approvals.Decide(ctx, in.ID, httpx.CurrentUserID(ctx), decision, note)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.dispatchDecisionSideEffects(ctx, updated, decision, note)
		out := &DecideApprovalOutput{}
		out.Body.ID = updated.ID
		out.Body.Status = updated.Status
		out.Body.Approval = updated
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "cancel-approval",
		Method:      http.MethodPost,
		Path:        "/api/v1/approvals/{id}/cancel",
		Summary:     "Cancel a pending HITL approval request (requester or admin/owner)",
		Tags:        []string{"Approvals"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*DecideApprovalOutput, error) {
		if h.Approvals == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "approvals service requires PostgreSQL backend")
		}
		existing, err := h.Approvals.Get(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil {
			p, ok := auth.PrincipalFromContext(ctx)
			if !ok {
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
			}
			if existing.OrgID != "" && existing.OrgID != p.Org.ID {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "approval not found")
			}
			isAdmin := p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
			isRequester := existing.RequestedBy != "" && existing.RequestedBy == p.User.ID
			if !isAdmin && !isRequester {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only the requester or an admin/owner may cancel this approval")
			}
		}
		cancelled, err := h.Approvals.Cancel(ctx, in.ID, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.dispatchDecisionSideEffects(ctx, cancelled, cancelled.Status, cancelled.DecisionNote)
		out := &DecideApprovalOutput{}
		out.Body.ID = cancelled.ID
		out.Body.Status = cancelled.Status
		out.Body.Approval = cancelled
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "batch-decide-approvals",
		Method:      http.MethodPost,
		Path:        "/api/v1/approvals/batch-decide",
		Summary:     "Batch approve or reject low/medium-risk pending HITL approvals (high-risk items require individual review)",
		Tags:        []string{"Approvals"},
	}, func(ctx context.Context, in *BatchDecideApprovalsInput) (*BatchDecideApprovalsOutput, error) {
		if h.Approvals == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "approvals service requires PostgreSQL backend")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		note := strings.TrimSpace(in.Body.Note)
		if note == "" {
			note = strings.TrimSpace(in.Body.Reason)
		}
		res, err := h.Approvals.BatchDecide(ctx, approvals.BatchDecideInput{
			OrgID:         p.Org.ID,
			IDs:           in.Body.IDs,
			Actor:         httpx.CurrentUserID(ctx),
			Decision:      in.Body.Decision,
			Note:          note,
			AllowHighRisk: false, // Never allow client-controlled bypass of high-risk individual review.
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		for _, item := range res.Results {
			if item.OK && item.Approval != nil {
				h.dispatchDecisionSideEffects(ctx, *item.Approval, res.Decision, note)
			}
		}
		return &BatchDecideApprovalsOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-impact-summary",
		Method:      http.MethodGet,
		Path:        "/api/v1/audit/impact-summary",
		Summary:     "Aggregate boss ROI / Business Impact metrics from partitioned audit_logs",
		Tags:        []string{"Approvals"},
	}, func(ctx context.Context, in *ImpactSummaryInput) (*ImpactSummaryOutput, error) {
		days := in.Days
		if days <= 0 {
			days = 7
		}
		out := &ImpactSummaryOutput{}
		if h.Approvals == nil {
			out.Body.OrgID = httpx.CurrentOrgID(ctx)
			out.Body.Days = days
			out.Body.Since = time.Now().UTC().AddDate(0, 0, -days)
			return out, nil
		}
		sum, err := h.Approvals.ImpactSummary(ctx, httpx.CurrentOrgID(ctx), days)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out.Body.OrgID = sum.OrgID
		out.Body.Days = sum.Days
		out.Body.Since = sum.Since
		out.Body.DocsProcessed = sum.DocumentsProcessed
		out.Body.DocumentsProcessed = sum.DocumentsProcessed
		out.Body.ExceptionsBlocked = sum.RisksBlocked
		out.Body.RisksBlocked = sum.RisksBlocked
		out.Body.ApprovalsCreated = sum.ApprovalsCreated
		out.Body.ApprovalsDecided = sum.ApprovalsDecided
		out.Body.ApprovalsApproved = sum.ApprovalsApproved
		out.Body.ApprovalsRejected = sum.ApprovalsRejected
		out.Body.PendingApprovals = sum.PendingApprovals
		out.Body.AIDraftsAccepted = sum.AIDraftsAccepted
		out.Body.AIDraftsEdited = sum.AIDraftsEdited
		out.Body.EstimatedHoursSaved = sum.EstimatedHoursSaved
		out.Body.TotalAuditEvents = sum.TotalAuditEvents
		return out, nil
	})
}

func (h *Handler) resolveSpaceAccessFilter(ctx context.Context) (bool, []string, error) {
	if h.Auth == nil || h.Store == nil {
		return false, nil, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok || p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin {
		return false, nil, nil
	}
	accessible, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
	if err != nil {
		return true, nil, err
	}
	ids := make([]string, 0, len(accessible))
	for _, sp := range accessible {
		if sp.ID != "" {
			ids = append(ids, sp.ID)
		}
	}
	return true, ids, nil
}

func (h *Handler) dispatchDecisionSideEffects(
	ctx context.Context,
	updated approvals.ApprovalRequest,
	_ string,
	note string,
) {
	baseCtx := context.Background()
	if ctx != nil {
		baseCtx = context.WithoutCancel(ctx)
	}
	// Note: QueueHITLResume persistence is already enqueued atomically inside the
	// approvals.Service.Decide / Cancel PostgreSQL transaction via jobs.EnqueueTx.
	if h.HA != nil {
		evData, _ := json.Marshal(approvals.ApprovalEventData{
			ApprovalID: updated.ID,
			OrgID:      updated.OrgID,
			SpaceID:    updated.SpaceID,
			Kind:       updated.Kind,
			Status:     updated.Status,
		})
		pubCtx, cancelPub := context.WithTimeout(baseCtx, 2*time.Second)
		if pubErr := h.HA.Publish(pubCtx, ha.ControlSignal{
			Type:       ha.EventApprovalDecided,
			OrgID:      updated.OrgID,
			ApprovalID: updated.ID,
			Decision:   updated.Status,
			Reason:     note,
			Data:       evData,
		}); pubErr != nil {
			slog.Warn("failed to broadcast approval_decided control signal", "approval_id", updated.ID, "error", pubErr)
		}
		cancelPub()
	}
}
