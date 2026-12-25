package meetings

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
)

// --- Millisecond Evidence Actions & Links Huma DTOs (ADR-0011 Step 3) ---

type ProposeEvidenceActionBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		SegmentIdx  int            `json:"segment_idx,omitempty" minimum:"0"`
		StartMS     int64          `json:"start_ms" minimum:"0"`
		EndMS       int64          `json:"end_ms" minimum:"0"`
		Speaker     string         `json:"speaker,omitempty"`
		Quote       string         `json:"quote" minLength:"1"`
		Namespace   string         `json:"namespace,omitempty"`
		TargetKind  string         `json:"target_kind" enum:"ontology_object,ontology_action,approval_card"`
		TargetType  string         `json:"target_type" minLength:"1"`
		TargetID    string         `json:"target_id,omitempty"`
		RiskLevel   string         `json:"risk_level,omitempty" enum:",low,medium,high,critical"`
		Title       string         `json:"title,omitempty"`
		Parameters  map[string]any `json:"parameters,omitempty"`
		RequireHITL *bool          `json:"require_hitl,omitempty"`
	}
}

type ProposeEvidenceActionOutput struct {
	Body modmeetings.ProposeEvidenceActionResult
}

type EvidenceLinksListOutput struct {
	Body struct {
		Items []modmeetings.MeetingEvidenceLink `json:"items"`
		Total int                               `json:"total"`
	}
}

func (h *Handler) registerHonestEvidenceRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID:   "propose-meeting-evidence-action",
		Method:        http.MethodPost,
		Path:          "/api/v1/meetings/{id}/evidence-actions",
		Summary:       "Verify a millisecond quote anchor against the meeting transcript and propose an Ontology action or L1 HITL approval card",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *ProposeEvidenceActionBodyInput) (*ProposeEvidenceActionOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		m, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, m, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.Meetings.ProposeEvidenceAction(ctx, modmeetings.ProposeEvidenceActionInput{
			OrgID:       httpx.CurrentOrgID(ctx),
			SpaceID:     m.SpaceID,
			SpaceSlug:   m.SpaceSlug,
			MeetingID:   m.ID,
			SegmentIdx:  in.Body.SegmentIdx,
			StartMS:     in.Body.StartMS,
			EndMS:       in.Body.EndMS,
			Speaker:     in.Body.Speaker,
			Quote:       in.Body.Quote,
			Namespace:   in.Body.Namespace,
			TargetKind:  in.Body.TargetKind,
			TargetType:  in.Body.TargetType,
			TargetID:    in.Body.TargetID,
			RiskLevel:   in.Body.RiskLevel,
			Title:       in.Body.Title,
			Parameters:  in.Body.Parameters,
			RequireHITL: in.Body.RequireHITL,
			ActorType:   "user",
			ActorUserID: httpx.CurrentUserID(ctx),
			ActorRole:   currentUserRole(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProposeEvidenceActionOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-meeting-evidence-links",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/{id}/evidence-links",
		Summary:     "List all millisecond quote evidence anchors and their Ontology/HITL approval status for a meeting",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*EvidenceLinksListOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		m, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, m, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Meetings.ListEvidenceLinks(ctx, m.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &EvidenceLinksListOutput{}
		out.Body.Items = items
		out.Body.Total = len(items)
		return out, nil
	})
}
