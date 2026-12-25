package agentrooms

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, modagentrooms.ErrExternalAgentBlocked):
			return http.StatusForbidden, "AGENTROOMS_EXTERNAL_AGENT_BLOCKED"
		case errors.Is(err, modagentrooms.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, modagentrooms.ErrRoomStopped):
			return http.StatusConflict, "AGENTROOMS_ROOM_STOPPED"
		case errors.Is(err, modagentrooms.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, modagentrooms.ErrLoopCircuitTripped):
			return http.StatusTooManyRequests, "AGENTROOMS_LOOP_CIRCUIT_TRIPPED"
		case errors.Is(err, modagentrooms.ErrBudgetExceeded):
			return http.StatusTooManyRequests, "QUOTA_EXCEEDED"
		case errors.Is(err, modagentrooms.ErrImportTooLarge):
			return http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE"
		case errors.Is(err, modagentrooms.ErrUnsupportedFormat):
			return http.StatusBadRequest, "UNSUPPORTED_FORMAT"
		case errors.Is(err, modagentrooms.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		default:
			return 0, ""
		}
	})
}

// Handler exposes Multi-AI Group Chat, Agent Profiles, KB Promotion & Omnichannel History Import HTTP endpoints.
type Handler struct {
	Auth          *auth.Service
	Store         storage.Store
	AgentRooms    *modagentrooms.Service
	Conversations contracts.RoomConversationLookupBridge
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

type ListAgentProfilesInput struct {
	SpaceID   string `query:"space_id"`
	SpaceSlug string `query:"space_slug"`
	Kind      string `query:"kind"`
	Status    string `query:"status"`
}

type ListAgentProfilesOutput struct {
	Body struct {
		Items []modagentrooms.AgentProfile `json:"items"`
	}
}

type CreateAgentProfileBodyInput struct {
	Body struct {
		SpaceID       string          `json:"space_id,omitempty"`
		SpaceSlug     string          `json:"space_slug,omitempty"`
		Slug          string          `json:"slug" minLength:"1"`
		Name          string          `json:"name" minLength:"1"`
		Kind          string          `json:"kind" minLength:"1"`
		Engine        string          `json:"engine,omitempty"`
		BillingMode   string          `json:"billing_mode,omitempty"`
		ModelAlias    string          `json:"model_alias,omitempty"`
		PersonaMD     string          `json:"persona_md,omitempty"`
		AvatarRef     string          `json:"avatar_ref,omitempty"`
		Capabilities  json.RawMessage `json:"capabilities,omitempty"`
		ToolScope     json.RawMessage `json:"tool_scope,omitempty"`
		DefaultPolicy json.RawMessage `json:"default_policy,omitempty"`
		NodeSelector  json.RawMessage `json:"node_selector,omitempty"`
	}
}

type AgentProfileOutput struct {
	Body modagentrooms.AgentProfile
}

type UpdateAgentProfileBodyInput struct {
	ID   string `path:"id"`
	Body modagentrooms.UpdateProfileInput
}

type PromoteConversationKBInput struct {
	ID   string `path:"id"`
	Body struct {
		Seq  int64   `json:"seq,omitempty"`
		Seqs []int64 `json:"seqs,omitempty"`
	}
}

type PromoteConversationKBOutput struct {
	Body struct {
		Count    int                           `json:"count"`
		Promoted []modagentrooms.PromoteResult `json:"promoted"`
	}
}

type RoomTurnBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Content     string   `json:"content" minLength:"1"`
		Mode        string   `json:"mode,omitempty"`
		Mentions    []string `json:"mentions,omitempty"`
		Rounds      int      `json:"rounds,omitempty"`
		ModeratorID string   `json:"moderator_id,omitempty"`
	}
}

type RoomTurnReplyView struct {
	AgentID   string `json:"agent_id,omitempty"`
	AgentSlug string `json:"agent_slug"`
	AgentName string `json:"agent_name"`
	StepRole  string `json:"step_role,omitempty"`
	Content   string `json:"content"`
	Status    string `json:"status"`
	Tokens    int64  `json:"tokens"`
}

type RoomTurnOutput struct {
	Body struct {
		ConversationID        string                      `json:"conversation_id"`
		Mode                  string                      `json:"mode"`
		RoundsExecuted        int                         `json:"rounds_executed"`
		Outputs               []modagentrooms.AgentOutput `json:"outputs"`
		Synthesis             *modagentrooms.AgentOutput  `json:"synthesis,omitempty"`
		Replies               []RoomTurnReplyView         `json:"replies"`
		Messages              []modagentrooms.RoomMessage `json:"messages"`
		Summary               string                      `json:"summary,omitempty"`
		TotalPromptTokens     int64                       `json:"total_prompt_tokens"`
		TotalCompletionTokens int64                       `json:"total_completion_tokens"`
		TotalTokens           int64                       `json:"total_tokens"`
		TotalCostCents        int64                       `json:"total_cost_cents"`
		ConsecutiveAgentTurns int                         `json:"consecutive_agent_turns"`
		LastSeq               int64                       `json:"last_seq"`
		TruncatedAgents       int                         `json:"truncated_agents,omitempty"`
	}
}

type RoomStopOutput struct {
	Body modagentrooms.StopRoomResult
}

type ImportConversationHistoryBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Format            string `json:"format" minLength:"1"`
		Title             string `json:"title,omitempty"`
		ExternalThreadKey string `json:"external_thread_key,omitempty"`
		RawText           string `json:"raw_text" minLength:"1"`
	}
}

type ImportConversationHistoryOutput struct {
	Body struct {
		ConversationID    string   `json:"conversation_id"`
		SpaceID           string   `json:"space_id"`
		SpaceSlug         string   `json:"space_slug"`
		SourceDriver      string   `json:"source_driver"`
		ExternalThreadKey string   `json:"external_thread_key"`
		ContactKey        string   `json:"contact_key"`
		Title             string   `json:"title"`
		TotalParsed       int      `json:"total_parsed"`
		ImportedCount     int      `json:"imported_count"`
		SkippedCount      int      `json:"skipped_count"`
		DeduplicatedCount int      `json:"deduplicated_count"`
		Participants      []string `json:"participants"`
		ImportedSeqs      []int64  `json:"imported_seqs"`
	}
}

func defaultAgentEngine(kind, raw string) string {
	if trimmed := strings.TrimSpace(raw); trimmed != "" {
		return trimmed
	}
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case modagentrooms.AgentKindExternalACP:
		return modagentrooms.EngineACPCodex
	case modagentrooms.AgentKindExternalMCP:
		return modagentrooms.EngineMCP
	case modagentrooms.AgentKindWebhookBot:
		return modagentrooms.EngineWebhook
	default:
		return modagentrooms.EnginePi
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-agent-profiles",
		Method:      http.MethodGet,
		Path:        "/api/v1/agent-profiles",
		Summary:     "List internal and external AI agent profiles for multi-agent rooms (mod-agent-rooms)",
		Tags:        []string{"AgentRooms"},
	}, func(ctx context.Context, in *ListAgentProfilesInput) (*ListAgentProfilesOutput, error) {
		if h.AgentRooms == nil {
			out := &ListAgentProfilesOutput{}
			out.Body.Items = []modagentrooms.AgentProfile{}
			return out, nil
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		if spaceID == "" && strings.TrimSpace(in.SpaceSlug) != "" {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), strings.TrimSpace(in.SpaceSlug))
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
		items, err := h.AgentRooms.ListProfiles(ctx, modagentrooms.ListProfilesFilter{
			OrgID:          httpx.CurrentOrgID(ctx),
			SpaceID:        spaceID,
			IncludeOrgWide: true,
			Kind:           strings.TrimSpace(in.Kind),
			Status:         strings.TrimSpace(in.Status),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modagentrooms.AgentProfile{}
		}
		out := &ListAgentProfilesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-agent-profile",
		Method:        http.MethodPost,
		Path:          "/api/v1/agent-profiles",
		Summary:       "Create a reusable agent profile (blocks external agents on local_only spaces)",
		Tags:          []string{"AgentRooms"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateAgentProfileBodyInput) (*AgentProfileOutput, error) {
		if h.AgentRooms == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent-rooms module unavailable")
		}
		spaceID := strings.TrimSpace(in.Body.SpaceID)
		if spaceID == "" && strings.TrimSpace(in.Body.SpaceSlug) != "" {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), strings.TrimSpace(in.Body.SpaceSlug))
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			spaceID = sp.ID
		}
		if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		prof, err := h.AgentRooms.CreateProfile(ctx, modagentrooms.CreateProfileInput{
			OrgID:         httpx.CurrentOrgID(ctx),
			SpaceID:       spaceID,
			Slug:          in.Body.Slug,
			Name:          in.Body.Name,
			Kind:          in.Body.Kind,
			Engine:        defaultAgentEngine(in.Body.Kind, in.Body.Engine),
			BillingMode:   in.Body.BillingMode,
			ModelAlias:    in.Body.ModelAlias,
			PersonaMD:     in.Body.PersonaMD,
			AvatarRef:     in.Body.AvatarRef,
			Capabilities:  in.Body.Capabilities,
			ToolScope:     in.Body.ToolScope,
			DefaultPolicy: in.Body.DefaultPolicy,
			NodeSelector:  in.Body.NodeSelector,
			CreatedBy:     httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AgentProfileOutput{Body: prof}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-agent-profile",
		Method:      http.MethodPatch,
		Path:        "/api/v1/agent-profiles/{id}",
		Summary:     "Update an agent profile (re-enforcing local_only space policies)",
		Tags:        []string{"AgentRooms"},
	}, func(ctx context.Context, in *UpdateAgentProfileBodyInput) (*AgentProfileOutput, error) {
		if h.AgentRooms == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent-rooms module unavailable")
		}
		existing, err := h.AgentRooms.GetProfile(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existing.SpaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		} else if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		updated, err := h.AgentRooms.UpdateProfile(ctx, httpx.CurrentOrgID(ctx), in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AgentProfileOutput{Body: updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-agent-profile",
		Method:      http.MethodDelete,
		Path:        "/api/v1/agent-profiles/{id}",
		Summary:     "Delete an agent profile",
		Tags:        []string{"AgentRooms"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.AgentRooms == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent-rooms module unavailable")
		}
		existing, err := h.AgentRooms.GetProfile(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existing.SpaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		} else if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if err := h.AgentRooms.DeleteProfile(ctx, httpx.CurrentOrgID(ctx), in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "promote-conversation-to-kb",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/promote-kb",
		Summary:     "Promote one or more conversation messages into the Space knowledge base (document_chunks)",
		Tags:        []string{"AgentRooms"},
	}, func(ctx context.Context, in *PromoteConversationKBInput) (*PromoteConversationKBOutput, error) {
		if h.AgentRooms == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent-rooms module unavailable")
		}
		if h.Conversations != nil {
			conv, err := h.Conversations.GetConversation(ctx, in.ID)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, conv.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		seqs := make([]int64, 0, len(in.Body.Seqs)+1)
		if in.Body.Seq > 0 {
			seqs = append(seqs, in.Body.Seq)
		}
		for _, s := range in.Body.Seqs {
			if s > 0 {
				seqs = append(seqs, s)
			}
		}
		if len(seqs) == 0 && h.Conversations != nil {
			if msgSeqs, mErr := h.Conversations.ListMessageSeqs(ctx, in.ID, 200); mErr == nil && len(msgSeqs) > 0 {
				seqs = append(seqs, msgSeqs[len(msgSeqs)-1])
			}
		}
		if len(seqs) == 0 {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "seq or seqs is required")
		}
		promoted := make([]modagentrooms.PromoteResult, 0, len(seqs))
		for _, seq := range seqs {
			res, err := h.AgentRooms.PromoteMessageToKBDefault(ctx, in.ID, seq)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			promoted = append(promoted, res)
		}
		out := &PromoteConversationKBOutput{}
		out.Body.Count = len(promoted)
		out.Body.Promoted = promoted
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "run-conversation-room-turn",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/room-turn",
		Summary:     "Run a multi-agent orchestrated turn (mention, round_robin, moderator, parallel_synthesis, debate, relay)",
		Tags:        []string{"AgentRooms"},
	}, func(ctx context.Context, in *RoomTurnBodyInput) (*RoomTurnOutput, error) {
		if h.AgentRooms == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent-rooms module unavailable")
		}
		if h.Conversations != nil {
			conv, err := h.Conversations.GetConversation(ctx, in.ID)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, conv.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		res, err := h.AgentRooms.RunRoomTurn(ctx, modagentrooms.RoomTurnInput{
			OrgID:                 httpx.CurrentOrgID(ctx),
			ConversationID:        in.ID,
			Mode:                  strings.TrimSpace(in.Body.Mode),
			TriggerSenderType:     "user",
			TriggerContent:        in.Body.Content,
			Mentions:              in.Body.Mentions,
			Rounds:                in.Body.Rounds,
			ModeratorID:           strings.TrimSpace(in.Body.ModeratorID),
			PersistTriggerMessage: true,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if res.Outputs == nil {
			res.Outputs = []modagentrooms.AgentOutput{}
		}
		replies := make([]RoomTurnReplyView, 0, len(res.Outputs)+1)
		messages := make([]modagentrooms.RoomMessage, 0, len(res.Outputs)+1)
		for _, o := range res.Outputs {
			replies = append(replies, RoomTurnReplyView{
				AgentID:   o.AgentID,
				AgentSlug: o.AgentSlug,
				AgentName: o.AgentName,
				StepRole:  o.StepRole,
				Content:   o.ContentMD,
				Status:    "completed",
				Tokens:    o.PromptTokens + o.CompletionTokens,
			})
			messages = append(messages, o.Message)
		}
		var summary string
		if res.Synthesis != nil {
			summary = res.Synthesis.ContentMD
			alreadyIncluded := false
			for _, o := range res.Outputs {
				if (o.Message.ID != 0 && o.Message.ID == res.Synthesis.Message.ID) ||
					(o.AgentID == res.Synthesis.AgentID && o.StepRole == res.Synthesis.StepRole && o.ContentMD == res.Synthesis.ContentMD) {
					alreadyIncluded = true
					break
				}
			}
			if !alreadyIncluded {
				replies = append(replies, RoomTurnReplyView{
					AgentID:   res.Synthesis.AgentID,
					AgentSlug: res.Synthesis.AgentSlug,
					AgentName: res.Synthesis.AgentName,
					StepRole:  res.Synthesis.StepRole,
					Content:   res.Synthesis.ContentMD,
					Status:    "completed",
					Tokens:    res.Synthesis.PromptTokens + res.Synthesis.CompletionTokens,
				})
				messages = append(messages, res.Synthesis.Message)
			}
		}
		out := &RoomTurnOutput{}
		out.Body.ConversationID = res.ConversationID
		out.Body.Mode = res.Mode
		out.Body.RoundsExecuted = res.RoundsExecuted
		out.Body.Outputs = res.Outputs
		out.Body.Synthesis = res.Synthesis
		out.Body.Replies = replies
		out.Body.Messages = messages
		out.Body.Summary = summary
		out.Body.TotalPromptTokens = res.TotalPromptTokens
		out.Body.TotalCompletionTokens = res.TotalCompletionTokens
		out.Body.TotalTokens = res.TotalPromptTokens + res.TotalCompletionTokens
		out.Body.TotalCostCents = res.TotalCostCents
		out.Body.ConsecutiveAgentTurns = res.ConsecutiveAgentTurns
		out.Body.LastSeq = res.LastSeq
		out.Body.TruncatedAgents = res.TruncatedAgents
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "stop-conversation-room",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/room-stop",
		Summary:     "Trigger room Kill Switch cancelling all active multi-agent executions within 3 seconds",
		Tags:        []string{"AgentRooms"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*RoomStopOutput, error) {
		if h.AgentRooms == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent-rooms module unavailable")
		}
		if h.Conversations != nil {
			conv, err := h.Conversations.GetConversation(ctx, in.ID)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, conv.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		res := h.AgentRooms.StopRoom(in.ID)
		return &RoomStopOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "import-space-conversation-history",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/conversations/import",
		Summary:       "Idempotently import user-exported chat history (whatsapp_txt, telegram_json, wechat_json, slack_json)",
		Tags:          []string{"AgentRooms"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *ImportConversationHistoryBodyInput) (*ImportConversationHistoryOutput, error) {
		if h.AgentRooms == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent-rooms module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.AgentRooms.ImportHistory(ctx, modagentrooms.ImportInput{
			OrgID:             httpx.CurrentOrgID(ctx),
			SpaceID:           sp.ID,
			SpaceSlug:         sp.Slug,
			OwnerID:           httpx.CurrentUserID(ctx),
			Format:            in.Body.Format,
			Title:             in.Body.Title,
			ExternalThreadKey: in.Body.ExternalThreadKey,
			RawText:           in.Body.RawText,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if res.Participants == nil {
			res.Participants = []string{}
		}
		if res.ImportedSeqs == nil {
			res.ImportedSeqs = []int64{}
		}
		out := &ImportConversationHistoryOutput{}
		out.Body.ConversationID = res.ConversationID
		out.Body.SpaceID = res.SpaceID
		out.Body.SpaceSlug = res.SpaceSlug
		out.Body.SourceDriver = res.SourceDriver
		out.Body.ExternalThreadKey = res.ExternalThreadKey
		out.Body.ContactKey = res.ContactKey
		out.Body.Title = res.Title
		out.Body.TotalParsed = res.TotalParsed
		out.Body.ImportedCount = res.ImportedCount
		out.Body.SkippedCount = res.SkippedCount
		out.Body.DeduplicatedCount = res.SkippedCount
		out.Body.Participants = res.Participants
		out.Body.ImportedSeqs = res.ImportedSeqs
		return out, nil
	})
}
