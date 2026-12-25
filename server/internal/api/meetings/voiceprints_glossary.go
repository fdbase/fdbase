package meetings

import (
	"context"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
)

// --- Voiceprint Governance & Glossary Huma DTOs ---

type VoiceprintPolicyOutput struct {
	Body modmeetings.VoiceprintPolicyState
}

type UpdateVoiceprintPolicyInput struct {
	Body struct {
		Policy string `json:"policy" enum:"disabled,personal_only,org_opt_in" doc:"Tenant voiceprint governance policy"`
	}
}

type ListVoiceprintsOutput struct {
	Body struct {
		Policy string                          `json:"policy"`
		Items  []modmeetings.SpeakerVoiceprint `json:"items"`
	}
}

type EnrollVoiceprintBodyInput struct {
	Body struct {
		DisplayName      string    `json:"display_name" minLength:"1"`
		Role             string    `json:"role,omitempty" enum:",me,contact"`
		Aliases          []string  `json:"aliases,omitempty"`
		LinkedUserID     string    `json:"linked_user_id,omitempty"`
		EmbeddingModelID string    `json:"embedding_model_id,omitempty"`
		Embedding192D    []float32 `json:"embedding_192d,omitempty"`
		SourceTag        string    `json:"source_tag,omitempty"`
		AutoUpdate       *bool     `json:"auto_update,omitempty"`
		SpaceSlug        string    `json:"space_slug,omitempty"`
		AudioFileID      string    `json:"audio_file_id,omitempty"`
		StartSec         *float64  `json:"start_sec,omitempty"`
		EndSec           *float64  `json:"end_sec,omitempty"`
	}
}

type VoiceprintOutput struct {
	Body modmeetings.SpeakerVoiceprint
}

type ClaimMeetingSpeakerBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		SpeakerID      string    `json:"speaker_id" minLength:"1"`
		DisplayName    string    `json:"display_name" minLength:"1"`
		Role           string    `json:"role,omitempty" enum:",me,contact"`
		Aliases        []string  `json:"aliases,omitempty"`
		LinkedUserID   string    `json:"linked_user_id,omitempty"`
		SaveVoiceprint bool      `json:"save_voiceprint,omitempty"`
		SourceTag      string    `json:"source_tag,omitempty"`
		Embedding192D  []float32 `json:"embedding_192d,omitempty"`
	}
}

type ClaimMeetingSpeakerOutput struct {
	Body modmeetings.ClaimSpeakerResult
}

type ListGlossaryInput struct {
	SpaceSlug string `query:"space_slug"`
	SpaceID   string `query:"space_id"`
	Kind      string `query:"kind"`
}

type ListGlossaryOutput struct {
	Body struct {
		Items      []modmeetings.GlossaryTerm       `json:"items"`
		Candidates []modmeetings.EvolutionCandidate `json:"candidates,omitempty"`
	}
}

type CreateGlossaryTermBodyInput struct {
	Body struct {
		SpaceSlug    string  `json:"space_slug,omitempty"`
		SpaceID      string  `json:"space_id,omitempty"`
		Kind         string  `json:"kind,omitempty" enum:",hotword,correction"`
		Term         string  `json:"term,omitempty"`
		WrongPattern string  `json:"wrong_pattern,omitempty"`
		RightText    string  `json:"right_text,omitempty"`
		MatchMode    string  `json:"match_mode,omitempty" enum:",literal,ignorecase,regex"`
		Weight       float64 `json:"weight,omitempty"`
		Enabled      *bool   `json:"enabled,omitempty"`
	}
}

type GlossaryTermOutput struct {
	Body modmeetings.GlossaryTerm
}

type ApplyGlossaryEvolutionBodyInput struct {
	Body struct {
		SpaceSlug    string                           `json:"space_slug,omitempty"`
		SpaceID      string                           `json:"space_id,omitempty"`
		MeetingID    string                           `json:"meeting_id,omitempty"`
		CandidateIDs []string                         `json:"candidate_ids,omitempty"`
		Pairs        []modmeetings.ApplyEvolutionPair `json:"pairs,omitempty"`
		RawText      string                           `json:"raw_text,omitempty"`
		EditedText   string                           `json:"edited_text,omitempty"`
		Reject       bool                             `json:"reject,omitempty"`
	}
}

type ApplyGlossaryEvolutionOutput struct {
	Body modmeetings.ApplyEvolutionResult
}

func currentUserRole(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		return p.User.Role
	}
	return ""
}

func (h *Handler) registerVoiceprintAndGlossaryRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-meetings-voiceprint-policy",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/voiceprints/policy",
		Summary:     "Get tenant-level voiceprint governance policy (disabled | personal_only | org_opt_in)",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, _ *struct{}) (*VoiceprintPolicyOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		st, err := h.Meetings.GetVoiceprintPolicy(ctx, httpx.CurrentOrgID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &VoiceprintPolicyOutput{Body: st}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-meetings-voiceprint-policy",
		Method:      http.MethodPut,
		Path:        "/api/v1/meetings/voiceprints/policy",
		Summary:     "Update tenant-level voiceprint governance policy with immutable audit logging (owner/admin only)",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *UpdateVoiceprintPolicyInput) (*VoiceprintPolicyOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		st, err := h.Meetings.SetVoiceprintPolicy(ctx, httpx.CurrentOrgID(ctx), in.Body.Policy, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &VoiceprintPolicyOutput{Body: st}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-meetings-voiceprints",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/voiceprints",
		Summary:     "List speaker voiceprint profiles visible under the tenant voiceprint policy",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, _ *struct{}) (*ListVoiceprintsOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		items, policy, err := h.Meetings.ListVoiceprints(ctx, httpx.CurrentOrgID(ctx), httpx.CurrentUserID(ctx), currentUserRole(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListVoiceprintsOutput{}
		out.Body.Policy = policy
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "enroll-meetings-voiceprint",
		Method:        http.MethodPost,
		Path:          "/api/v1/meetings/voiceprints",
		Summary:       "Explicitly enroll a speaker voiceprint (direct 192d embedding or audio extraction via ext-local-asr)",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *EnrollVoiceprintBodyInput) (*VoiceprintOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		var spaceID, spaceSlug string
		if slug := strings.TrimSpace(in.Body.SpaceSlug); slug != "" && h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), slug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			spaceID = sp.ID
			spaceSlug = sp.Slug
		}
		vp, err := h.Meetings.EnrollVoiceprint(ctx, modmeetings.EnrollVoiceprintInput{
			OrgID:            httpx.CurrentOrgID(ctx),
			ActorUserID:      httpx.CurrentUserID(ctx),
			ActorRole:        currentUserRole(ctx),
			LinkedUserID:     in.Body.LinkedUserID,
			DisplayName:      in.Body.DisplayName,
			Role:             in.Body.Role,
			Aliases:          in.Body.Aliases,
			EmbeddingModelID: in.Body.EmbeddingModelID,
			Embedding:        in.Body.Embedding192D,
			SourceTag:        in.Body.SourceTag,
			AutoUpdate:       in.Body.AutoUpdate,
			ConsentSource:    modmeetings.VoiceprintConsentEnroll,
			SpaceID:          spaceID,
			SpaceSlug:        spaceSlug,
			AudioFileID:      in.Body.AudioFileID,
			StartSec:         in.Body.StartSec,
			EndSec:           in.Body.EndSec,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &VoiceprintOutput{Body: *vp}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-meetings-voiceprint",
		Method:      http.MethodDelete,
		Path:        "/api/v1/meetings/voiceprints/{id}",
		Summary:     "Physically hard-delete a speaker voiceprint and all prototypes (Right to Erasure + audit_logs)",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		if err := h.Meetings.DeleteVoiceprint(ctx, httpx.CurrentOrgID(ctx), in.ID, httpx.CurrentUserID(ctx), currentUserRole(ctx)); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "claim-meeting-speaker",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/{id}/speakers/claim",
		Summary:     "Claim a speaker in a meeting, optionally save their voiceprint prototype, and run 0-GPU asr.reprocess to refresh transcript & search_tokens",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *ClaimMeetingSpeakerBodyInput) (*ClaimMeetingSpeakerOutput, error) {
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
		res, err := h.Meetings.ClaimSpeaker(ctx, modmeetings.ClaimSpeakerInput{
			MeetingID:      existing.ID,
			SpeakerID:      in.Body.SpeakerID,
			DisplayName:    in.Body.DisplayName,
			Role:           in.Body.Role,
			Aliases:        in.Body.Aliases,
			LinkedUserID:   in.Body.LinkedUserID,
			SaveVoiceprint: in.Body.SaveVoiceprint,
			SourceTag:      in.Body.SourceTag,
			Embedding:      in.Body.Embedding192D,
			ActorUserID:    httpx.CurrentUserID(ctx),
			ActorRole:      currentUserRole(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ClaimMeetingSpeakerOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-meetings-glossary",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/glossary",
		Summary:     "List tenant/space ASR hotwords, correction rules, and pending evolution candidates",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *ListGlossaryInput) (*ListGlossaryOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		if spaceID == "" && strings.TrimSpace(in.SpaceSlug) != "" && h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.SpaceSlug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			spaceID = sp.ID
		} else if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermRead); err != nil {
				return nil, err
			}
		}
		items, err := h.Meetings.ListGlossaryTerms(ctx, httpx.CurrentOrgID(ctx), spaceID, in.Kind)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		cands, _ := h.Meetings.ListEvolutionCandidates(ctx, httpx.CurrentOrgID(ctx), modmeetings.EvolutionStatusPending)
		out := &ListGlossaryOutput{}
		out.Body.Items = items
		out.Body.Candidates = cands
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-meetings-glossary-term",
		Method:        http.MethodPost,
		Path:          "/api/v1/meetings/glossary",
		Summary:       "Create an ASR hotword or exact/regex correction rule for the organization or space",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateGlossaryTermBodyInput) (*GlossaryTermOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		spaceID := strings.TrimSpace(in.Body.SpaceID)
		if spaceID == "" && strings.TrimSpace(in.Body.SpaceSlug) != "" && h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Body.SpaceSlug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
				return nil, err
			}
			spaceID = sp.ID
		} else if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		} else {
			if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		term, err := h.Meetings.CreateGlossaryTerm(ctx, modmeetings.CreateGlossaryTermInput{
			OrgID:        httpx.CurrentOrgID(ctx),
			SpaceID:      spaceID,
			Kind:         in.Body.Kind,
			Term:         in.Body.Term,
			WrongPattern: in.Body.WrongPattern,
			RightText:    in.Body.RightText,
			MatchMode:    in.Body.MatchMode,
			Weight:       in.Body.Weight,
			Enabled:      in.Body.Enabled,
			CreatedBy:    httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &GlossaryTermOutput{Body: *term}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "apply-meetings-glossary-evolution",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/glossary/evolve/apply",
		Summary:     "Approve/apply pending ASR evolution candidates or diff pairs into the tenant glossary",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *ApplyGlossaryEvolutionBodyInput) (*ApplyGlossaryEvolutionOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		spaceID := strings.TrimSpace(in.Body.SpaceID)
		if spaceID == "" && strings.TrimSpace(in.Body.SpaceSlug) != "" && h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Body.SpaceSlug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
				return nil, err
			}
			spaceID = sp.ID
		} else if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		if spaceID == "" || len(in.Body.CandidateIDs) > 0 {
			if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		res, err := h.Meetings.ApplyEvolutionCandidates(ctx, modmeetings.ApplyEvolutionInput{
			OrgID:        httpx.CurrentOrgID(ctx),
			SpaceID:      spaceID,
			MeetingID:    in.Body.MeetingID,
			CandidateIDs: in.Body.CandidateIDs,
			Pairs:        in.Body.Pairs,
			RawText:      in.Body.RawText,
			EditedText:   in.Body.EditedText,
			Reject:       in.Body.Reject,
			ActorUserID:  httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ApplyGlossaryEvolutionOutput{Body: *res}, nil
	})
}
