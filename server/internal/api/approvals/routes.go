package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/samples"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, samples.ErrUnknownKit):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, samples.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		default:
			return 0, ""
		}
	})
}

// Handler exposes Approvals & Sample Kits HTTP endpoints.
type Handler struct {
	PublicURL  string
	Auth       *auth.Service
	Store      storage.Store
	Approvals  *approvals.Service
	Tables     *tables.Store
	KBVFS      *kb.VFSService
	KBRefinery *kb.RefineryService
	HA         *ha.ControlBus
	Jobs       *platformjobs.WorkerPool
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

type ListSamplesOutput struct {
	Body struct {
		Items []samples.SampleKitInfo `json:"items"`
	}
}

type InstallSampleInput struct {
	Slug string `path:"slug"`
	Kit  string `path:"kit"`
}

type InstallSampleOutput struct {
	Body struct {
		Installed          bool     `json:"installed"`
		AlreadyInstalled   bool     `json:"already_installed"`
		KitID              string   `json:"kit_id"`
		SpaceID            string   `json:"space_id,omitempty"`
		SpaceSlug          string   `json:"space_slug"`
		TablesCreated      int      `json:"tables_created"`
		FilesCreated       int      `json:"files_created"`
		ApprovalsCreated   int      `json:"approvals_created"`
		FilesWritten       []string `json:"files_written"`
		TableID            string   `json:"table_id"`
		TableSlug          string   `json:"table_slug"`
		RecordsSeeded      int      `json:"records_seeded"`
		ApprovalID         string   `json:"approval_id"`
		LowMarginHighlight bool     `json:"low_margin_highlight"`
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
		items, total, counts, err := h.Approvals.ListWithMeta(ctx, approvals.ListFilter{
			OrgID:     httpx.CurrentOrgID(ctx),
			SpaceSlug: strings.TrimSpace(in.SpaceSlug),
			Status:    strings.TrimSpace(in.Status),
			Kind:      strings.TrimSpace(in.Kind),
			Risk:      strings.TrimSpace(in.Risk),
			Query:     strings.TrimSpace(in.Q),
			Sort:      strings.TrimSpace(in.Sort),
			Limit:     in.Limit,
			Offset:    in.Offset,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && len(items) > 0 {
			if p, ok := auth.PrincipalFromContext(ctx); ok && p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
				allowedSpaces, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
				if err != nil {
					return nil, err
				}
				allowedIDs := make(map[string]struct{}, len(allowedSpaces))
				for _, sp := range allowedSpaces {
					allowedIDs[sp.ID] = struct{}{}
				}
				filtered := make([]approvals.ApprovalRequest, 0, len(items))
				for _, item := range items {
					if item.SpaceID == "" {
						continue
					}
					if _, ok := allowedIDs[item.SpaceID]; ok {
						filtered = append(filtered, item)
					}
				}
				items = filtered
				total = int64(len(filtered))
			}
		}
		if items == nil {
			items = []approvals.ApprovalRequest{}
		}
		for i := range items {
			items[i].CanDecide = canDecide && items[i].Status == approvals.StatusPending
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
		_, _, counts, err := h.Approvals.ListWithMeta(ctx, approvals.ListFilter{
			OrgID:     httpx.CurrentOrgID(ctx),
			SpaceSlug: strings.TrimSpace(in.SpaceSlug),
			Limit:     1,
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
			if _, _, counts, err := h.Approvals.ListWithMeta(ctx, approvals.ListFilter{OrgID: orgID, Limit: 1}); err == nil {
				out.Body.Counts = counts
			}
		}
		if h.Tables != nil && h.Store != nil {
			accessible, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
			if err == nil && len(accessible) > 0 {
				spaceByID := make(map[string]string, len(accessible))
				for _, sp := range accessible {
					spaceByID[sp.ID] = sp.Slug
				}
				if tbls, err := h.Tables.ListTables(ctx, tables.ListTablesFilter{OrgID: orgID}); err == nil {
					for _, tbl := range tbls {
						spSlug, ok := spaceByID[tbl.SpaceID]
						if !ok {
							continue
						}
						batches, bErr := h.Tables.ListStagedBatches(ctx, tbl.ID)
						if bErr != nil {
							continue
						}
						for _, b := range batches {
							out.Body.StagedBatches = append(out.Body.StagedBatches, StagedBatchInboxItem{
								ID:          b.ID,
								TableID:     tbl.ID,
								TableName:   tbl.Name,
								TableSlug:   tbl.Slug,
								SpaceID:     tbl.SpaceID,
								SpaceSlug:   spSlug,
								SummaryText: b.SummaryText,
								ExtractMode: b.ExtractMode,
								RowCount:    len(b.Rows),
								CreatedAt:   b.CreatedAt,
								ExpiresAt:   b.ExpiresAt,
								URI:         fmt.Sprintf("fdb://%s/tables/table/%s", spSlug, tbl.ID),
							})
							if len(out.Body.StagedBatches) >= 20 {
								break
							}
						}
						if len(out.Body.StagedBatches) >= 20 {
							break
						}
					}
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
			AllowHighRisk: in.Body.AllowHighRisk,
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

	huma.Register(api, huma.Operation{
		OperationID: "list-samples",
		Method:      http.MethodGet,
		Path:        "/api/v1/samples",
		Summary:     "List built-in zero-key bilingual sample kits",
		Tags:        []string{"Samples"},
	}, func(_ context.Context, _ *struct{}) (*ListSamplesOutput, error) {
		kits := samples.ListKits()
		if kits == nil {
			kits = []samples.SampleKitInfo{}
		}
		out := &ListSamplesOutput{}
		out.Body.Items = kits
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "install-sample-kit",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/samples/{kit}/install",
		Summary:     "Idempotently install a zero-key bilingual sample kit into a space",
		Tags:        []string{"Samples"},
	}, func(ctx context.Context, in *InstallSampleInput) (*InstallSampleOutput, error) {
		if h.KBVFS == nil || h.Tables == nil || h.Approvals == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "sample installer requires PostgreSQL backend (kb, tables, approvals)")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}

		sampleDeps := samples.Dependencies{
			Files:     &kbSampleFileWriter{vfs: h.KBVFS, refinery: h.KBRefinery},
			Tables:    &pgSampleTableSeeder{store: h.Tables},
			Approvals: samples.NewApprovalSeeder(h.Approvals),
		}
		res, err := samples.InstallKit(ctx, in.Kit, sampleDeps, samples.InstallInput{
			OrgID:     httpx.CurrentOrgID(ctx),
			SpaceID:   sp.ID,
			SpaceSlug: sp.Slug,
			ActorID:   httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if res.FilesWritten == nil {
			res.FilesWritten = []string{}
		}
		tablesCreated := 0
		if !res.AlreadyInstalled && res.TableID != "" {
			tablesCreated = 1
		}
		approvalsCreated := 0
		if !res.AlreadyInstalled && res.ApprovalID != "" {
			approvalsCreated = 1
		}

		out := &InstallSampleOutput{}
		out.Body.Installed = true
		out.Body.AlreadyInstalled = res.AlreadyInstalled
		out.Body.KitID = res.KitID
		out.Body.SpaceID = res.SpaceID
		out.Body.SpaceSlug = res.SpaceSlug
		out.Body.TablesCreated = tablesCreated
		out.Body.FilesCreated = len(res.FilesWritten)
		out.Body.ApprovalsCreated = approvalsCreated
		out.Body.FilesWritten = res.FilesWritten
		out.Body.TableID = res.TableID
		out.Body.TableSlug = res.TableSlug
		out.Body.RecordsSeeded = res.RecordsSeeded
		out.Body.ApprovalID = res.ApprovalID
		out.Body.LowMarginHighlight = res.LowMarginHighlight
		return out, nil
	})
}

func (h *Handler) dispatchDecisionSideEffects(
	ctx context.Context,
	updated approvals.ApprovalRequest,
	decision string,
	note string,
) {
	baseCtx := context.Background()
	if ctx != nil {
		baseCtx = context.WithoutCancel(ctx)
	}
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
	if h.Jobs != nil {
		dec := strings.TrimSpace(decision)
		if dec == "" {
			dec = updated.Status
		}
		hitlPayload, _ := json.Marshal(map[string]any{
			"approval_id":   updated.ID,
			"org_id":        updated.OrgID,
			"space_id":      updated.SpaceID,
			"space_slug":    updated.SpaceSlug,
			"kind":          updated.Kind,
			"status":        updated.Status,
			"decision":      dec,
			"decided_by":    updated.DecidedBy,
			"decision_note": updated.DecisionNote,
			"run_id":        updated.RunID,
		})
		enqCtx, cancelEnq := context.WithTimeout(baseCtx, 2*time.Second)
		_, enqErr := h.Jobs.Enqueue(enqCtx, platformjobs.JobInput{
			Queue:     platformjobs.QueueHITLResume,
			Kind:      "approval.resume",
			Payload:   hitlPayload,
			DedupeKey: fmt.Sprintf("hitl_resume:%s", updated.ID),
		})
		cancelEnq()
		if enqErr != nil && !errors.Is(enqErr, platformjobs.ErrDuplicateJob) {
			slog.Warn("failed to enqueue hitl_resume persistent job", "approval_id", updated.ID, "error", enqErr)
		}
	}
}

type kbSampleFileWriter struct {
	vfs      *kb.VFSService
	refinery *kb.RefineryService
}

func (w *kbSampleFileWriter) WriteAndIndexFile(ctx context.Context, in samples.FileWriteInput) (samples.FileWriteResult, error) {
	sf, err := w.vfs.WriteFile(ctx, in.SpaceSlug, in.RelPath, in.Content, in.MimeType, in.ActorID)
	if err != nil {
		return samples.FileWriteResult{}, err
	}
	sourceURI := kb.BuildFileSourceURI(in.SpaceSlug, sf.ID)
	if w.refinery != nil {
		if refRes, refErr := w.refinery.RefineFile(ctx, in.SpaceSlug, in.RelPath); refErr == nil && refRes.SourceURI != "" {
			sourceURI = refRes.SourceURI
		}
	}
	return samples.FileWriteResult{
		FileID:    sf.ID,
		RelPath:   sf.RelPath,
		SourceURI: sourceURI,
		SHA256:    sf.SHA256,
		Skipped:   false,
	}, nil
}

type pgSampleTableSeeder struct {
	store *tables.Store
}

func (s *pgSampleTableSeeder) EnsureSampleTable(ctx context.Context, in samples.TableSeedInput) (samples.TableSeedResult, error) {
	spaceKey := in.SpaceID
	if spaceKey == "" {
		spaceKey = in.SpaceSlug
	}
	if existing, err := s.store.GetTableBySlug(ctx, spaceKey, in.Slug); err == nil {
		return samples.TableSeedResult{
			TableID: existing.Table.ID,
			Slug:    existing.Table.Slug,
			Created: false,
		}, nil
	} else if !errors.Is(err, tables.ErrNotFound) {
		return samples.TableSeedResult{}, err
	}

	fields := make([]tables.AddFieldInput, 0, len(in.Fields))
	for _, f := range in.Fields {
		pos := f.Position
		fields = append(fields, tables.AddFieldInput{
			FieldKey:      f.FieldKey,
			Name:          f.Name,
			Type:          f.Type,
			AIBlockPreset: f.AIBlockPreset,
			Options:       f.Options,
			Position:      &pos,
			Sensitive:     f.Sensitive,
		})
	}

	created, err := s.store.CreateTable(ctx, tables.CreateTableInput{
		OrgID:              in.OrgID,
		SpaceID:            in.SpaceID,
		SpaceSlug:          in.SpaceSlug,
		Slug:               in.Slug,
		Name:               in.Name,
		Description:        in.Description,
		ApprovalLockFields: in.ApprovalLockFields,
		CreatedBy:          in.ActorID,
		Fields:             fields,
	})
	if err != nil {
		return samples.TableSeedResult{}, err
	}

	actor := tables.Actor{Type: tables.ActorImport, ID: in.ActorID}
	if actor.ID == "" {
		actor.ID = "sample_kit_installer"
	}

	var firstRecID, lowMarginID string
	seeded := 0
	for _, r := range in.Records {
		csMap := make(map[string]tables.CellSource, len(r.CellSources))
		for col, raw := range r.CellSources {
			cs := tables.CellSource{}
			if v, ok := raw["uri"].(string); ok {
				cs.URI = v
			} else if v, ok := raw["source_uri"].(string); ok {
				cs.URI = v
			}
			if v, ok := raw["file_id"].(string); ok {
				cs.FileID = v
			}
			if v, ok := raw["anchor"].(string); ok {
				cs.Anchor = v
			}
			if v, ok := raw["page"].(int); ok {
				cs.Page = v
			} else if v, ok := raw["page"].(float64); ok {
				cs.Page = int(v)
			}
			if v, ok := raw["confidence"].(float64); ok {
				cs.Confidence = v
			}
			csMap[col] = cs
		}

		rec, err := s.store.UpsertRecord(ctx, created.Table.ID, actor, tables.UpsertRecordInput{
			Data:        r.Data,
			CellSources: csMap,
		})
		if err != nil {
			return samples.TableSeedResult{}, err
		}
		seeded++
		if firstRecID == "" {
			firstRecID = rec.ID
		}
		if mp, ok := rec.Computed["margin_pct"].(float64); ok && mp < tables.DefaultMinMarginPct {
			lowMarginID = rec.ID
		}
	}

	return samples.TableSeedResult{
		TableID:        created.Table.ID,
		Slug:           created.Table.Slug,
		Created:        true,
		RecordsSeeded:  seeded,
		FirstRecordID:  firstRecID,
		LowMarginRowID: lowMarginID,
	}, nil
}
