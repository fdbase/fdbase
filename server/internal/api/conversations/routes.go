package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	coreconv "github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, coreconv.ErrLocalOnlyViolation):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, coreconv.ErrForbidden):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, coreconv.ErrArchived):
			return http.StatusConflict, "CHANNEL_ARCHIVED"
		case errors.Is(err, coreconv.ErrHITLTimeout):
			return http.StatusGatewayTimeout, "APPROVAL_TIMEOUT"
		case errors.Is(err, coreconv.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, coreconv.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, coreconv.ErrInvalid):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, coreconv.ErrAdmissionDenied):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes Unified Conversations, Run Sync, SSE Event Streams & HA Cross-Node Run Cancel endpoints.
type Handler struct {
	Auth               *auth.Service
	Store              storage.Store
	Gateway            *gateway.Store
	Audit              *coreops.AuditService
	Conversations      *coreconv.Service
	AgentRooms         *modagentrooms.Service
	Compute            *compute.Service
	HA                 *ha.ControlBus
	CheckProjectAccess func(ctx context.Context, projectID, spaceID string) error

	mu sync.RWMutex
}

// SetAgentRooms safely attaches or detaches the optional AgentRooms service across Cordis lifecycles.
func (h *Handler) SetAgentRooms(s *modagentrooms.Service) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.AgentRooms = s
	h.mu.Unlock()
}

func (h *Handler) agentRooms() *modagentrooms.Service {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	s := h.AgentRooms
	h.mu.RUnlock()
	return s
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(r chi.Router, mountStreaming httpx.StreamingMounter) {
	if h.HA != nil {
		r.Post(ha.InternalRunCancelPath, h.handleInternalClusterRunCancel)
	}
	mountStreaming(http.MethodGet, "/api/v1/conversations/{id}/events", h.handleConversationEvents)
	mountStreaming(http.MethodGet, "/api/v1/conversations/{id}/stream", h.handleConversationEvents)
}

type AbortOutput struct {
	Body struct {
		Aborted bool `json:"aborted"`
	}
}

type ListConversationsInput struct {
	SpaceID    string `query:"space_id"`
	SpaceSlug  string `query:"space_slug"`
	ProjectID  string `query:"project_id"`
	GroupID    string `query:"group_id"`
	Kind       string `query:"kind"`
	Origin     string `query:"origin"`
	Visibility string `query:"visibility"`
	Status     string `query:"status"`
	Limit      int    `query:"limit" default:"50"`
	Offset     int    `query:"offset" default:"0"`
}

type ListConversationsOutput struct {
	Body struct {
		Items []coreconv.Conversation `json:"items"`
	}
}

type CreateConversationInput struct {
	Body struct {
		SpaceID          string   `json:"space_id,omitempty"`
		SpaceSlug        string   `json:"space_slug,omitempty"`
		ProjectID        string   `json:"project_id,omitempty"`
		GroupID          string   `json:"group_id,omitempty"`
		Slug             string   `json:"slug,omitempty"`
		Title            string   `json:"title,omitempty"`
		Topic            string   `json:"topic,omitempty"`
		DescriptionMD    string   `json:"description_md,omitempty"`
		Icon             string   `json:"icon,omitempty"`
		Kind             string   `json:"kind,omitempty" default:"dm"`
		Mode             string   `json:"mode,omitempty"`
		Visibility       string   `json:"visibility,omitempty"`
		PostingPolicy    string   `json:"posting_policy,omitempty" enum:",everyone,moderators_only"`
		ResidentAgentIDs []string `json:"resident_agent_ids,omitempty"`
		InitialMemberIDs []string `json:"initial_member_ids,omitempty"`
		SkipDefaultAgent *bool    `json:"skip_default_agent,omitempty"`
	}
}

type ConversationOutput struct {
	Body coreconv.Conversation
}

type UpdateConversationInput struct {
	ID   string `path:"id"`
	Body struct {
		Title         *string         `json:"title,omitempty"`
		Pinned        *bool           `json:"pinned,omitempty"`
		Policy        json.RawMessage `json:"policy,omitempty"`
		GroupID       *string         `json:"group_id,omitempty"`
		Topic         *string         `json:"topic,omitempty"`
		DescriptionMD *string         `json:"description_md,omitempty"`
		Icon          *string         `json:"icon,omitempty"`
		PostingPolicy *string         `json:"posting_policy,omitempty" enum:",everyone,moderators_only"`
		Status        *string         `json:"status,omitempty" enum:",active,paused,archived"`
	}
}

type UpdateConversationMemoryInput struct {
	ID   string `path:"id"`
	Body struct {
		MemoryMD string `json:"memory_md"`
	}
}

type UpdateConversationMemoryOutput struct {
	Body struct {
		ConversationID string `json:"conversation_id"`
		MemoryMD       string `json:"memory_md"`
		MemoryVersion  int    `json:"memory_version"`
	}
}

type CompactConversationOutput struct {
	Body coreconv.CompactConversationResult
}

type ListConversationRunsOutput struct {
	Body struct {
		Items []coreconv.AgentRun `json:"items"`
	}
}

type ListConversationMessagesInput struct {
	ID       string `path:"id"`
	AfterSeq int64  `query:"after_seq" default:"0"`
	Limit    int    `query:"limit" default:"100"`
}

type ListConversationMessagesOutput struct {
	Body struct {
		Items []coreconv.Message `json:"items"`
	}
}

type SendConversationMessageInput struct {
	ID   string `path:"id"`
	Body struct {
		Content           string   `json:"content,omitempty"`
		Message           string   `json:"message,omitempty"`
		Mode              string   `json:"mode,omitempty" default:"execute"`
		ModelAlias        string   `json:"model_alias,omitempty"`
		Engine            string   `json:"engine,omitempty"`
		ComputeNodeID     string   `json:"compute_node_id,omitempty"`
		ComputeNodeSlug   string   `json:"compute_node_slug,omitempty"`
		ExecutionLocality string   `json:"execution_locality,omitempty" enum:",server_process,server_container,desktop_local,remote_node"`
		BillingMode       string   `json:"billing_mode,omitempty" enum:",byok_api,byos_subscription,local_free"`
		WorkDir           string   `json:"work_dir,omitempty"`
		AgentProfileID    string   `json:"agent_profile_id,omitempty"`
		ApprovalMode      string   `json:"approval_mode,omitempty" enum:",auto,confirm_write,confirm_all"`
		Temperature       *float64 `json:"temperature,omitempty"`
		ReasoningEffort   string   `json:"reasoning_effort,omitempty"`
		StreamingBehavior string   `json:"streaming_behavior,omitempty"`
		ExternalMessageID string   `json:"external_message_id,omitempty"`
		Mentions          []string `json:"mentions,omitempty"`
		Locale            string   `json:"locale,omitempty"`
	}
}

type SendConversationMessageOutput struct {
	Body coreconv.SendUserMessageResult
}

type SyncConversationRunInput struct {
	ID    string `path:"id"`
	RunID string `path:"run_id"`
	Body  struct {
		LeaseEpoch        int64           `json:"lease_epoch" minimum:"1"`
		Phase             string          `json:"phase" enum:"checkpoint,final"`
		Status            string          `json:"status,omitempty" enum:",queued,running,waiting_approval,completed,aborted,failed"`
		ContentMD         string          `json:"content_md,omitempty"`
		ContentJSON       json.RawMessage `json:"content_json,omitempty"`
		ToolMeta          json.RawMessage `json:"tool_meta,omitempty"`
		Citations         json.RawMessage `json:"citations,omitempty"`
		TokenUsage        json.RawMessage `json:"token_usage,omitempty"`
		ExternalMessageID string          `json:"external_message_id,omitempty"`
		ExternalSessionID string          `json:"external_session_id,omitempty"`
		RunnerMeta        json.RawMessage `json:"runner_meta,omitempty"`
		Error             string          `json:"error,omitempty"`
		BillingMode       string          `json:"billing_mode,omitempty" enum:",byok_api,byos_subscription,local_free"`
	}
}

type SyncConversationRunOutput struct {
	Body coreconv.CompleteExternalRunResult
}

type KillSwitchOutput struct {
	Body coreconv.KillSwitchResult
}

type leaseStaleStatusError struct {
	OK      bool   `json:"ok"`
	Code    string `json:"code"`
	Message string `json:"message"`
	status  int
}

func (e *leaseStaleStatusError) GetStatus() int {
	if e == nil || e.status <= 0 {
		return http.StatusConflict
	}
	return e.status
}

func (e *leaseStaleStatusError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

func (e *leaseStaleStatusError) ContentType(_ string) string {
	return "application/json"
}

func (h *Handler) checkProjectAccess(ctx context.Context, projectID, spaceID string) error {
	pid := strings.TrimSpace(projectID)
	if pid == "" || h.CheckProjectAccess == nil {
		return nil
	}
	return h.CheckProjectAccess(ctx, pid, spaceID)
}

func (h *Handler) resolveSpaceModelPolicy(ctx context.Context, spaceID string) string {
	spaceID = strings.TrimSpace(spaceID)
	if spaceID == "" {
		return coreconv.SpaceModelPolicyAny
	}
	if h.Gateway != nil {
		if orgID := httpx.CurrentOrgID(ctx); orgID != "" {
			if policy, err := h.Gateway.SpaceModelPolicy(ctx, orgID, spaceID); err == nil && strings.TrimSpace(policy) != "" {
				return strings.TrimSpace(policy)
			}
		}
	}
	if ext, ok := h.Store.(storage.ExtendedStore); ok {
		if policy, err := ext.GetSpaceModelPolicy(ctx, spaceID); err == nil && strings.TrimSpace(policy) != "" {
			return strings.TrimSpace(policy)
		}
	}
	return coreconv.SpaceModelPolicyAny
}

func (h *Handler) RegisterHuma(api huma.API) {
	h.registerChannelRoutes(api)

	huma.Register(api, huma.Operation{
		OperationID: "list-conversations",
		Method:      http.MethodGet,
		Path:        "/api/v1/conversations",
		Summary:     "List unified conversations",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *ListConversationsInput) (*ListConversationsOutput, error) {
		if h.Conversations == nil {
			out := &ListConversationsOutput{}
			out.Body.Items = []coreconv.Conversation{}
			return out, nil
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		spaceSlug := strings.TrimSpace(in.SpaceSlug)
		orgID := httpx.CurrentOrgID(ctx)
		var viewerUserID string
		var allowedSpaceIDs []string
		enforcePrivateACL := false

		if h.Auth != nil {
			p, ok := auth.PrincipalFromContext(ctx)
			if !ok {
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
			}
			orgID = p.Org.ID
			viewerUserID = p.User.ID
			enforcePrivateACL = true

			if spaceID != "" {
				if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermRead); err != nil {
					return nil, err
				}
			} else if spaceSlug != "" {
				if h.Store != nil {
					sp, sErr := h.Store.GetSpaceBySlug(ctx, orgID, spaceSlug)
					if sErr != nil {
						if errors.Is(sErr, storage.ErrNotFound) {
							out := &ListConversationsOutput{}
							out.Body.Items = []coreconv.Conversation{}
							return out, nil
						}
						return nil, httpx.MapErr(sErr)
					}
					if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
						return nil, err
					}
					spaceID = sp.ID
				}
			} else {
				spaces, sErr := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
				if sErr != nil {
					return nil, sErr
				}
				if len(spaces) == 0 {
					out := &ListConversationsOutput{}
					out.Body.Items = []coreconv.Conversation{}
					return out, nil
				}
				allowedSpaceIDs = make([]string, 0, len(spaces))
				for _, sp := range spaces {
					allowedSpaceIDs = append(allowedSpaceIDs, sp.ID)
				}
			}
		} else {
			viewerUserID = httpx.CurrentUserID(ctx)
		}

		projectID := strings.TrimSpace(in.ProjectID)
		if projectID != "" {
			if err := h.checkProjectAccess(ctx, projectID, spaceID); err != nil {
				return nil, err
			}
		}
		filter := coreconv.ListConversationsFilter{
			OrgID:             orgID,
			SpaceID:           spaceID,
			SpaceSlug:         spaceSlug,
			AllowedSpaceIDs:   allowedSpaceIDs,
			ProjectID:         projectID,
			GroupID:           strings.TrimSpace(in.GroupID),
			Kind:              strings.TrimSpace(in.Kind),
			Origin:            strings.TrimSpace(in.Origin),
			Visibility:        strings.TrimSpace(in.Visibility),
			Status:            strings.TrimSpace(in.Status),
			ViewerUserID:      viewerUserID,
			EnforcePrivateACL: enforcePrivateACL,
			Limit:             in.Limit,
			Offset:            in.Offset,
		}
		items, err := h.Conversations.ListConversations(ctx, filter)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coreconv.Conversation{}
		}
		// Enforce private project read ACL on returned project-bound conversations.
		if h.Auth != nil && h.CheckProjectAccess != nil && len(items) > 0 {
			checked := make(map[string]bool)
			filtered := make([]coreconv.Conversation, 0, len(items))
			for _, c := range items {
				if c.ProjectID == "" {
					filtered = append(filtered, c)
					continue
				}
				allowed, seen := checked[c.ProjectID]
				if !seen {
					allowed = h.checkProjectAccess(ctx, c.ProjectID, c.SpaceID) == nil
					checked[c.ProjectID] = allowed
				}
				if allowed {
					filtered = append(filtered, c)
				}
			}
			items = filtered
		}
		out := &ListConversationsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-conversation",
		Method:        http.MethodPost,
		Path:          "/api/v1/conversations",
		Summary:       "Create a unified conversation or topic channel",
		Tags:          []string{"Conversations"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateConversationInput) (*ConversationOutput, error) {
		if h.Conversations == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "conversations service requires PostgreSQL backend")
		}
		orgID := httpx.CurrentOrgID(ctx)
		var ownerID, ownerName string
		if h.Auth != nil {
			p, ok := auth.PrincipalFromContext(ctx)
			if !ok {
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
			}
			orgID = p.Org.ID
			ownerID = p.User.ID
			ownerName = p.User.DisplayName
		} else if p, ok := auth.PrincipalFromContext(ctx); ok {
			ownerID = p.User.ID
			ownerName = p.User.DisplayName
		}

		spaceID := strings.TrimSpace(in.Body.SpaceID)
		spaceSlug := strings.TrimSpace(in.Body.SpaceSlug)
		if spaceID == "" && spaceSlug == "" {
			spaceSlug = "org-all"
		}
		if spaceID == "" && spaceSlug != "" {
			if h.Store != nil {
				sp, err := h.Store.GetSpaceBySlug(ctx, orgID, spaceSlug)
				if err != nil {
					return nil, httpx.MapErr(err)
				}
				spaceID = sp.ID
			} else if h.Auth != nil {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
			}
		}
		if h.Auth != nil {
			if spaceID == "" {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		projectID := strings.TrimSpace(in.Body.ProjectID)
		if projectID != "" {
			if err := h.checkProjectAccess(ctx, projectID, spaceID); err != nil {
				return nil, err
			}
		}

		kind := strings.TrimSpace(in.Body.Kind)
		if kind == "" {
			kind = coreconv.KindDM
		}
		rawMode := strings.TrimSpace(in.Body.Mode)
		var convMode string
		if rawMode == "" {
			if kind == coreconv.KindChannel {
				convMode = coreconv.ModeMention
			} else {
				convMode = coreconv.ModeDirect
			}
		} else {
			convMode = normalizeConversationMode(rawMode)
		}
		skipDefaultAgent := kind == coreconv.KindChannel
		includeDefaultAgent := false
		if in.Body.SkipDefaultAgent != nil {
			skipDefaultAgent = *in.Body.SkipDefaultAgent
			includeDefaultAgent = !*in.Body.SkipDefaultAgent
		}

		var initialParticipants []coreconv.UpsertParticipantInput
		if len(in.Body.ResidentAgentIDs) > 0 {
			spacePolicy := h.resolveSpaceModelPolicy(ctx, spaceID)
			for _, rawAID := range in.Body.ResidentAgentIDs {
				aid := strings.TrimSpace(rawAID)
				if aid == "" {
					continue
				}
				partIn, pErr := h.resolveAndValidateAgentParticipant(ctx, orgID, spaceID, spacePolicy, aid, "", "", "", nil)
				if pErr != nil {
					return nil, pErr
				}
				initialParticipants = append(initialParticipants, partIn)
			}
		}
		if len(in.Body.InitialMemberIDs) > 0 {
			for _, rawUID := range in.Body.InitialMemberIDs {
				uid := strings.TrimSpace(rawUID)
				if uid == "" || uid == ownerID {
					continue
				}
				partIn, pErr := h.resolveAndValidateUserParticipant(ctx, orgID, uid, coreconv.ParticipantRoleMember, "", "")
				if pErr != nil {
					return nil, pErr
				}
				initialParticipants = append(initialParticipants, partIn)
			}
		}

		conv, err := h.Conversations.CreateConversation(ctx, coreconv.CreateConversationInput{
			OrgID:               orgID,
			SpaceID:             spaceID,
			SpaceSlug:           spaceSlug,
			ProjectID:           projectID,
			GroupID:             strings.TrimSpace(in.Body.GroupID),
			Slug:                strings.TrimSpace(in.Body.Slug),
			Title:               strings.TrimSpace(in.Body.Title),
			Topic:               strings.TrimSpace(in.Body.Topic),
			DescriptionMD:       in.Body.DescriptionMD,
			Icon:                strings.TrimSpace(in.Body.Icon),
			Kind:                kind,
			Mode:                convMode,
			Visibility:          strings.TrimSpace(in.Body.Visibility),
			PostingPolicy:       strings.TrimSpace(in.Body.PostingPolicy),
			OwnerID:             ownerID,
			OwnerDisplayName:    ownerName,
			SkipDefaultAgent:    skipDefaultAgent,
			IncludeDefaultAgent: includeDefaultAgent,
			InitialParticipants: initialParticipants,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ConversationOutput{Body: conv}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-conversation",
		Method:      http.MethodGet,
		Path:        "/api/v1/conversations/{id}",
		Summary:     "Get a unified conversation by ID",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ConversationOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermRead)
		if err != nil {
			return nil, err
		}
		enriched, err := h.Conversations.EnrichConversationForViewer(ctx, access.Conv, access.Principal.User.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ConversationOutput{Body: enriched}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-conversation",
		Method:      http.MethodPatch,
		Path:        "/api/v1/conversations/{id}",
		Summary:     "Update conversation title, channel metadata, pinned status, posting policy, status, or policy",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *UpdateConversationInput) (*ConversationOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		conv := access.Conv
		if in.Body.Title == nil && in.Body.Pinned == nil && len(in.Body.Policy) == 0 &&
			in.Body.GroupID == nil && in.Body.Topic == nil && in.Body.DescriptionMD == nil &&
			in.Body.Icon == nil && in.Body.PostingPolicy == nil && in.Body.Status == nil {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "at least one mutable field is required")
		}
		if in.Body.Title != nil && strings.TrimSpace(*in.Body.Title) == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "title cannot be empty")
		}
		// Channel governance fields (posting_policy / status archive) require owner, moderator, or space/org admin.
		if (in.Body.PostingPolicy != nil || in.Body.Status != nil) && !h.isChannelModeratorOrAdmin(ctx, access) {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only channel owners, moderators, or admins may change posting policy or archive status")
		}
		// Archived conversations are strictly read-only until explicitly unarchived via status != "archived".
		if conv.Status == coreconv.StatusArchived || conv.ArchivedAt != nil {
			unarchiving := in.Body.Status != nil && strings.TrimSpace(*in.Body.Status) != "" && strings.TrimSpace(*in.Body.Status) != coreconv.StatusArchived
			if !unarchiving {
				return nil, httpx.NewCodedError(http.StatusConflict, "CHANNEL_ARCHIVED", "archived conversation is read-only; unarchive it before editing")
			}
		}
		updated, err := h.Conversations.UpdateConversation(ctx, conv.ID, coreconv.UpdateConversationInput{
			Title:         in.Body.Title,
			Pinned:        in.Body.Pinned,
			Policy:        in.Body.Policy,
			GroupID:       in.Body.GroupID,
			Topic:         in.Body.Topic,
			DescriptionMD: in.Body.DescriptionMD,
			Icon:          in.Body.Icon,
			PostingPolicy: in.Body.PostingPolicy,
			Status:        in.Body.Status,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		enriched, _ := h.Conversations.EnrichConversationForViewer(ctx, updated, access.Principal.User.ID)
		return &ConversationOutput{Body: enriched}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-conversation-memory",
		Method:      http.MethodPatch,
		Path:        "/api/v1/conversations/{id}/memory",
		Summary:     "Update durable conversation memory_md (re-injected on every turn and after compaction)",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *UpdateConversationMemoryInput) (*UpdateConversationMemoryOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		if access.Conv.Status == coreconv.StatusArchived || access.Conv.ArchivedAt != nil {
			return nil, httpx.NewCodedError(http.StatusConflict, "CHANNEL_ARCHIVED", "archived conversation is read-only")
		}
		updated, err := h.Conversations.UpdateConversationMemory(ctx, access.Conv.ID, in.Body.MemoryMD)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &UpdateConversationMemoryOutput{}
		out.Body.ConversationID = updated.ID
		out.Body.MemoryMD = updated.MemoryMD
		out.Body.MemoryVersion = updated.MemoryVersion
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "compact-conversation",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/compact",
		Summary:     "Compact older conversation history into summary_text while preserving truth sources",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*CompactConversationOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		res, err := h.Conversations.CompactConversation(ctx, access.Conv.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CompactConversationOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-conversation-runs",
		Method:      http.MethodGet,
		Path:        "/api/v1/conversations/{id}/runs",
		Summary:     "List agent execution runs and their resolved context_manifest for a conversation",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ListConversationRunsOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermRead)
		if err != nil {
			return nil, err
		}
		runs, err := h.Conversations.ListRuns(ctx, access.Conv.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if runs == nil {
			runs = []coreconv.AgentRun{}
		}
		out := &ListConversationRunsOutput{}
		out.Body.Items = runs
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-conversation",
		Method:      http.MethodDelete,
		Path:        "/api/v1/conversations/{id}",
		Summary:     "Abort active runs and delete a conversation",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		conv := access.Conv
		if conv.Kind == coreconv.KindChannel && !h.isChannelModeratorOrAdmin(ctx, access) {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only channel owners, moderators, or admins may delete a channel")
		}
		_ = h.abortConversationWithHA(ctx, conv)
		if err := h.Conversations.DeleteConversation(ctx, conv.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = conv.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-conversation-messages",
		Method:      http.MethodGet,
		Path:        "/api/v1/conversations/{id}/messages",
		Summary:     "List append-only messages in a conversation ordered by seq ASC",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *ListConversationMessagesInput) (*ListConversationMessagesOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermRead)
		if err != nil {
			return nil, err
		}
		items, err := h.Conversations.ListMessages(ctx, access.Conv.ID, in.AfterSeq, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coreconv.Message{}
		}
		out := &ListConversationMessagesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "send-conversation-message",
		Method:        http.MethodPost,
		Path:          "/api/v1/conversations/{id}/messages",
		Summary:       "Append a user message and trigger an asynchronous agent run",
		Tags:          []string{"Conversations"},
		DefaultStatus: http.StatusAccepted,
	}, func(ctx context.Context, in *SendConversationMessageInput) (*SendConversationMessageOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		conv := access.Conv
		if conv.Status == coreconv.StatusArchived || conv.ArchivedAt != nil {
			return nil, httpx.NewCodedError(http.StatusConflict, "CHANNEL_ARCHIVED", "archived conversation is read-only")
		}
		if access.HasAuth && access.Participant != nil {
			if access.Participant.Status == coreconv.ParticipantStatusMuted {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "muted participant cannot post messages")
			}
			if access.Participant.Role == coreconv.ParticipantRoleObserver {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "observer participant cannot post messages")
			}
		}
		if conv.PostingPolicy == coreconv.PostingPolicyModeratorsOnly && !h.isChannelModeratorOrAdmin(ctx, access) {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "channel posting policy restricts messages to owners, moderators, and space admins")
		}

		text := strings.TrimSpace(in.Body.Content)
		if text == "" {
			text = strings.TrimSpace(in.Body.Message)
		}
		if text == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "content is required")
		}

		orgID := httpx.CurrentOrgID(ctx)
		engine := strings.TrimSpace(in.Body.Engine)
		modelAlias := strings.TrimSpace(in.Body.ModelAlias)
		billingMode := strings.TrimSpace(in.Body.BillingMode)
		computeNodeID := strings.TrimSpace(in.Body.ComputeNodeID)
		computeNodeSlug := strings.TrimSpace(in.Body.ComputeNodeSlug)
		profileID := strings.TrimSpace(in.Body.AgentProfileID)
		var agentPolicy *coreconv.AgentPolicy

		if ar := h.agentRooms(); profileID != "" && ar != nil {
			prof, pErr := ar.GetProfile(ctx, orgID, profileID)
			if pErr != nil {
				return nil, httpx.MapErr(pErr)
			}
			if engine == "" && strings.TrimSpace(prof.Engine) != "" {
				engine = strings.TrimSpace(prof.Engine)
			}
			if modelAlias == "" && strings.TrimSpace(prof.ModelAlias) != "" {
				modelAlias = strings.TrimSpace(prof.ModelAlias)
			}
			if billingMode == "" && strings.TrimSpace(prof.BillingMode) != "" {
				billingMode = strings.TrimSpace(prof.BillingMode)
			}
			if computeNodeSlug == "" {
				computeNodeSlug = modagentrooms.ExtractTargetNodeSlug(prof.NodeSelector)
			}
			agentPolicy = buildAgentPolicyFromProfile(prof)
		}
		if reqApproval := strings.TrimSpace(in.Body.ApprovalMode); reqApproval != "" {
			if agentPolicy == nil {
				agentPolicy = &coreconv.AgentPolicy{}
			}
			agentPolicy.ApprovalPolicy = reqApproval
		}

		// Resolve compute_node_id (UUID column in agent_runs) vs compute_node_slug cleanly so
		// callers may supply either a compute node UUID or slug without triggering a PG cast error.
		if computeNodeID != "" {
			if _, parseErr := uuid.Parse(computeNodeID); parseErr != nil {
				if computeNodeSlug == "" {
					computeNodeSlug = computeNodeID
				}
				computeNodeID = ""
			} else if computeNodeSlug == "" && h.Compute != nil {
				if nodes, nErr := h.Compute.ListNodes(ctx, compute.ListNodesFilter{OrgID: orgID}); nErr == nil {
					for _, n := range nodes {
						if n.ID == computeNodeID {
							computeNodeSlug = n.Slug
							break
						}
					}
				}
			}
		}
		if computeNodeID == "" && computeNodeSlug != "" && h.Compute != nil {
			if node, nErr := h.Compute.GetNodeBySlug(ctx, orgID, computeNodeSlug); nErr == nil && node != nil {
				computeNodeID = node.ID
			}
		}

		spacePolicy := h.resolveSpaceModelPolicy(ctx, conv.SpaceID)
		meta := httpx.MetaFromContext(ctx)

		actor := coreconv.Actor{
			OrgID:             orgID,
			Locale:            firstNonEmpty(in.Body.Locale, meta.Locale, meta.AcceptLanguage),
			Engine:            engine,
			ModelAlias:        modelAlias,
			ComputeNodeID:     computeNodeID,
			ComputeNodeSlug:   computeNodeSlug,
			ExecutionLocality: strings.TrimSpace(in.Body.ExecutionLocality),
			BillingMode:       billingMode,
			WorkDir:           strings.TrimSpace(in.Body.WorkDir),
			SpaceModelPolicy:  spacePolicy,
			ExternalMessageID: strings.TrimSpace(in.Body.ExternalMessageID),
			StreamingMode:     strings.TrimSpace(in.Body.StreamingBehavior),
			AgentProfileID:    profileID,
			AgentPolicy:       agentPolicy,
			Mentions:          in.Body.Mentions,
			Temperature:       in.Body.Temperature,
			ReasoningEffort:   strings.TrimSpace(in.Body.ReasoningEffort),
		}
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			actor.UserID = p.User.ID
			actor.DisplayName = p.User.DisplayName
			actor.Role = p.User.Role
			if p.User.DepartmentID != nil {
				actor.DepartmentID = strings.TrimSpace(*p.User.DepartmentID)
			}
			if actor.Locale == "" {
				actor.Locale = firstNonEmpty(p.User.Locale, p.Org.DefaultLocale)
			}
		}

		res, err := h.Conversations.SendUserMessage(ctx, actor, conv.ID, text, in.Body.Mode)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SendConversationMessageOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "sync-conversation-run",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/runs/{run_id}/sync",
		Summary:     "Sync checkpoint or terminal state for an externally executed run (desktop_local)",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *SyncConversationRunInput) (*SyncConversationRunOutput, error) {
		access, err := h.requireConversationAccessWithPrivateErr(
			ctx,
			in.ID,
			auth.PermWrite,
			httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only the run initiator or org admin may sync this run"),
		)
		if err != nil {
			return nil, err
		}
		conv := access.Conv

		existingRun, err := h.Conversations.GetRun(ctx, strings.TrimSpace(in.RunID))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existingRun.ConversationID != conv.ID {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "run not found")
		}
		if existingRun.ExecutionLocality != coreconv.LocalityDesktopLocal {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "external run sync is only permitted for desktop_local runs")
		}
		if access.HasAuth {
			p := access.Principal
			isAdmin := p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
			if !isAdmin && (existingRun.TriggeredByUserID == "" || existingRun.TriggeredByUserID != p.User.ID) {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only the run initiator or org admin may sync this run")
			}
		}

		res, err := h.Conversations.CompleteExternalRun(ctx, coreconv.CompleteExternalRunInput{
			ConversationID:    conv.ID,
			RunID:             strings.TrimSpace(in.RunID),
			LeaseEpoch:        in.Body.LeaseEpoch,
			Phase:             strings.TrimSpace(in.Body.Phase),
			Status:            strings.TrimSpace(in.Body.Status),
			ContentMD:         in.Body.ContentMD,
			ContentJSON:       in.Body.ContentJSON,
			ToolMeta:          in.Body.ToolMeta,
			Citations:         in.Body.Citations,
			TokenUsage:        in.Body.TokenUsage,
			ExternalMessageID: strings.TrimSpace(in.Body.ExternalMessageID),
			ExternalSessionID: strings.TrimSpace(in.Body.ExternalSessionID),
			RunnerMeta:        in.Body.RunnerMeta,
			Error:             strings.TrimSpace(in.Body.Error),
			BillingMode:       strings.TrimSpace(in.Body.BillingMode),
		})
		if err != nil {
			if errors.Is(err, coreconv.ErrLeaseStale) {
				return nil, &leaseStaleStatusError{
					OK:      false,
					Code:    "ERR_LEASE_STALE",
					Message: err.Error(),
					status:  http.StatusConflict,
				}
			}
			return nil, httpx.MapErr(err)
		}

		if strings.EqualFold(strings.TrimSpace(in.Body.Phase), coreconv.SyncPhaseFinal) && !res.Deduplicated && h.Gateway != nil {
			var userID string
			if p, ok := auth.PrincipalFromContext(ctx); ok {
				userID = p.User.ID
			}
			if userID == "" {
				userID = res.Run.TriggeredByUserID
			}
			usageRec := buildExternalRunUsageRecord(conv, res.Run, userID, in.Body.TokenUsage)
			if uErr := h.Gateway.RecordUsage(ctx, usageRec); uErr != nil {
				slog.Warn("failed to record byos_local usage for external run", "run_id", res.Run.ID, "error", uErr)
			}
		}

		return &SyncConversationRunOutput{Body: res}, nil
	})

	abortHandler := func(ctx context.Context, in *httpx.IDPathInput) (*AbortOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		if err := h.abortConversationWithHA(ctx, access.Conv); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &AbortOutput{}
		out.Body.Aborted = true
		return out, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "abort-conversation",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/abort",
		Summary:     "Abort all active agent runs in a conversation",
		Tags:        []string{"Conversations"},
	}, abortHandler)

	huma.Register(api, huma.Operation{
		OperationID: "stop-conversation",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/stop",
		Summary:     "Stop all active agent runs in a conversation (HA cross-node aware)",
		Tags:        []string{"Conversations"},
	}, abortHandler)

	huma.Register(api, huma.Operation{
		OperationID: "kill-switch-conversations",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/kill-switch",
		Summary:     "Emergency global Kill Switch aborting all active runs in the organization",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, _ *struct{}) (*KillSwitchOutput, error) {
		if h.Conversations == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "conversations service requires PostgreSQL backend")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		res, err := h.Conversations.KillSwitchAll(ctx, p.Org.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.HA != nil {
			if pubErr := h.HA.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventKillSwitch,
				OrgID:  p.Org.ID,
				Reason: "kill_switch",
			}); pubErr != nil {
				slog.Warn("failed to broadcast kill_switch control signal", "org_id", p.Org.ID, "error", pubErr)
			}
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "kill_switch.triggered",
			TargetType: "organization",
			TargetID:   p.Org.ID,
			ImpactMetrics: map[string]any{
				"risk_blocked": 1,
			},
			Detail: map[string]any{
				"aborted_count": res.AbortedCount,
				"elapsed_ms":    res.ElapsedMs,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		return &KillSwitchOutput{Body: res}, nil
	})
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" && s != "*" {
			return s
		}
	}
	return ""
}

func buildAgentPolicyFromProfile(prof modagentrooms.AgentProfile) *coreconv.AgentPolicy {
	policy := &coreconv.AgentPolicy{
		ProfileID:   prof.ID,
		ProfileSlug: prof.Slug,
		ProfileName: prof.Name,
		PersonaMD:   prof.PersonaMD,
	}
	if len(prof.ToolScope) > 0 {
		var scope struct {
			AllowedTools []string `json:"allowed_tools"`
			DeniedTools  []string `json:"denied_tools"`
			MCPServers   []string `json:"mcp_servers"`
			SkillSlugs   []string `json:"skill_slugs"`
		}
		if json.Unmarshal(prof.ToolScope, &scope) == nil {
			policy.AllowedTools = scope.AllowedTools
			policy.DeniedTools = scope.DeniedTools
			policy.MCPServerSlugs = scope.MCPServers
			policy.SkillSlugs = scope.SkillSlugs
		}
	}
	if len(prof.DefaultPolicy) > 0 {
		var dp struct {
			MaxToolTurns        int    `json:"max_tool_turns"`
			ContextBudgetTokens int    `json:"context_budget_tokens"`
			ApprovalMode        string `json:"approval_mode"`
			AutoCompact         *bool  `json:"auto_compact"`
		}
		if json.Unmarshal(prof.DefaultPolicy, &dp) == nil {
			policy.MaxToolTurns = dp.MaxToolTurns
			policy.ContextBudgetTokens = dp.ContextBudgetTokens
			policy.ApprovalPolicy = strings.TrimSpace(dp.ApprovalMode)
			policy.AutoCompact = dp.AutoCompact
		}
	}
	return policy
}

func normalizeConversationMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case coreconv.ModeDirect,
		coreconv.ModeMention,
		coreconv.ModeRoundRobin,
		coreconv.ModeModerator,
		coreconv.ModeParallelSynthesis,
		coreconv.ModeDebate,
		coreconv.ModeRelay:
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return coreconv.ModeDirect
	}
}

// BuildExternalRunUsageRecord extracts a gateway usage record from an external run's token usage payload.
func BuildExternalRunUsageRecord(conv coreconv.Conversation, run coreconv.AgentRun, userID string, tokenUsageRaw json.RawMessage) gateway.UsageRecord {
	return buildExternalRunUsageRecord(conv, run, userID, tokenUsageRaw)
}

func buildExternalRunUsageRecord(conv coreconv.Conversation, run coreconv.AgentRun, userID string, tokenUsageRaw json.RawMessage) gateway.UsageRecord {
	var parsed struct {
		Model              string `json:"model"`
		PromptTokens       int    `json:"prompt_tokens"`
		InputTokens        int    `json:"input_tokens"`
		CompletionTokens   int    `json:"completion_tokens"`
		OutputTokens       int    `json:"output_tokens"`
		CachedTokens       int    `json:"cached_tokens"`
		ReasoningTokens    int    `json:"reasoning_tokens"`
		CacheWrite5mTokens int    `json:"cache_write_5m_tokens"`
		CacheWrite1hTokens int    `json:"cache_write_1h_tokens"`
		LatencyMS          int    `json:"latency_ms"`
	}
	if len(tokenUsageRaw) > 0 {
		_ = json.Unmarshal(tokenUsageRaw, &parsed)
	}
	promptTokens := parsed.PromptTokens
	if promptTokens == 0 {
		promptTokens = parsed.InputTokens
	}
	completionTokens := parsed.CompletionTokens
	if completionTokens == 0 {
		completionTokens = parsed.OutputTokens
	}
	model := strings.TrimSpace(parsed.Model)
	if model == "" {
		model = strings.TrimSpace(run.ModelAlias)
	}
	if model == "" {
		model = strings.TrimSpace(run.Engine)
	}
	zeroCost := int64(0)
	return gateway.UsageRecord{
		OrgID:              conv.OrgID,
		UserID:             strings.TrimSpace(userID),
		SpaceID:            conv.SpaceID,
		ConversationID:     conv.ID,
		RunID:              run.ID,
		Model:              model,
		Source:             "byos_local",
		PromptTokens:       promptTokens,
		CompletionTokens:   completionTokens,
		CachedTokens:       parsed.CachedTokens,
		ReasoningTokens:    parsed.ReasoningTokens,
		CacheWrite5mTokens: parsed.CacheWrite5mTokens,
		CacheWrite1hTokens: parsed.CacheWrite1hTokens,
		CostMicros:         &zeroCost,
		EstimatedCostCents: &zeroCost,
		LatencyMS:          parsed.LatencyMS,
	}
}

func (h *Handler) handleConversationEvents(w http.ResponseWriter, r *http.Request) {
	if h.Conversations == nil {
		http.Error(w, "conversations service unavailable", http.StatusServiceUnavailable)
		return
	}
	convID := chi.URLParam(r, "id")
	access, err := h.requireConversationAccess(r.Context(), convID, auth.PermRead)
	if err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	userID := access.Principal.User.ID
	convID = access.Conv.ID
	if h.HA != nil {
		if ownerNode := h.resolveRemoteRunOwnerNode(r.Context(), convID, strings.TrimSpace(r.URL.Query().Get("run_id"))); ownerNode != "" {
			if ha.DetectProxyLoop(r, h.HA.NodeID()) {
				slog.Warn("ha sse proxy loop detected; falling back to local DB tail",
					"node_id", h.HA.NodeID(),
					"owner_node", ownerNode,
					"conversation_id", convID,
				)
				w.Header().Set(ha.HeaderProxyFallback, "loop-detected")
				serveConversationDBTailSSE(w, r, h.Conversations, convID, userID)
				return
			}
			if peerURL, ok := h.HA.ResolvePeerURL(ownerNode); ok {
				proxy, proxyErr := ha.NewSSEPeerProxy(
					peerURL,
					h.HA.NodeID(),
					ownerNode,
					h.HA.ClusterSecret(),
					nil,
					func(rw http.ResponseWriter, req *http.Request, pErr error) {
						slog.Warn("ha sse peer proxy failed; falling back to local DB tail",
							"node_id", h.HA.NodeID(),
							"owner_node", ownerNode,
							"peer_url", peerURL,
							"error", pErr,
						)
						rw.Header().Set(ha.HeaderProxyFallback, "peer-unreachable")
						serveConversationDBTailSSE(rw, req, h.Conversations, convID, userID)
					},
				)
				if proxyErr == nil {
					proxy.ServeHTTP(w, r)
					return
				}
				slog.Warn("failed to build ha sse peer proxy; falling back to local DB tail",
					"owner_node", ownerNode,
					"error", proxyErr,
				)
			}
			w.Header().Set(ha.HeaderProxyFallback, "db-tail")
			serveConversationDBTailSSE(w, r, h.Conversations, convID, userID)
			return
		}
	}
	h.Conversations.ServeSSE(w, r, convID, userID)
}

func isActiveAgentRunStatus(status string) bool {
	switch status {
	case coreconv.RunStatusQueued,
		coreconv.RunStatusRunning,
		coreconv.RunStatusWaitingApproval:
		return true
	default:
		return false
	}
}

func (h *Handler) resolveRemoteRunOwnerNode(ctx context.Context, convID, runID string) string {
	if h.HA == nil || h.Conversations == nil {
		return ""
	}
	runs, err := h.Conversations.ListRuns(ctx, convID)
	if err != nil || len(runs) == 0 {
		return ""
	}
	selfID := h.HA.NodeID()
	for _, run := range runs {
		if runID != "" && run.ID != runID {
			continue
		}
		if !isActiveAgentRunStatus(run.Status) {
			if runID != "" {
				return ""
			}
			continue
		}
		owner := strings.TrimSpace(run.OwnerNode)
		if owner != "" && owner != selfID {
			return owner
		}
		if owner == selfID {
			return ""
		}
	}
	return ""
}

func (h *Handler) abortConversationWithHA(ctx context.Context, conv coreconv.Conversation) error {
	if h.HA == nil {
		return h.Conversations.AbortConversation(ctx, conv.ID)
	}
	selfID := h.HA.NodeID()
	runs, err := h.Conversations.ListRuns(ctx, conv.ID)
	if err != nil {
		return h.Conversations.AbortConversation(ctx, conv.ID)
	}

	remoteOwners := make(map[string]string) // owner_node -> latest run_id
	hasLocalActive := false
	for _, run := range runs {
		if !isActiveAgentRunStatus(run.Status) {
			continue
		}
		owner := strings.TrimSpace(run.OwnerNode)
		if owner != "" && owner != selfID {
			if _, exists := remoteOwners[owner]; !exists {
				remoteOwners[owner] = run.ID
			}
		} else {
			hasLocalActive = true
		}
	}

	if len(remoteOwners) == 0 {
		return h.Conversations.AbortConversation(ctx, conv.ID)
	}

	for ownerNode, runID := range remoteOwners {
		pubErr := h.HA.Publish(ctx, ha.ControlSignal{
			Type:       ha.EventRunCancel,
			OrgID:      conv.OrgID,
			ConvID:     conv.ID,
			RunID:      runID,
			TargetNode: ownerNode,
			Reason:     "remote_stop",
		})
		if pubErr != nil {
			slog.Warn("ha run_cancel PG NOTIFY failed; attempting direct peer cancel fallback",
				"node_id", selfID,
				"owner_node", ownerNode,
				"conversation_id", conv.ID,
				"error", pubErr,
			)
			if peerURL, ok := h.HA.ResolvePeerURL(ownerNode); ok {
				if directErr := ha.SendInternalCancel(ctx, peerURL, ha.InternalCancelRequest{
					ConversationID: conv.ID,
					RunID:          runID,
					Reason:         "remote_stop_fallback",
				}, selfID, h.HA.ClusterSecret(), nil); directErr != nil {
					slog.Warn("ha direct peer cancel fallback failed", "owner_node", ownerNode, "error", directErr)
				}
			}
		}
	}

	if hasLocalActive {
		return h.Conversations.AbortConversation(ctx, conv.ID)
	}
	return nil
}

func (h *Handler) handleInternalClusterRunCancel(w http.ResponseWriter, r *http.Request) {
	if h.HA == nil || h.Conversations == nil {
		http.Error(w, "ha cluster cancel unavailable", http.StatusServiceUnavailable)
		return
	}
	secret := strings.TrimSpace(h.HA.ClusterSecret())
	if secret == "" {
		http.Error(w, "cluster HMAC secret not configured", http.StatusServiceUnavailable)
		return
	}
	if _, ok := ha.VerifyRequest(r, secret, time.Now().UTC(), ha.DefaultSignatureMaxSkew); !ok {
		http.Error(w, "invalid cluster HMAC signature", http.StatusUnauthorized)
		return
	}
	var req ha.InternalCancelRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil || strings.TrimSpace(req.ConversationID) == "" {
		http.Error(w, "invalid cancel request", http.StatusBadRequest)
		return
	}
	if err := h.Conversations.AbortConversation(r.Context(), strings.TrimSpace(req.ConversationID)); err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"aborted":         true,
		"conversation_id": strings.TrimSpace(req.ConversationID),
		"node_id":         h.HA.NodeID(),
	})
}

// serveConversationDBTailSSE provides graceful SSE degradation via DB cursor polling when
// a run's owner_node peer URL is unconfigured, unreachable, or guarded against proxy loops.
func serveConversationDBTailSSE(w http.ResponseWriter, r *http.Request, convSvc *coreconv.Service, convID, userID string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	lastSeq := coreconv.ParseLastEventID(r.Header.Get("Last-Event-ID"))
	if lastSeq == 0 {
		lastSeq = coreconv.ParseLastEventID(r.URL.Query().Get("after_seq"))
	}

	_, localCh, unsub := convSvc.Subscribe(convID, userID, 0)
	defer unsub()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	flusher.Flush()

	emitNewMessages := func() bool {
		msgs, err := convSvc.ListMessages(r.Context(), convID, lastSeq, 50)
		if err != nil {
			return true
		}
		for _, m := range msgs {
			if m.Seq <= lastSeq {
				continue
			}
			raw, _ := json.Marshal(m)
			ev := coreconv.StreamEvent{
				Seq:            m.Seq,
				ConversationID: convID,
				Type:           coreconv.EventMessageCreated,
				Timestamp:      m.SentAt,
				Data:           raw,
			}
			if err := coreconv.WriteSSEEvent(w, ev); err != nil {
				return false
			}
			flusher.Flush()
			lastSeq = m.Seq
		}
		return true
	}

	if !emitNewMessages() {
		return
	}

	pollTicker := time.NewTicker(250 * time.Millisecond)
	defer pollTicker.Stop()
	heartbeat := time.NewTicker(coreconv.DefaultSSEHeartbeatInterval)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-pollTicker.C:
			if !emitNewMessages() {
				return
			}
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case ev, open := <-localCh:
			if !open {
				return
			}
			if ev.Type == coreconv.EventAuthRevoked {
				_ = coreconv.WriteSSEEvent(w, ev)
				flusher.Flush()
				return
			}
		}
	}
}
