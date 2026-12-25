package meetings

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/storage"
)

const (
	maxMeetingAudioUploadBytes      = 64 << 20 // 64 MiB raw audio/video payload
	maxMeetingAudioJSONBytes        = 96 << 20 // 96 MiB base64 JSON envelope
	maxMeetingAttachmentUploadBytes = 32 << 20 // 32 MiB
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, modmeetings.ErrPersonalIsolationRequired):
			return http.StatusForbidden, "MEETINGS_PERSONAL_ISOLATION_REQUIRED"
		case errors.Is(err, modmeetings.ErrVoiceprintForbidden):
			return http.StatusForbidden, "MEETINGS_VOICEPRINT_FORBIDDEN"
		case errors.Is(err, modmeetings.ErrVoiceprintAccessDenied):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, modmeetings.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, modmeetings.ErrConsentRequired):
			return http.StatusBadRequest, "MEETINGS_CONSENT_REQUIRED"
		case errors.Is(err, modmeetings.ErrUnsafeASRURL):
			return http.StatusBadRequest, "MEETINGS_UNSAFE_ASR_URL"
		case errors.Is(err, modmeetings.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, modmeetings.ErrRawPurged):
			return http.StatusGone, "MEETINGS_RAW_PURGED"
		case errors.Is(err, modmeetings.ErrEvidenceRawBurned):
			return http.StatusGone, "MEETINGS_EVIDENCE_RAW_BURNED"
		case errors.Is(err, modmeetings.ErrEvidenceQuoteMismatch):
			return http.StatusUnprocessableEntity, "MEETINGS_EVIDENCE_MISMATCH"
		case errors.Is(err, modmeetings.ErrApprovalBridgeUnavailable):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		case errors.Is(err, modmeetings.ErrASRFailed):
			return http.StatusBadGateway, "UPSTREAM_UNAVAILABLE"
		case errors.Is(err, modmeetings.ErrDatabaseRequired):
			return http.StatusServiceUnavailable, "DATABASE_REQUIRED"
		case errors.Is(err, modmeetings.ErrASRNotConfigured):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes AI Meetings Center, Audio Ingest, Compliance & Meetings v2 HTTP endpoints.
type Handler struct {
	Auth               *auth.Service
	Store              storage.Store
	Meetings           *modmeetings.Service
	KBVFS              contracts.KBVFSBridge
	Tables             contracts.TablesBridge
	Projects           contracts.ProjectsBridge
	CheckProjectAccess func(ctx context.Context, projectID string, write bool) error

	mu sync.RWMutex
}

// SetProjects safely attaches or detaches the optional Projects bridge across Cordis lifecycles.
func (h *Handler) SetProjects(p contracts.ProjectsBridge) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.Projects = p
	h.mu.Unlock()
}

func (h *Handler) projects() contracts.ProjectsBridge {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	p := h.Projects
	h.mu.RUnlock()
	return p
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) checkProjectAccess(ctx context.Context, proj *contracts.ProjectBridgeSummary, write bool) error {
	if proj == nil {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "project not found")
	}
	if h.CheckProjectAccess != nil {
		return h.CheckProjectAccess(ctx, proj.ID, write)
	}
	if projSvc := h.projects(); projSvc != nil && h.Auth != nil {
		userID, userRole, spacePerm, err := httpx.ResolveCallerSpacePerm(ctx, h.Auth, proj.SpaceID)
		if err != nil {
			return err
		}
		var allowed bool
		if write {
			allowed, err = projSvc.CanWriteProject(ctx, userID, userRole, spacePerm, proj.ID)
		} else {
			allowed, err = projSvc.CanReadProject(ctx, userID, userRole, spacePerm, proj.ID)
		}
		if err != nil {
			return httpx.MapErr(err)
		}
		if !allowed {
			return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "insufficient project permission")
		}
		return nil
	}
	perm := auth.PermRead
	if write {
		perm = auth.PermWrite
	}
	if strings.TrimSpace(proj.SpaceID) != "" {
		return httpx.CheckSpacePermission(ctx, h.Auth, proj.SpaceID, perm)
	}
	return nil
}

func (h *Handler) resolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool) {
	if h.KBVFS != nil {
		return h.KBVFS.ResolveSpaceFilePathByID(ctx, spaceID, candidate)
	}
	return "", false
}

func (h *Handler) RegisterRaw(_ chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodPost, "/api/v1/spaces/{slug}/meetings/transcribe", h.handleTranscribeMeeting)
	mountStreaming(http.MethodGet, "/api/v1/meetings/{id}/audio", h.handleMeetingAudioStream)
	mountStreaming(http.MethodPost, "/api/v1/meetings/{id}/audio", h.handleUploadMeetingAudio)
	mountStreaming(http.MethodPost, "/api/v1/meetings/{id}/attachments", h.handleUploadMeetingAttachment)
	mountStreaming(http.MethodGet, "/api/v1/meetings/{id}/export", h.handleExportMeeting)
}

type ListMeetingsInput struct {
	Slug    string `path:"slug"`
	Query   string `query:"q"`
	Status  string `query:"status"`
	Speaker string `query:"speaker"`
	Limit   int    `query:"limit" default:"50"`
	Offset  int    `query:"offset" default:"0"`
}

type ListMeetingsOutput struct {
	Body struct {
		Items []modmeetings.Meeting `json:"items"`
	}
}

type CreateMeetingBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Title                        string `json:"title" minLength:"1"`
		Source                       string `json:"source,omitempty"`
		AudioFileID                  string `json:"audio_file_id,omitempty"`
		TranscriptMDPath             string `json:"transcript_md_path,omitempty"`
		TranscriptRaw                string `json:"transcript_raw,omitempty"`
		Format                       string `json:"format,omitempty"`
		UserNotesMD                  string `json:"user_notes_md,omitempty"`
		TemplateKey                  string `json:"template_key,omitempty"`
		ProjectID                    string `json:"project_id,omitempty"`
		ConsentMode                  string `json:"consent_mode,omitempty"`
		ConsentAck                   bool   `json:"consent_ack,omitempty"`
		RetentionPolicy              string `json:"retention_policy,omitempty"`
		DurationSec                  int    `json:"duration_sec,omitempty"`
		IsPersonalDevice             bool   `json:"is_personal_device,omitempty"`
		AllowSharedSpace             bool   `json:"allow_shared_space,omitempty"`
		EnableCrossMeetingVoiceprint bool   `json:"enable_cross_meeting_voiceprint,omitempty"`
	}
}

type MeetingOutput struct {
	Body modmeetings.Meeting
}

type UpdateMeetingNotesBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		UserNotesMD string `json:"user_notes_md"`
	}
}

type EnhanceMeetingBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		TemplateKey        string `json:"template_key,omitempty"`
		TemplateID         string `json:"template_id,omitempty"`
		RuleID             string `json:"rule_id,omitempty"`
		IncludeAttachments *bool  `json:"include_attachments,omitempty"`
	}
}

type ListMeetingRulesInput struct {
	Slug string `path:"slug"`
	Kind string `query:"kind"`
}

type ListMeetingRulesOutput struct {
	Body struct {
		Items []modmeetings.MeetingRule `json:"items"`
	}
}

type CreateMeetingRuleBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Kind           string `json:"kind" enum:"template,recipe"`
		Name           string `json:"name" minLength:"1"`
		PromptTemplate string `json:"prompt_template" minLength:"1"`
		TargetTableID  string `json:"target_table_id,omitempty"`
		AutoExtract    bool   `json:"auto_extract,omitempty"`
		Enabled        *bool  `json:"enabled,omitempty"`
	}
}

type MeetingRuleOutput struct {
	Body modmeetings.MeetingRule
}

type RunMeetingRecipeInput struct {
	Body struct {
		RecipeID   string   `json:"recipe_id" minLength:"1"`
		MeetingIDs []string `json:"meeting_ids" minItems:"1"`
	}
}

type RunMeetingRecipeOutput struct {
	Body modmeetings.RecipeRunResult
}

type UpdateMeetingActionItemInput struct {
	ID     string `path:"id"`
	ItemID string `path:"item_id"`
	Body   modmeetings.UpdateActionItemInput
}

func normalizeMeetingFormat(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "text":
		return modmeetings.FormatPlain
	default:
		return strings.TrimSpace(raw)
	}
}

func (h *Handler) checkMeetingAccess(ctx context.Context, m *modmeetings.Meeting, perm string) error {
	if m == nil {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "meeting not found")
	}
	if h.Auth != nil && m.OrgID != "" && m.OrgID != httpx.CurrentOrgID(ctx) {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "meeting not found")
	}
	return httpx.CheckSpacePermission(ctx, h.Auth, m.SpaceID, perm)
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-meetings",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/meetings",
		Summary:     "List meetings inside a space (mod-meetings)",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *ListMeetingsInput) (*ListMeetingsOutput, error) {
		if h.Meetings == nil {
			out := &ListMeetingsOutput{}
			out.Body.Items = []modmeetings.Meeting{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Meetings.ListMeetingsFiltered(ctx, sp.ID, modmeetings.ListMeetingsFilter{
			Query:   in.Query,
			Status:  in.Status,
			Speaker: in.Speaker,
			Limit:   in.Limit,
			Offset:  in.Offset,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modmeetings.Meeting{}
		}
		out := &ListMeetingsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-meeting",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/meetings",
		Summary:       "Ingest meeting transcript/SRT/VTT/JSON via FDBase Audio & Context Ingest with compliance guardrails",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateMeetingBodyInput) (*MeetingOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		m, err := h.Meetings.IngestTranscript(ctx, modmeetings.IngestInput{
			OrgID:                        httpx.CurrentOrgID(ctx),
			SpaceID:                      sp.ID,
			SpaceSlug:                    sp.Slug,
			Title:                        in.Body.Title,
			Source:                       in.Body.Source,
			AudioFileID:                  in.Body.AudioFileID,
			TranscriptMDPath:             in.Body.TranscriptMDPath,
			TranscriptRaw:                in.Body.TranscriptRaw,
			Format:                       normalizeMeetingFormat(in.Body.Format),
			UserNotesMD:                  in.Body.UserNotesMD,
			TemplateKey:                  in.Body.TemplateKey,
			ProjectID:                    in.Body.ProjectID,
			ConsentMode:                  in.Body.ConsentMode,
			ConsentAck:                   in.Body.ConsentAck,
			RetentionPolicy:              in.Body.RetentionPolicy,
			DurationSec:                  in.Body.DurationSec,
			CreatedBy:                    httpx.CurrentUserID(ctx),
			IsPersonalDevice:             in.Body.IsPersonalDevice,
			AllowSharedSpace:             in.Body.AllowSharedSpace,
			EnableCrossMeetingVoiceprint: in.Body.EnableCrossMeetingVoiceprint,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *m}, nil
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "transcribe-space-meeting",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/meetings/transcribe",
		Summary:     "Transcribe audio/video (JSON base64 or multipart/form-data) via OpenAI-compatible ASR and ingest as a compliant meeting",
		Tags:        []string{"Meetings"},
		Parameters: []*huma.Param{
			{
				Name:     "slug",
				In:       "path",
				Required: true,
				Schema:   &huma.Schema{Type: huma.TypeString},
			},
		},
		RequestBody: &huma.RequestBody{
			Required: true,
			Content: map[string]*huma.MediaType{
				"application/json": {
					Schema: &huma.Schema{
						Type: huma.TypeObject,
						Properties: map[string]*huma.Schema{
							"title":                           {Type: huma.TypeString},
							"filename":                        {Type: huma.TypeString},
							"mime_type":                       {Type: huma.TypeString},
							"audio_base64":                    {Type: huma.TypeString, Format: "byte"},
							"language":                        {Type: huma.TypeString},
							"prompt":                          {Type: huma.TypeString},
							"user_notes_md":                   {Type: huma.TypeString},
							"source":                          {Type: huma.TypeString},
							"audio_file_id":                   {Type: huma.TypeString},
							"transcript_md_path":              {Type: huma.TypeString},
							"consent_mode":                    {Type: huma.TypeString},
							"consent_ack":                     {Type: huma.TypeBoolean},
							"consent_ack_at":                  {Type: huma.TypeString, Format: "date-time"},
							"retention_policy":                {Type: huma.TypeString},
							"is_personal_device":              {Type: huma.TypeBoolean},
							"allow_shared_space":              {Type: huma.TypeBoolean},
							"enable_cross_meeting_voiceprint": {Type: huma.TypeBoolean},
						},
						Required: []string{"title", "audio_base64"},
					},
				},
				"multipart/form-data": {
					Schema: &huma.Schema{
						Type: huma.TypeObject,
						Properties: map[string]*huma.Schema{
							"file":                            {Type: huma.TypeString, Format: "binary"},
							"title":                           {Type: huma.TypeString},
							"filename":                        {Type: huma.TypeString},
							"mime_type":                       {Type: huma.TypeString},
							"language":                        {Type: huma.TypeString},
							"prompt":                          {Type: huma.TypeString},
							"user_notes_md":                   {Type: huma.TypeString},
							"source":                          {Type: huma.TypeString},
							"consent_mode":                    {Type: huma.TypeString},
							"consent_ack":                     {Type: huma.TypeBoolean},
							"consent_ack_at":                  {Type: huma.TypeString, Format: "date-time"},
							"retention_policy":                {Type: huma.TypeString},
							"is_personal_device":              {Type: huma.TypeBoolean},
							"allow_shared_space":              {Type: huma.TypeBoolean},
							"enable_cross_meeting_voiceprint": {Type: huma.TypeBoolean},
						},
						Required: []string{"file", "title"},
					},
				},
			},
		},
		Responses: map[string]*huma.Response{
			"201": {
				Description: "Created",
				Content: map[string]*huma.MediaType{
					"application/json": {
						Schema: &huma.Schema{Ref: "#/components/schemas/Meeting"},
					},
				},
			},
		},
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-meeting",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/{id}",
		Summary:     "Get a meeting record with transcript, black-ink user notes, and gray-ink AI enhancement",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*MeetingOutput, error) {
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
		return &MeetingOutput{Body: *m}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-meeting-notes",
		Method:      http.MethodPatch,
		Path:        "/api/v1/meetings/{id}/notes",
		Summary:     "Update user hand-written anchor notes (black ink) without overwriting AI enhancement",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *UpdateMeetingNotesBodyInput) (*MeetingOutput, error) {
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
		updated, err := h.Meetings.UpdateUserNotes(ctx, in.ID, in.Body.UserNotesMD)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "enhance-meeting",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/{id}/enhance",
		Summary:     "Run structured dual-ink enhancement with scene templates, chapters, keywords, and attachment fusion",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *EnhanceMeetingBodyInput) (*MeetingOutput, error) {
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
		enhanced, err := h.Meetings.EnhanceMeetingWithOptions(ctx, in.ID, modmeetings.EnhanceOptions{
			TemplateKey:        strings.TrimSpace(in.Body.TemplateKey),
			TemplateID:         strings.TrimSpace(in.Body.TemplateID),
			RuleID:             strings.TrimSpace(in.Body.RuleID),
			IncludeAttachments: in.Body.IncludeAttachments,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *enhanced}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-meeting-rules",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/meeting-rules",
		Summary:     "List meeting templates and cross-meeting action recipes in a space",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *ListMeetingRulesInput) (*ListMeetingRulesOutput, error) {
		if h.Meetings == nil {
			out := &ListMeetingRulesOutput{}
			out.Body.Items = []modmeetings.MeetingRule{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Meetings.ListRules(ctx, sp.ID, strings.TrimSpace(in.Kind))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modmeetings.MeetingRule{}
		}
		out := &ListMeetingRulesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-meeting-rule",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/meeting-rules",
		Summary:       "Create a meeting enhancement template or cross-meeting recipe",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateMeetingRuleBodyInput) (*MeetingRuleOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		rule, err := h.Meetings.CreateRule(ctx, modmeetings.CreateRuleInput{
			OrgID:          httpx.CurrentOrgID(ctx),
			SpaceID:        sp.ID,
			Kind:           in.Body.Kind,
			Name:           in.Body.Name,
			PromptTemplate: in.Body.PromptTemplate,
			TargetTableID:  in.Body.TargetTableID,
			AutoExtract:    in.Body.AutoExtract,
			Enabled:        in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingRuleOutput{Body: *rule}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "run-meeting-recipe",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/recipes/run",
		Summary:     "Run a cross-meeting extraction recipe to synthesize action items and table rows",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *RunMeetingRecipeInput) (*RunMeetingRecipeOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		if len(in.Body.MeetingIDs) == 0 {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "meeting_ids must not be empty")
		}
		for _, mid := range in.Body.MeetingIDs {
			m, err := h.Meetings.GetMeeting(ctx, mid)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if h.Auth != nil && m.OrgID != "" && m.OrgID != httpx.CurrentOrgID(ctx) {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "meeting not found")
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, m.SpaceID, auth.PermRead); err != nil {
				return nil, err
			}
		}
		res, err := h.Meetings.RunRecipe(ctx, in.Body.RecipeID, in.Body.MeetingIDs)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &RunMeetingRecipeOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-meeting-action-item",
		Method:      http.MethodPatch,
		Path:        "/api/v1/meetings/{id}/action-items/{item_id}",
		Summary:     "Update or toggle completion status of a meeting action item",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *UpdateMeetingActionItemInput) (*MeetingOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && existing.OrgID != "" && existing.OrgID != httpx.CurrentOrgID(ctx) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "meeting not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := h.Meetings.UpdateActionItem(ctx, in.ID, in.ItemID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	h.registerMeetingV2Routes(api)
	h.registerHonestEvidenceRoutes(api)
}

type transcribeMeetingJSONPayload struct {
	Title                        string     `json:"title"`
	Source                       string     `json:"source,omitempty"`
	AudioFileID                  string     `json:"audio_file_id,omitempty"`
	TranscriptMDPath             string     `json:"transcript_md_path,omitempty"`
	Filename                     string     `json:"filename,omitempty"`
	MimeType                     string     `json:"mime_type,omitempty"`
	AudioBase64                  string     `json:"audio_base64"`
	Language                     string     `json:"language,omitempty"`
	Prompt                       string     `json:"prompt,omitempty"`
	Hotwords                     []string   `json:"hotwords,omitempty"`
	UserNotesMD                  string     `json:"user_notes_md,omitempty"`
	TemplateKey                  string     `json:"template_key,omitempty"`
	AutoEnhance                  bool       `json:"auto_enhance,omitempty"`
	Async                        bool       `json:"async,omitempty"`
	ConsentMode                  string     `json:"consent_mode,omitempty"`
	ConsentAck                   bool       `json:"consent_ack,omitempty"`
	ConsentAckAt                 *time.Time `json:"consent_ack_at,omitempty"`
	RetentionPolicy              string     `json:"retention_policy,omitempty"`
	IsPersonalDevice             bool       `json:"is_personal_device,omitempty"`
	AllowSharedSpace             bool       `json:"allow_shared_space,omitempty"`
	EnableCrossMeetingVoiceprint bool       `json:"enable_cross_meeting_voiceprint,omitempty"`
}

func (h *Handler) handleTranscribeMeeting(w http.ResponseWriter, r *http.Request) {
	if h.Meetings == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "meetings module unavailable")
		return
	}
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	sp, err := h.Store.GetSpaceBySlug(r.Context(), httpx.CurrentOrgID(r.Context()), slug)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, sp.ID, auth.PermWrite); permErr != nil {
		httpx.WriteHumaOrPlainErr(w, permErr)
		return
	}

	input := modmeetings.TranscribeInput{
		OrgID:         httpx.CurrentOrgID(r.Context()),
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		CreatedBy:     httpx.CurrentUserID(r.Context()),
		CreatedByRole: currentUserRole(r.Context()),
	}

	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "multipart/form-data") {
		r.Body = http.MaxBytesReader(w, r.Body, maxMeetingAudioUploadBytes+(2<<20))
		if parseErr := r.ParseMultipartForm(16 << 20); parseErr != nil {
			var maxErr *http.MaxBytesError
			if errors.As(parseErr, &maxErr) {
				httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio upload exceeds 64 MiB limit")
				return
			}
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid multipart audio upload: "+parseErr.Error())
			return
		}
		f, hdr, formErr := r.FormFile("file")
		if formErr != nil {
			f, hdr, formErr = r.FormFile("audio")
		}
		if formErr != nil {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, "missing multipart audio field 'file'")
			return
		}
		defer f.Close()

		audioBytes, readErr := io.ReadAll(io.LimitReader(f, maxMeetingAudioUploadBytes+1))
		if readErr != nil {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, "failed to read uploaded audio file: "+readErr.Error())
			return
		}
		if int64(len(audioBytes)) > maxMeetingAudioUploadBytes {
			httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio upload exceeds 64 MiB limit")
			return
		}

		filename := strings.TrimSpace(r.FormValue("filename"))
		if filename == "" && hdr != nil {
			filename = strings.TrimSpace(hdr.Filename)
		}
		if filename == "" {
			filename = "recording.webm"
		}
		mimeType := strings.TrimSpace(r.FormValue("mime_type"))
		if mimeType == "" && hdr != nil {
			mimeType = strings.TrimSpace(hdr.Header.Get("Content-Type"))
		}
		if mimeType == "" || mimeType == "application/octet-stream" {
			mimeType = inferAudioMimeType(filename)
		}

		consentAckAt, tErr := parseOptionalFormTime(r.FormValue("consent_ack_at"))
		if tErr != nil {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid consent_ack_at timestamp: "+tErr.Error())
			return
		}

		var hotwords []string
		if rawHW := strings.TrimSpace(r.FormValue("hotwords")); rawHW != "" {
			for _, part := range strings.Split(rawHW, ",") {
				if p := strings.TrimSpace(part); p != "" {
					hotwords = append(hotwords, p)
				}
			}
		}

		input.Title = strings.TrimSpace(r.FormValue("title"))
		input.Source = strings.TrimSpace(r.FormValue("source"))
		input.AudioFileID = strings.TrimSpace(r.FormValue("audio_file_id"))
		input.TranscriptMDPath = strings.TrimSpace(r.FormValue("transcript_md_path"))
		input.Filename = filename
		input.MimeType = mimeType
		input.Audio = audioBytes
		input.Language = strings.TrimSpace(r.FormValue("language"))
		input.Prompt = strings.TrimSpace(r.FormValue("prompt"))
		input.Hotwords = hotwords
		input.UserNotesMD = r.FormValue("user_notes_md")
		input.TemplateKey = strings.TrimSpace(r.FormValue("template_key"))
		input.AutoEnhance = parseOptionalFormBool(r.FormValue("auto_enhance"))
		input.Async = parseOptionalFormBool(r.FormValue("async"))
		input.ConsentMode = strings.TrimSpace(r.FormValue("consent_mode"))
		input.ConsentAck = parseOptionalFormBool(r.FormValue("consent_ack"))
		input.ConsentAckAt = consentAckAt
		input.RetentionPolicy = strings.TrimSpace(r.FormValue("retention_policy"))
		input.IsPersonalDevice = parseOptionalFormBool(r.FormValue("is_personal_device"))
		input.AllowSharedSpace = parseOptionalFormBool(r.FormValue("allow_shared_space"))
		input.EnableCrossMeetingVoiceprint = parseOptionalFormBool(r.FormValue("enable_cross_meeting_voiceprint"))
	} else {
		r.Body = http.MaxBytesReader(w, r.Body, maxMeetingAudioJSONBytes)
		var payload transcribeMeetingJSONPayload
		dec := json.NewDecoder(r.Body)
		if decErr := dec.Decode(&payload); decErr != nil {
			var maxErr *http.MaxBytesError
			if errors.As(decErr, &maxErr) {
				httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio payload exceeds limit")
				return
			}
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid JSON transcribe payload: "+decErr.Error())
			return
		}
		audioBytes, decErr := decodeMeetingAudioBase64(payload.AudioBase64)
		if decErr != nil {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, decErr.Error())
			return
		}
		if int64(len(audioBytes)) > maxMeetingAudioUploadBytes {
			httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "decoded audio exceeds 64 MiB limit")
			return
		}

		filename := strings.TrimSpace(payload.Filename)
		if filename == "" {
			filename = "recording.wav"
		}
		mimeType := strings.TrimSpace(payload.MimeType)
		if mimeType == "" || mimeType == "application/octet-stream" {
			mimeType = inferAudioMimeType(filename)
		}

		input.Title = strings.TrimSpace(payload.Title)
		input.Source = strings.TrimSpace(payload.Source)
		input.AudioFileID = strings.TrimSpace(payload.AudioFileID)
		input.TranscriptMDPath = strings.TrimSpace(payload.TranscriptMDPath)
		input.Filename = filename
		input.MimeType = mimeType
		input.Audio = audioBytes
		input.Language = strings.TrimSpace(payload.Language)
		input.Prompt = strings.TrimSpace(payload.Prompt)
		input.Hotwords = payload.Hotwords
		input.UserNotesMD = payload.UserNotesMD
		input.TemplateKey = strings.TrimSpace(payload.TemplateKey)
		input.AutoEnhance = payload.AutoEnhance
		input.Async = payload.Async
		input.ConsentMode = strings.TrimSpace(payload.ConsentMode)
		input.ConsentAck = payload.ConsentAck
		input.ConsentAckAt = payload.ConsentAckAt
		input.RetentionPolicy = strings.TrimSpace(payload.RetentionPolicy)
		input.IsPersonalDevice = payload.IsPersonalDevice
		input.AllowSharedSpace = payload.AllowSharedSpace
		input.EnableCrossMeetingVoiceprint = payload.EnableCrossMeetingVoiceprint
	}

	// Enforce compliance gates BEFORE persisting audio or calling upstream ASR.
	if input.EnableCrossMeetingVoiceprint {
		if _, vpErr := h.Meetings.CheckVoiceprintPolicyAllowed(r.Context(), input.OrgID, input.SpaceSlug, input.CreatedBy); vpErr != nil {
			httpx.WriteRawErr(w, vpErr)
			return
		}
	}
	if !input.ConsentAck && (input.ConsentAckAt == nil || input.ConsentAckAt.IsZero()) {
		httpx.WriteRawErr(w, modmeetings.ErrConsentRequired)
		return
	}
	src := input.Source
	if src == "" {
		src = modmeetings.SourceUpload
	}
	if err := modmeetings.ValidatePersonalIsolation(src, sp.Slug, input.IsPersonalDevice, input.AllowSharedSpace); err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if strings.TrimSpace(input.Title) == "" {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "title is required")
		return
	}
	if len(input.Audio) == 0 {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "audio bytes are required")
		return
	}

	// Persist uploaded raw audio into Space VFS under `.meetings/<batch>/audio/<filename>`
	// so the browser can stream with HTTP Range (206 Partial Content) immediately.
	input.AudioFilename = input.Filename
	input.AudioMimeType = input.MimeType
	input.AudioSizeBytes = int64(len(input.Audio))
	if input.AudioFileID == "" && h.KBVFS != nil {
		safeName := sanitizeMeetingFilename(input.Filename, "recording.wav")
		relPath := fmt.Sprintf(".meetings/%s/audio/%s", uuid.NewString(), safeName)
		sf, wErr := h.KBVFS.WriteFile(r.Context(), sp.Slug, relPath, input.Audio, input.MimeType, httpx.CurrentUserID(r.Context()))
		if wErr != nil {
			httpx.WriteRawErr(w, wErr)
			return
		}
		input.AudioFileID = sf.ID
	}

	probedDurSec := int(modmeetings.ProbeWAVDurationMS(input.Audio) / 1000)
	asrStatus := h.Meetings.ResolveASRStatus(r.Context(), input.OrgID)

	// Graceful degradation when no ASR (neither wire v2 plugin nor env/gateway Whisper) is configured.
	if !asrStatus.Configured {
		progress := 100
		m, err := h.Meetings.IngestTranscript(r.Context(), modmeetings.IngestInput{
			OrgID:                        input.OrgID,
			SpaceID:                      input.SpaceID,
			SpaceSlug:                    input.SpaceSlug,
			Title:                        input.Title,
			Source:                       src,
			Status:                       modmeetings.StatusAudioOnly,
			ProgressPct:                  &progress,
			StageMessage:                 asrStatus.Hint,
			AudioFileID:                  input.AudioFileID,
			AudioFilename:                input.AudioFilename,
			AudioMimeType:                input.AudioMimeType,
			AudioSizeBytes:               input.AudioSizeBytes,
			TranscriptMDPath:             input.TranscriptMDPath,
			TranscriptRaw:                "",
			UserNotesMD:                  input.UserNotesMD,
			TemplateKey:                  input.TemplateKey,
			ConsentMode:                  input.ConsentMode,
			ConsentAck:                   input.ConsentAck,
			ConsentAckAt:                 input.ConsentAckAt,
			RetentionPolicy:              input.RetentionPolicy,
			DurationSec:                  probedDurSec,
			CreatedBy:                    input.CreatedBy,
			IsPersonalDevice:             input.IsPersonalDevice,
			AllowSharedSpace:             input.AllowSharedSpace,
			EnableCrossMeetingVoiceprint: input.EnableCrossMeetingVoiceprint,
		})
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(m)
		return
	}

	// Async mode: persist meeting in status=transcribing and enqueue durable PG17 fdbase_jobs task
	// (eliminates legacy bare `go func()` goroutines and hardcoded 5-minute timeouts).
	if input.Async {
		progress := 25
		m, err := h.Meetings.IngestTranscript(r.Context(), modmeetings.IngestInput{
			OrgID:                        input.OrgID,
			SpaceID:                      input.SpaceID,
			SpaceSlug:                    input.SpaceSlug,
			Title:                        input.Title,
			Source:                       src,
			Status:                       modmeetings.StatusTranscribing,
			ProgressPct:                  &progress,
			StageMessage:                 "正在语音转写中...",
			AudioFileID:                  input.AudioFileID,
			AudioFilename:                input.AudioFilename,
			AudioMimeType:                input.AudioMimeType,
			AudioSizeBytes:               input.AudioSizeBytes,
			TranscriptMDPath:             input.TranscriptMDPath,
			TranscriptRaw:                "",
			UserNotesMD:                  input.UserNotesMD,
			TemplateKey:                  input.TemplateKey,
			ConsentMode:                  input.ConsentMode,
			ConsentAck:                   input.ConsentAck,
			ConsentAckAt:                 input.ConsentAckAt,
			RetentionPolicy:              input.RetentionPolicy,
			DurationSec:                  probedDurSec,
			CreatedBy:                    input.CreatedBy,
			IsPersonalDevice:             input.IsPersonalDevice,
			AllowSharedSpace:             input.AllowSharedSpace,
			EnableCrossMeetingVoiceprint: input.EnableCrossMeetingVoiceprint,
		})
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		if _, enqErr := h.Meetings.EnqueueTranscriptionJob(r.Context(), modmeetings.TranscribeJobPayload{
			MeetingID:                    m.ID,
			OrgID:                        m.OrgID,
			SpaceID:                      m.SpaceID,
			SpaceSlug:                    m.SpaceSlug,
			AudioFileID:                  m.AudioFileID,
			Filename:                     input.Filename,
			MimeType:                     input.MimeType,
			Language:                     input.Language,
			Prompt:                       input.Prompt,
			Hotwords:                     input.Hotwords,
			TemplateKey:                  input.TemplateKey,
			AutoEnhance:                  input.AutoEnhance,
			RequestedBy:                  input.CreatedBy,
			RequestedRole:                currentUserRole(r.Context()),
			EnableCrossMeetingVoiceprint: input.EnableCrossMeetingVoiceprint,
		}); enqErr != nil {
			_ = h.Meetings.UpdateTranscriptionState(r.Context(), m.ID, modmeetings.StatusFailed, 0, "入队转写任务失败", enqErr.Error())
			httpx.WriteRawErr(w, enqErr)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(m)
		return
	}

	// Sync mode: transcribe and persist full meeting immediately.
	m, err := h.Meetings.TranscribeAndIngest(r.Context(), input)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(m)
}

func parseOptionalFormBool(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func parseOptionalFormTime(raw string) (*time.Time, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	if t, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		u := t.UTC()
		return &u, nil
	}
	t, err := time.Parse(time.RFC3339, trimmed)
	if err != nil {
		return nil, err
	}
	u := t.UTC()
	return &u, nil
}

func decodeMeetingAudioBase64(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("audio_base64 is required")
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "data:") {
		if idx := strings.Index(trimmed, ","); idx >= 0 {
			trimmed = trimmed[idx+1:]
		}
	}
	trimmed = strings.ReplaceAll(trimmed, "\r", "")
	trimmed = strings.ReplaceAll(trimmed, "\n", "")
	if b, err := base64.StdEncoding.DecodeString(trimmed); err == nil {
		return b, nil
	}
	if b, err := base64.RawStdEncoding.DecodeString(trimmed); err == nil {
		return b, nil
	}
	return nil, fmt.Errorf("invalid base64 audio payload")
}
