package meetings

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
)

// --- Step 3: 7-State Honest Retrieval, Ontology Action Proposals & Evolve-Diff Huma DTOs ---

type HonestSearchMeetingsBodyInput struct {
	Body struct {
		SpaceID                string   `json:"space_id,omitempty"`
		SpaceSlug              string   `json:"space_slug,omitempty"`
		SpaceIDs               []string `json:"space_ids,omitempty"`
		Query                  string   `json:"query,omitempty"`
		Speaker                string   `json:"speaker,omitempty"`
		FromUTCMS              *int64     `json:"from_utc_ms,omitempty" minimum:"0"`
		ToUTCMS                *int64     `json:"to_utc_ms,omitempty" minimum:"0"`
		From                   *time.Time `json:"from,omitempty"`
		To                     *time.Time `json:"to,omitempty"`
		Limit                  int        `json:"limit,omitempty" minimum:"1" maximum:"50"`
		IncludePrivatePersonal bool     `json:"include_private_personal,omitempty"`
	}
}

type HonestSearchMeetingsOutput struct {
	Body modmeetings.HonestSearchResult
}

type ListMeetingActionProposalsOutput struct {
	Body struct {
		Items []modmeetings.MeetingActionProposal `json:"items"`
	}
}

type CreateMeetingActionProposalBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Title       string         `json:"title,omitempty"`
		Summary     string         `json:"summary,omitempty"`
		EvidenceURI string         `json:"evidence_uri" minLength:"1" doc:"Canonical millisecond evidence anchor fdb://<space>/ext:meetings/meeting/<id>#t=<start_ms>-<end_ms>"`
		ActionURI   string         `json:"action_uri" minLength:"1" doc:"Canonical Ontology Action URI action://<namespace>/<action_type>"`
		RiskLevel   string         `json:"risk_level,omitempty" enum:",low,medium,high,critical"`
		Payload     map[string]any `json:"payload,omitempty"`
		Draft       bool           `json:"draft,omitempty"`
	}
}

type MeetingActionProposalOutput struct {
	Body modmeetings.MeetingActionProposal
}

type EvolveDiffBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		RawText        string `json:"raw_text,omitempty"`
		EditedText     string `json:"edited_text,omitempty"`
		MinOccurrences int    `json:"min_occurrences,omitempty" minimum:"1"`
	}
}

type EvolveDiffOutput struct {
	Body modmeetings.EvolveDiffResult
}

func (h *Handler) registerStep3Routes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "honest-search-meetings",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/search/honest",
		Summary:     "Deterministic 7-state honest retrieval across meetings (found | truncated | not_found | disabled | privacy_off | no_permission | no_coverage) with coverage_gaps detection and #t=start_ms-end_ms evidence anchors",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *HonestSearchMeetingsBodyInput) (*HonestSearchMeetingsOutput, error) {
		q := strings.TrimSpace(in.Body.Query)
		if h.Meetings == nil {
			return &HonestSearchMeetingsOutput{Body: modmeetings.HonestSearchResult{
				Status:  modmeetings.HonestStatusDisabled,
				Message: "Meetings module is disabled.",
				Query:   q,
				Matches: []modmeetings.HonestSearchHit{},
			}}, nil
		}

		orgID := httpx.CurrentOrgID(ctx)
		userID := httpx.CurrentUserID(ctx)

		var targetSpaceIDs []string
		var restrictedSpaceIDs []string
		var primarySpaceID, primarySpaceSlug string

		if strings.TrimSpace(in.Body.SpaceID) != "" || strings.TrimSpace(in.Body.SpaceSlug) != "" {
			sp, err := h.resolveOrgSpace(ctx, in.Body.SpaceID, in.Body.SpaceSlug)
			if err != nil {
				// Return deterministic `no_permission` instead of leaking cross-org or inaccessible space existence.
				return &HonestSearchMeetingsOutput{Body: modmeetings.HonestSearchResult{
					Status:  modmeetings.HonestStatusNoPermission,
					Message: "Access denied or target space is not accessible.",
					Query:   q,
					Matches: []modmeetings.HonestSearchHit{},
				}}, nil
			}
			if permErr := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); permErr != nil {
				return &HonestSearchMeetingsOutput{Body: modmeetings.HonestSearchResult{
					Status:  modmeetings.HonestStatusNoPermission,
					Message: "Access denied: missing read permission on target space.",
					Query:   q,
					Matches: []modmeetings.HonestSearchHit{},
				}}, nil
			}
			if !in.Body.IncludePrivatePersonal && strings.HasPrefix(strings.ToLower(sp.Slug), "personal-") {
				return &HonestSearchMeetingsOutput{Body: modmeetings.HonestSearchResult{
					Status:  modmeetings.HonestStatusPrivacyOff,
					Message: "Private personal-* space is isolated unless include_private_personal=true.",
					Query:   q,
					Matches: []modmeetings.HonestSearchHit{},
				}}, nil
			}
			primarySpaceID = sp.ID
			primarySpaceSlug = sp.Slug
			targetSpaceIDs = append(targetSpaceIDs, sp.ID)
		} else if len(in.Body.SpaceIDs) > 0 {
			skippedPersonal := 0
			for _, sid := range in.Body.SpaceIDs {
				sp, err := h.resolveOrgSpace(ctx, sid, "")
				if err != nil {
					restrictedSpaceIDs = append(restrictedSpaceIDs, sid)
					continue
				}
				if permErr := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); permErr != nil {
					restrictedSpaceIDs = append(restrictedSpaceIDs, sid)
					continue
				}
				if !in.Body.IncludePrivatePersonal && strings.HasPrefix(strings.ToLower(sp.Slug), "personal-") {
					skippedPersonal++
					continue
				}
				targetSpaceIDs = append(targetSpaceIDs, sp.ID)
			}
			if len(targetSpaceIDs) == 0 {
				if skippedPersonal > 0 {
					return &HonestSearchMeetingsOutput{Body: modmeetings.HonestSearchResult{
						Status:  modmeetings.HonestStatusPrivacyOff,
						Message: "Private personal-* spaces are isolated unless include_private_personal=true.",
						Query:   q,
						Matches: []modmeetings.HonestSearchHit{},
					}}, nil
				}
				return &HonestSearchMeetingsOutput{Body: modmeetings.HonestSearchResult{
					Status:  modmeetings.HonestStatusNoPermission,
					Message: "Access denied: no authorized space among requested space_ids.",
					Query:   q,
					Matches: []modmeetings.HonestSearchHit{},
				}}, nil
			}
			primarySpaceID = targetSpaceIDs[0]
		} else if h.Store != nil {
			spaces, err := h.Store.ListSpaces(ctx)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			for _, sp := range spaces {
				if orgID != "" && sp.OrgID != "" && sp.OrgID != orgID {
					continue
				}
				if !in.Body.IncludePrivatePersonal && strings.HasPrefix(strings.ToLower(sp.Slug), "personal-") {
					continue
				}
				if permErr := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); permErr == nil {
					targetSpaceIDs = append(targetSpaceIDs, sp.ID)
				}
			}
			if len(targetSpaceIDs) == 0 {
				return &HonestSearchMeetingsOutput{Body: modmeetings.HonestSearchResult{
					Status:  modmeetings.HonestStatusNoPermission,
					Message: "Access denied: caller has no readable spaces.",
					Query:   q,
					Matches: []modmeetings.HonestSearchHit{},
				}}, nil
			}
			primarySpaceID = targetSpaceIDs[0]
		}

		res, err := h.Meetings.SearchMeetingsHonest(ctx, modmeetings.HonestSearchInput{
			OrgID:                  orgID,
			SpaceID:                primarySpaceID,
			SpaceSlug:              primarySpaceSlug,
			AllowedSpaceIDs:        targetSpaceIDs,
			RestrictedSpaceIDs:     restrictedSpaceIDs,
			ActorUserID:            userID,
			Query:                  q,
			Speaker:                in.Body.Speaker,
			FromUTCMS:              in.Body.FromUTCMS,
			ToUTCMS:                in.Body.ToUTCMS,
			From:                   in.Body.From,
			To:                     in.Body.To,
			Limit:                  in.Body.Limit,
			IncludePrivatePersonal: in.Body.IncludePrivatePersonal,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &HonestSearchMeetingsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-meeting-action-proposals",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/{id}/action-proposals",
		Summary:     "List millisecond-evidence-backed Ontology action proposals for a meeting",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ListMeetingActionProposalsOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Meetings.ListActionProposals(ctx, existing.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListMeetingActionProposalsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-meeting-action-proposal",
		Method:        http.MethodPost,
		Path:          "/api/v1/meetings/{id}/action-proposals",
		Summary:       "Propose an Open Enterprise Ontology action anchored to millisecond meeting evidence (#t=start_ms-end_ms) and submit an L1 core/approvals HITL request with Tone IR preview card & 15s raw audio playback anchor",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateMeetingActionProposalBodyInput) (*MeetingActionProposalOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		prop, err := h.Meetings.CreateActionProposal(ctx, modmeetings.CreateActionProposalInput{
			OrgID:       httpx.CurrentOrgID(ctx),
			MeetingID:   existing.ID,
			Title:       in.Body.Title,
			Summary:     in.Body.Summary,
			EvidenceURI: in.Body.EvidenceURI,
			ActionURI:   in.Body.ActionURI,
			RiskLevel:   in.Body.RiskLevel,
			Payload:     in.Body.Payload,
			Draft:       in.Body.Draft,
			ActorUserID: httpx.CurrentUserID(ctx),
			ActorRole:   currentUserRole(ctx),
		})
		if err != nil {
			if errors.Is(err, modmeetings.ErrInvalidInput) {
				return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", err.Error())
			}
			return nil, httpx.MapErr(err)
		}
		return &MeetingActionProposalOutput{Body: *prop}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "extract-meeting-evolve-diff",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/{id}/evolve-diff",
		Summary:     "Diff original raw ASR segments against revised meeting transcript (via ext/wire asr.evolve_diff or pure-Go fallback) and queue correction candidates into asr_evolution_candidates",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *EvolveDiffBodyInput) (*EvolveDiffOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.Meetings.ExtractAndQueueEvolveDiff(ctx, modmeetings.EvolveDiffInput{
			OrgID:          httpx.CurrentOrgID(ctx),
			MeetingID:      existing.ID,
			RawText:        in.Body.RawText,
			EditedText:     in.Body.EditedText,
			MinOccurrences: in.Body.MinOccurrences,
			ActorUserID:    httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &EvolveDiffOutput{Body: *res}, nil
	})
}
