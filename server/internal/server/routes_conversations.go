package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/harness"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// --- Unified Conversations Schemas ---

type ListConversationsInput struct {
	SpaceID   string `query:"space_id"`
	SpaceSlug string `query:"space_slug"`
	ProjectID string `query:"project_id"`
	Kind      string `query:"kind"`
	Origin    string `query:"origin"`
	Status    string `query:"status"`
	Limit     int    `query:"limit" default:"50"`
	Offset    int    `query:"offset" default:"0"`
}

type ListConversationsOutput struct {
	Body struct {
		Items []conversations.Conversation `json:"items"`
	}
}

type CreateConversationInput struct {
	Body struct {
		SpaceID    string `json:"space_id,omitempty"`
		SpaceSlug  string `json:"space_slug,omitempty"`
		ProjectID  string `json:"project_id,omitempty"`
		Title      string `json:"title,omitempty"`
		Kind       string `json:"kind,omitempty" default:"dm"`
		Mode       string `json:"mode,omitempty" default:"direct"`
		Visibility string `json:"visibility,omitempty" default:"private"`
	}
}

type ConversationOutput struct {
	Body conversations.Conversation
}

type UpdateConversationInput struct {
	ID   string `path:"id"`
	Body struct {
		Title  *string         `json:"title,omitempty"`
		Pinned *bool           `json:"pinned,omitempty"`
		Policy json.RawMessage `json:"policy,omitempty"`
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
	Body conversations.CompactConversationResult
}

type ListConversationRunsOutput struct {
	Body struct {
		Items []conversations.AgentRun `json:"items"`
	}
}

type ListConversationMessagesInput struct {
	ID       string `path:"id"`
	AfterSeq int64  `query:"after_seq" default:"0"`
	Limit    int    `query:"limit" default:"100"`
}

type ListConversationMessagesOutput struct {
	Body struct {
		Items []conversations.Message `json:"items"`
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
		ExecutionLocality string   `json:"execution_locality,omitempty" enum:",server_process,server_container,electron_local,remote_node"`
		BillingMode       string   `json:"billing_mode,omitempty" enum:",byok_api,byos_subscription,local_free"`
		WorkDir           string   `json:"work_dir,omitempty"`
		AgentProfileID    string   `json:"agent_profile_id,omitempty"`
		ApprovalMode      string   `json:"approval_mode,omitempty" enum:",auto,confirm_write,confirm_all"`
		Temperature       *float64 `json:"temperature,omitempty"`
		ReasoningEffort   string   `json:"reasoning_effort,omitempty"`
		StreamingBehavior string   `json:"streaming_behavior,omitempty"`
		ExternalMessageID string   `json:"external_message_id,omitempty"`
	}
}

type SendConversationMessageOutput struct {
	Body conversations.SendUserMessageResult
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
	Body conversations.CompleteExternalRunResult
}

type KillSwitchOutput struct {
	Body conversations.KillSwitchResult
}

type ListSessionsInput struct {
	SpaceSlug string `query:"space_slug"`
}

type ListSessionsOutput struct {
	Body struct {
		Items []storage.SessionRecord `json:"items"`
	}
}

type CreateSessionInput struct {
	Body struct {
		SpaceSlug    string `json:"space_slug" default:"org-all"`
		Title        string `json:"title,omitempty"`
		Mode         string `json:"mode" default:"execute" enum:"execute,plan,deep_plan"`
		ModelPattern string `json:"model_pattern,omitempty"`
	}
}

type SessionIDInput struct {
	ID string `path:"id"`
}

type SessionOutput struct {
	Body storage.SessionRecord
}

type SendMessageInput struct {
	ID   string `path:"id"`
	Body struct {
		Message           string `json:"message" minLength:"1"`
		StreamingBehavior string `json:"streaming_behavior,omitempty" enum:",steer,followUp"`
	}
}

func checkConversationProjectAccess(ctx context.Context, deps Dependencies, projectID, spaceID string) error {
	pid := strings.TrimSpace(projectID)
	if pid == "" || deps.Projects == nil {
		return nil
	}
	proj, err := deps.Projects.GetProject(ctx, pid)
	if err != nil {
		return mapErr(err)
	}
	if spaceID != "" && proj.SpaceID != spaceID {
		return huma.Error403Forbidden("project does not belong to target space")
	}
	return checkProjectAccess(ctx, deps, proj, false)
}

func registerConversationRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-conversations",
		Method:      http.MethodGet,
		Path:        "/api/v1/conversations",
		Summary:     "List unified conversations",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *ListConversationsInput) (*ListConversationsOutput, error) {
		if deps.Conversations == nil {
			out := &ListConversationsOutput{}
			out.Body.Items = []conversations.Conversation{}
			return out, nil
		}
		projectID := strings.TrimSpace(in.ProjectID)
		if projectID != "" {
			if err := checkConversationProjectAccess(ctx, deps, projectID, strings.TrimSpace(in.SpaceID)); err != nil {
				return nil, err
			}
		}
		filter := conversations.ListConversationsFilter{
			OrgID:     currentOrgID(ctx),
			SpaceID:   strings.TrimSpace(in.SpaceID),
			SpaceSlug: strings.TrimSpace(in.SpaceSlug),
			ProjectID: projectID,
			Kind:      strings.TrimSpace(in.Kind),
			Origin:    strings.TrimSpace(in.Origin),
			Status:    strings.TrimSpace(in.Status),
			Limit:     in.Limit,
			Offset:    in.Offset,
		}
		items, err := deps.Conversations.ListConversations(ctx, filter)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []conversations.Conversation{}
		}
		// Enforce private project read ACL on returned project-bound conversations.
		if deps.Auth != nil && deps.Projects != nil && len(items) > 0 {
			checked := make(map[string]bool)
			filtered := make([]conversations.Conversation, 0, len(items))
			for _, c := range items {
				if c.ProjectID == "" {
					filtered = append(filtered, c)
					continue
				}
				allowed, seen := checked[c.ProjectID]
				if !seen {
					allowed = checkConversationProjectAccess(ctx, deps, c.ProjectID, c.SpaceID) == nil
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
		Summary:       "Create a unified conversation",
		Tags:          []string{"Conversations"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateConversationInput) (*ConversationOutput, error) {
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		spaceID := strings.TrimSpace(in.Body.SpaceID)
		spaceSlug := strings.TrimSpace(in.Body.SpaceSlug)
		if spaceID == "" && spaceSlug == "" {
			spaceSlug = "org-all"
		}
		if spaceID == "" && spaceSlug != "" && deps.Store != nil {
			if sp, err := deps.Store.GetSpaceBySlug(ctx, spaceSlug); err == nil {
				spaceID = sp.ID
			}
		}
		if spaceID != "" {
			if err := checkSpacePermission(ctx, deps, spaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		projectID := strings.TrimSpace(in.Body.ProjectID)
		if projectID != "" {
			if err := checkConversationProjectAccess(ctx, deps, projectID, spaceID); err != nil {
				return nil, err
			}
		}

		var ownerID, ownerName string
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			ownerID = p.User.ID
			ownerName = p.User.DisplayName
		}

		convMode := normalizeConversationMode(in.Body.Mode)
		conv, err := deps.Conversations.CreateConversation(ctx, conversations.CreateConversationInput{
			OrgID:            currentOrgID(ctx),
			SpaceID:          spaceID,
			SpaceSlug:        spaceSlug,
			ProjectID:        projectID,
			Title:            strings.TrimSpace(in.Body.Title),
			Kind:             strings.TrimSpace(in.Body.Kind),
			Mode:             convMode,
			Visibility:       strings.TrimSpace(in.Body.Visibility),
			OwnerID:          ownerID,
			OwnerDisplayName: ownerName,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &ConversationOutput{Body: conv}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-conversation",
		Method:      http.MethodGet,
		Path:        "/api/v1/conversations/{id}",
		Summary:     "Get a unified conversation by ID",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *IDPathInput) (*ConversationOutput, error) {
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		if err := checkConversationProjectAccess(ctx, deps, conv.ProjectID, conv.SpaceID); err != nil {
			return nil, err
		}
		return &ConversationOutput{Body: conv}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-conversation",
		Method:      http.MethodPatch,
		Path:        "/api/v1/conversations/{id}",
		Summary:     "Update conversation title, pinned status, or policy",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *UpdateConversationInput) (*ConversationOutput, error) {
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && conv.OrgID != "" && conv.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("conversation not found")
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if in.Body.Title == nil && in.Body.Pinned == nil && len(in.Body.Policy) == 0 {
			return nil, huma.Error400BadRequest("at least one of title, pinned, or policy is required")
		}
		if in.Body.Title != nil && strings.TrimSpace(*in.Body.Title) == "" {
			return nil, huma.Error400BadRequest("title cannot be empty")
		}
		updated, err := deps.Conversations.UpdateConversation(ctx, conv.ID, conversations.UpdateConversationInput{
			Title:  in.Body.Title,
			Pinned: in.Body.Pinned,
			Policy: in.Body.Policy,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &ConversationOutput{Body: updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-conversation-memory",
		Method:      http.MethodPatch,
		Path:        "/api/v1/conversations/{id}/memory",
		Summary:     "Update durable conversation memory_md (re-injected on every turn and after compaction)",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *UpdateConversationMemoryInput) (*UpdateConversationMemoryOutput, error) {
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && conv.OrgID != "" && conv.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("conversation not found")
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := deps.Conversations.UpdateConversationMemory(ctx, conv.ID, in.Body.MemoryMD)
		if err != nil {
			return nil, mapErr(err)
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
	}, func(ctx context.Context, in *IDPathInput) (*CompactConversationOutput, error) {
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && conv.OrgID != "" && conv.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("conversation not found")
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := deps.Conversations.CompactConversation(ctx, conv.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		return &CompactConversationOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-conversation-runs",
		Method:      http.MethodGet,
		Path:        "/api/v1/conversations/{id}/runs",
		Summary:     "List agent execution runs and their resolved context_manifest for a conversation",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *IDPathInput) (*ListConversationRunsOutput, error) {
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && conv.OrgID != "" && conv.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("conversation not found")
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		runs, err := deps.Conversations.ListRuns(ctx, conv.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if runs == nil {
			runs = []conversations.AgentRun{}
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
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && conv.OrgID != "" && conv.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("conversation not found")
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		_ = abortConversationWithHA(ctx, deps, conv)
		if err := deps.Conversations.DeleteConversation(ctx, conv.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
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
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		if err := checkConversationProjectAccess(ctx, deps, conv.ProjectID, conv.SpaceID); err != nil {
			return nil, err
		}
		items, err := deps.Conversations.ListMessages(ctx, in.ID, in.AfterSeq, in.Limit)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []conversations.Message{}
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
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := checkConversationProjectAccess(ctx, deps, conv.ProjectID, conv.SpaceID); err != nil {
			return nil, err
		}

		text := strings.TrimSpace(in.Body.Content)
		if text == "" {
			text = strings.TrimSpace(in.Body.Message)
		}
		if text == "" {
			return nil, huma.Error400BadRequest("content is required")
		}

		orgID := currentOrgID(ctx)
		engine := strings.TrimSpace(in.Body.Engine)
		modelAlias := strings.TrimSpace(in.Body.ModelAlias)
		billingMode := strings.TrimSpace(in.Body.BillingMode)
		computeNodeID := strings.TrimSpace(in.Body.ComputeNodeID)
		computeNodeSlug := strings.TrimSpace(in.Body.ComputeNodeSlug)
		profileID := strings.TrimSpace(in.Body.AgentProfileID)
		var agentPolicy *conversations.AgentPolicy

		if profileID != "" && deps.AgentRooms != nil {
			prof, pErr := deps.AgentRooms.GetProfile(ctx, orgID, profileID)
			if pErr != nil {
				return nil, mapErr(pErr)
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
				computeNodeSlug = agentrooms.ExtractTargetNodeSlug(prof.NodeSelector)
			}
			agentPolicy = buildAgentPolicyFromProfile(prof)
		}
		if reqApproval := strings.TrimSpace(in.Body.ApprovalMode); reqApproval != "" {
			if agentPolicy == nil {
				agentPolicy = &conversations.AgentPolicy{}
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
			} else if computeNodeSlug == "" && deps.DevStudio != nil {
				if nodes, nErr := deps.DevStudio.ListNodes(ctx, devstudio.ListNodesFilter{OrgID: orgID}); nErr == nil {
					for _, n := range nodes {
						if n.ID == computeNodeID {
							computeNodeSlug = n.Slug
							break
						}
					}
				}
			}
		}
		if computeNodeID == "" && computeNodeSlug != "" && deps.DevStudio != nil {
			if node, nErr := deps.DevStudio.GetNodeBySlug(ctx, orgID, computeNodeSlug); nErr == nil && node != nil {
				computeNodeID = node.ID
			}
		}

		spacePolicy := resolveSpaceModelPolicy(ctx, deps, conv.SpaceID)

		actor := conversations.Actor{
			OrgID:             orgID,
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
			Temperature:       in.Body.Temperature,
			ReasoningEffort:   strings.TrimSpace(in.Body.ReasoningEffort),
		}
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			actor.UserID = p.User.ID
			actor.DisplayName = p.User.DisplayName
			actor.Role = p.User.Role
		}

		res, err := deps.Conversations.SendUserMessage(ctx, actor, in.ID, text, in.Body.Mode)
		if err != nil {
			return nil, mapErr(err)
		}
		return &SendConversationMessageOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "sync-conversation-run",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/runs/{run_id}/sync",
		Summary:     "Sync checkpoint or terminal state for an externally executed run (electron_local)",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *SyncConversationRunInput) (*SyncConversationRunOutput, error) {
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && conv.OrgID != "" && conv.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("conversation not found")
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}

		existingRun, err := deps.Conversations.GetRun(ctx, strings.TrimSpace(in.RunID))
		if err != nil {
			return nil, mapErr(err)
		}
		if existingRun.ConversationID != conv.ID {
			return nil, huma.Error404NotFound("run not found")
		}
		if existingRun.ExecutionLocality != conversations.LocalityElectronLocal {
			return nil, huma.Error403Forbidden("external run sync is only permitted for electron_local runs")
		}
		if deps.Auth != nil {
			p, ok := auth.PrincipalFromContext(ctx)
			if !ok {
				return nil, huma.Error401Unauthorized("authentication required")
			}
			isAdmin := p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
			if !isAdmin && (existingRun.TriggeredByUserID == "" || existingRun.TriggeredByUserID != p.User.ID) {
				return nil, huma.Error403Forbidden("only the run initiator or org admin may sync this run")
			}
		}

		res, err := deps.Conversations.CompleteExternalRun(ctx, conversations.CompleteExternalRunInput{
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
			if errors.Is(err, conversations.ErrLeaseStale) {
				return nil, &gatewayStatusError{
					OK:      false,
					Code:    "ERR_LEASE_STALE",
					Message: err.Error(),
					status:  http.StatusConflict,
				}
			}
			return nil, mapErr(err)
		}

		if strings.EqualFold(strings.TrimSpace(in.Body.Phase), conversations.SyncPhaseFinal) && !res.Deduplicated && deps.Gateway != nil {
			var userID string
			if p, ok := auth.PrincipalFromContext(ctx); ok {
				userID = p.User.ID
			}
			if userID == "" {
				userID = res.Run.TriggeredByUserID
			}
			usageRec := buildExternalRunUsageRecord(conv, res.Run, userID, in.Body.TokenUsage)
			if uErr := deps.Gateway.RecordUsage(ctx, usageRec); uErr != nil {
				slog.Warn("failed to record byos_local usage for external run", "run_id", res.Run.ID, "error", uErr)
			}
		}

		return &SyncConversationRunOutput{Body: res}, nil
	})

	abortHandler := func(ctx context.Context, in *IDPathInput) (*AbortOutput, error) {
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		conv, err := deps.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := abortConversationWithHA(ctx, deps, conv); err != nil {
			return nil, mapErr(err)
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
		if deps.Conversations == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "conversations service requires PostgreSQL backend")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := deps.Conversations.KillSwitchAll(ctx, p.Org.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.HA != nil {
			if pubErr := deps.HA.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventKillSwitch,
				OrgID:  p.Org.ID,
				Reason: "kill_switch",
			}); pubErr != nil {
				slog.Warn("failed to broadcast kill_switch control signal", "org_id", p.Org.ID, "error", pubErr)
			}
		}
		return &KillSwitchOutput{Body: res}, nil
	})
}

func buildAgentPolicyFromProfile(prof agentrooms.AgentProfile) *conversations.AgentPolicy {
	policy := &conversations.AgentPolicy{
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
	case conversations.ModeDirect,
		conversations.ModeMention,
		conversations.ModeRoundRobin,
		conversations.ModeModerator,
		conversations.ModeParallelSynthesis,
		conversations.ModeDebate,
		conversations.ModeRelay:
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return conversations.ModeDirect
	}
}

func buildExternalRunUsageRecord(conv conversations.Conversation, run conversations.AgentRun, userID string, tokenUsageRaw json.RawMessage) gateway.UsageRecord {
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

func handleConversationEvents(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Conversations == nil {
			http.Error(w, "conversations service unavailable", http.StatusServiceUnavailable)
			return
		}
		convID := chi.URLParam(r, "id")
		conv, err := deps.Conversations.GetConversation(r.Context(), convID)
		if err != nil {
			if errors.Is(err, conversations.ErrNotFound) {
				http.Error(w, "conversation not found", http.StatusNotFound)
				return
			}
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		var userID string
		if p, ok := auth.PrincipalFromContext(r.Context()); ok {
			userID = p.User.ID
			if deps.Auth != nil {
				allowed, permErr := deps.Auth.CanAccessSpace(r.Context(), p.User, conv.SpaceID, auth.PermRead)
				if permErr != nil {
					http.Error(w, permErr.Error(), http.StatusInternalServerError)
					return
				}
				if !allowed {
					http.Error(w, "forbidden", http.StatusForbidden)
					return
				}
			}
		}
		if deps.HA != nil {
			if ownerNode := resolveRemoteRunOwnerNode(r.Context(), deps, convID, strings.TrimSpace(r.URL.Query().Get("run_id"))); ownerNode != "" {
				if ha.DetectProxyLoop(r, deps.HA.NodeID()) {
					slog.Warn("ha sse proxy loop detected; falling back to local DB tail",
						"node_id", deps.HA.NodeID(),
						"owner_node", ownerNode,
						"conversation_id", convID,
					)
					w.Header().Set(ha.HeaderProxyFallback, "loop-detected")
					serveConversationDBTailSSE(w, r, deps.Conversations, convID, userID)
					return
				}
				if peerURL, ok := deps.HA.ResolvePeerURL(ownerNode); ok {
					proxy, proxyErr := ha.NewSSEPeerProxy(
						peerURL,
						deps.HA.NodeID(),
						ownerNode,
						deps.HA.ClusterSecret(),
						nil,
						func(rw http.ResponseWriter, req *http.Request, pErr error) {
							slog.Warn("ha sse peer proxy failed; falling back to local DB tail",
								"node_id", deps.HA.NodeID(),
								"owner_node", ownerNode,
								"peer_url", peerURL,
								"error", pErr,
							)
							rw.Header().Set(ha.HeaderProxyFallback, "peer-unreachable")
							serveConversationDBTailSSE(rw, req, deps.Conversations, convID, userID)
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
				serveConversationDBTailSSE(w, r, deps.Conversations, convID, userID)
				return
			}
		}
		deps.Conversations.ServeSSE(w, r, convID, userID)
	}
}

func registerSessionRoutes(api huma.API, deps Dependencies) {
	checkSessionSpace := func(ctx context.Context, rec storage.SessionRecord, requiredPerm string) error {
		if deps.Auth == nil {
			return nil
		}
		spaceID, err := resolveSpaceID(ctx, deps, rec.SpaceID, rec.SpaceSlug)
		if err != nil {
			return mapErr(err)
		}
		if spaceID == "" {
			return huma.Error403Forbidden("session space cannot be resolved")
		}
		return checkSpacePermission(ctx, deps, spaceID, requiredPerm)
	}

	huma.Register(api, huma.Operation{
		OperationID: "list-sessions",
		Method:      http.MethodGet,
		Path:        "/api/v1/sessions",
		Summary:     "List pi agent sessions",
		Tags:        []string{"Sessions"},
	}, func(ctx context.Context, in *ListSessionsInput) (*ListSessionsOutput, error) {
		if slug := strings.TrimSpace(in.SpaceSlug); slug != "" && deps.Auth != nil {
			sp, err := deps.Store.GetSpaceBySlug(ctx, slug)
			if err != nil {
				return nil, mapErr(err)
			}
			if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
		}
		items, err := deps.Store.ListSessions(ctx, in.SpaceSlug)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && len(items) > 0 {
			allowedSpaces, err := listAccessibleSpaces(ctx, deps, auth.PermRead)
			if err != nil {
				return nil, err
			}
			allowedIDs := make(map[string]struct{}, len(allowedSpaces))
			allowedSlugs := make(map[string]struct{}, len(allowedSpaces))
			for _, sp := range allowedSpaces {
				allowedIDs[sp.ID] = struct{}{}
				allowedSlugs[sp.Slug] = struct{}{}
			}
			filtered := make([]storage.SessionRecord, 0, len(items))
			for _, item := range items {
				if _, ok := allowedIDs[item.SpaceID]; ok {
					filtered = append(filtered, item)
					continue
				}
				if _, ok := allowedSlugs[item.SpaceSlug]; ok {
					filtered = append(filtered, item)
				}
			}
			items = filtered
		}
		if items == nil {
			items = []storage.SessionRecord{}
		}
		out := &ListSessionsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-session",
		Method:        http.MethodPost,
		Path:          "/api/v1/sessions",
		Summary:       "Create a new pi agent session bound to a space",
		Tags:          []string{"Sessions"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateSessionInput) (*SessionOutput, error) {
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Body.SpaceSlug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if deps.VFS != nil {
			if _, err := deps.VFS.EnsureSpaceRoot(sp.Slug, sp.Name, sp.Description); err != nil {
				return nil, mapErr(err)
			}
		}
		rec, err := deps.Harness.CreateSession(ctx, sp, in.Body.Title, in.Body.Mode, in.Body.ModelPattern)
		if err != nil {
			return nil, mapErr(err)
		}
		return &SessionOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-session",
		Method:      http.MethodGet,
		Path:        "/api/v1/sessions/{id}",
		Summary:     "Get session state and message snapshot",
		Tags:        []string{"Sessions"},
	}, func(ctx context.Context, in *SessionIDInput) (*SessionOutput, error) {
		rec, err := deps.Harness.GetSession(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSessionSpace(ctx, rec, auth.PermRead); err != nil {
			return nil, err
		}
		return &SessionOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "send-session-message",
		Method:        http.MethodPost,
		Path:          "/api/v1/sessions/{id}/messages",
		Summary:       "Send a prompt to the session pi RPC worker",
		Tags:          []string{"Sessions"},
		DefaultStatus: http.StatusAccepted,
	}, func(ctx context.Context, in *SendMessageInput) (*SessionOutput, error) {
		existing, err := deps.Harness.GetSession(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSessionSpace(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		rec, err := deps.Harness.SendPrompt(ctx, in.ID, in.Body.Message, in.Body.StreamingBehavior)
		if err != nil {
			return nil, mapErr(err)
		}
		return &SessionOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "abort-session",
		Method:      http.MethodPost,
		Path:        "/api/v1/sessions/{id}/abort",
		Summary:     "Abort active agent execution",
		Tags:        []string{"Sessions"},
	}, func(ctx context.Context, in *SessionIDInput) (*AbortOutput, error) {
		existing, err := deps.Harness.GetSession(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSessionSpace(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := deps.Harness.Abort(ctx, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &AbortOutput{}
		out.Body.Aborted = true
		return out, nil
	})
}

func handleSessionEvents(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Harness == nil {
			http.Error(w, "harness unavailable", http.StatusServiceUnavailable)
			return
		}
		sessionID := chi.URLParam(r, "id")
		if deps.Auth != nil {
			rec, err := deps.Harness.GetSession(r.Context(), sessionID)
			if err != nil {
				writeRawErr(w, err)
				return
			}
			spaceID, err := resolveSpaceID(r.Context(), deps, rec.SpaceID, rec.SpaceSlug)
			if err != nil {
				writeRawErr(w, err)
				return
			}
			if spaceID == "" {
				http.Error(w, "insufficient space permission", http.StatusForbidden)
				return
			}
			if err := checkSpacePermission(r.Context(), deps, spaceID, auth.PermRead); err != nil {
				writeHumaOrPlainErr(w, err)
				return
			}
		}
		var afterSeq int64
		if rawLast := r.Header.Get("Last-Event-ID"); rawLast != "" {
			afterSeq, _ = strconv.ParseInt(rawLast, 10, 64)
		} else if q := r.URL.Query().Get("after_seq"); q != "" {
			afterSeq, _ = strconv.ParseInt(q, 10, 64)
		}

		missed, ch, cancel, err := deps.Harness.Subscribe(r.Context(), sessionID, afterSeq)
		if err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				http.Error(w, "session not found", http.StatusNotFound)
				return
			}
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		defer cancel()

		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "streaming unsupported", http.StatusInternalServerError)
			return
		}

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.Header().Set("X-Accel-Buffering", "no")

		writeEvent := func(ev harness.StreamEvent) error {
			payload, _ := json.Marshal(ev)
			if _, err := fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", ev.Seq, ev.Type, payload); err != nil {
				return err
			}
			flusher.Flush()
			return nil
		}

		for _, ev := range missed {
			if err := writeEvent(ev); err != nil {
				return
			}
		}

		heartbeat := time.NewTicker(15 * time.Second)
		defer heartbeat.Stop()

		for {
			select {
			case <-r.Context().Done():
				return
			case <-heartbeat.C:
				if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
					return
				}
				flusher.Flush()
			case ev, open := <-ch:
				if !open {
					return
				}
				if err := writeEvent(ev); err != nil {
					return
				}
			}
		}
	}
}

// --- M5: mod-agent-rooms (Multi-AI Group Chat & Omnichannel Import) Schemas & Routes ---

type ListAgentProfilesInput struct {
	SpaceID   string `query:"space_id"`
	SpaceSlug string `query:"space_slug"`
	Kind      string `query:"kind"`
	Status    string `query:"status"`
}

type ListAgentProfilesOutput struct {
	Body struct {
		Items []agentrooms.AgentProfile `json:"items"`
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
	Body agentrooms.AgentProfile
}

type UpdateAgentProfileBodyInput struct {
	ID   string `path:"id"`
	Body agentrooms.UpdateProfileInput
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
		Count    int                        `json:"count"`
		Promoted []agentrooms.PromoteResult `json:"promoted"`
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
		ConversationID        string                   `json:"conversation_id"`
		Mode                  string                   `json:"mode"`
		RoundsExecuted        int                      `json:"rounds_executed"`
		Outputs               []agentrooms.AgentOutput `json:"outputs"`
		Synthesis             *agentrooms.AgentOutput  `json:"synthesis,omitempty"`
		Replies               []RoomTurnReplyView      `json:"replies"`
		Messages              []agentrooms.RoomMessage `json:"messages"`
		Summary               string                   `json:"summary,omitempty"`
		TotalPromptTokens     int64                    `json:"total_prompt_tokens"`
		TotalCompletionTokens int64                    `json:"total_completion_tokens"`
		TotalTokens           int64                    `json:"total_tokens"`
		TotalCostCents        int64                    `json:"total_cost_cents"`
		ConsecutiveAgentTurns int                      `json:"consecutive_agent_turns"`
		LastSeq               int64                    `json:"last_seq"`
		TruncatedAgents       int                      `json:"truncated_agents,omitempty"`
	}
}

type RoomStopOutput struct {
	Body agentrooms.StopRoomResult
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
	case agentrooms.AgentKindExternalACP:
		return agentrooms.EngineACPCodex
	case agentrooms.AgentKindExternalMCP:
		return agentrooms.EngineMCP
	case agentrooms.AgentKindWebhookBot:
		return agentrooms.EngineWebhook
	default:
		return agentrooms.EnginePi
	}
}

func registerAgentRoomRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-agent-profiles",
		Method:      http.MethodGet,
		Path:        "/api/v1/agent-profiles",
		Summary:     "List internal and external AI agent profiles for multi-agent rooms (mod-agent-rooms)",
		Tags:        []string{"AgentRooms"},
	}, func(ctx context.Context, in *ListAgentProfilesInput) (*ListAgentProfilesOutput, error) {
		if deps.AgentRooms == nil {
			out := &ListAgentProfilesOutput{}
			out.Body.Items = []agentrooms.AgentProfile{}
			return out, nil
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		if spaceID == "" && strings.TrimSpace(in.SpaceSlug) != "" {
			sp, err := deps.Store.GetSpaceBySlug(ctx, strings.TrimSpace(in.SpaceSlug))
			if err != nil {
				return nil, mapErr(err)
			}
			if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			spaceID = sp.ID
		} else if spaceID != "" {
			if err := checkSpacePermission(ctx, deps, spaceID, auth.PermRead); err != nil {
				return nil, err
			}
		}
		items, err := deps.AgentRooms.ListProfiles(ctx, agentrooms.ListProfilesFilter{
			OrgID:          currentOrgID(ctx),
			SpaceID:        spaceID,
			IncludeOrgWide: true,
			Kind:           strings.TrimSpace(in.Kind),
			Status:         strings.TrimSpace(in.Status),
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []agentrooms.AgentProfile{}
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
		if deps.AgentRooms == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "agent-rooms module unavailable")
		}
		spaceID := strings.TrimSpace(in.Body.SpaceID)
		if spaceID == "" && strings.TrimSpace(in.Body.SpaceSlug) != "" {
			sp, err := deps.Store.GetSpaceBySlug(ctx, strings.TrimSpace(in.Body.SpaceSlug))
			if err != nil {
				return nil, mapErr(err)
			}
			spaceID = sp.ID
		}
		if spaceID != "" {
			if err := checkSpacePermission(ctx, deps, spaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		prof, err := deps.AgentRooms.CreateProfile(ctx, agentrooms.CreateProfileInput{
			OrgID:         currentOrgID(ctx),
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
			CreatedBy:     currentUserID(ctx),
		})
		if err != nil {
			return nil, mapErr(err)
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
		if deps.AgentRooms == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "agent-rooms module unavailable")
		}
		existing, err := deps.AgentRooms.GetProfile(ctx, currentOrgID(ctx), in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if existing.SpaceID != "" {
			if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		} else if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		updated, err := deps.AgentRooms.UpdateProfile(ctx, currentOrgID(ctx), in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		return &AgentProfileOutput{Body: updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-agent-profile",
		Method:      http.MethodDelete,
		Path:        "/api/v1/agent-profiles/{id}",
		Summary:     "Delete an agent profile",
		Tags:        []string{"AgentRooms"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.AgentRooms == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "agent-rooms module unavailable")
		}
		existing, err := deps.AgentRooms.GetProfile(ctx, currentOrgID(ctx), in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if existing.SpaceID != "" {
			if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		} else if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if err := deps.AgentRooms.DeleteProfile(ctx, currentOrgID(ctx), in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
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
		if deps.AgentRooms == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "agent-rooms module unavailable")
		}
		if deps.Conversations != nil {
			conv, err := deps.Conversations.GetConversation(ctx, in.ID)
			if err != nil {
				return nil, mapErr(err)
			}
			if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		pool := pgPoolFromDeps(deps)
		if pool == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "database pool unavailable")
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
		if len(seqs) == 0 && deps.Conversations != nil {
			if msgs, mErr := deps.Conversations.ListMessages(ctx, in.ID, 0, 200); mErr == nil && len(msgs) > 0 {
				seqs = append(seqs, msgs[len(msgs)-1].Seq)
			}
		}
		if len(seqs) == 0 {
			return nil, huma.Error400BadRequest("seq or seqs is required")
		}
		indexer := agentrooms.NewPGKBIndexer(pool)
		promoted := make([]agentrooms.PromoteResult, 0, len(seqs))
		for _, seq := range seqs {
			res, err := deps.AgentRooms.PromoteMessageToKB(ctx, in.ID, seq, indexer)
			if err != nil {
				return nil, mapErr(err)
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
		if deps.AgentRooms == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "agent-rooms module unavailable")
		}
		if deps.Conversations != nil {
			conv, err := deps.Conversations.GetConversation(ctx, in.ID)
			if err != nil {
				return nil, mapErr(err)
			}
			if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		res, err := deps.AgentRooms.RunRoomTurn(ctx, agentrooms.RoomTurnInput{
			OrgID:                 currentOrgID(ctx),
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
			return nil, mapErr(err)
		}
		if res.Outputs == nil {
			res.Outputs = []agentrooms.AgentOutput{}
		}
		replies := make([]RoomTurnReplyView, 0, len(res.Outputs)+1)
		messages := make([]agentrooms.RoomMessage, 0, len(res.Outputs)+1)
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
	}, func(ctx context.Context, in *IDPathInput) (*RoomStopOutput, error) {
		if deps.AgentRooms == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "agent-rooms module unavailable")
		}
		if deps.Conversations != nil {
			conv, err := deps.Conversations.GetConversation(ctx, in.ID)
			if err != nil {
				return nil, mapErr(err)
			}
			if err := checkSpacePermission(ctx, deps, conv.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		res := deps.AgentRooms.StopRoom(in.ID)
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
		if deps.AgentRooms == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "agent-rooms module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := deps.AgentRooms.ImportHistory(ctx, agentrooms.ImportInput{
			OrgID:             currentOrgID(ctx),
			SpaceID:           sp.ID,
			SpaceSlug:         sp.Slug,
			OwnerID:           currentUserID(ctx),
			Format:            in.Body.Format,
			Title:             in.Body.Title,
			ExternalThreadKey: in.Body.ExternalThreadKey,
			RawText:           in.Body.RawText,
		})
		if err != nil {
			return nil, mapErr(err)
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

func serveConversationDBTailSSE(w http.ResponseWriter, r *http.Request, convSvc *conversations.Service, convID, userID string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	lastSeq := conversations.ParseLastEventID(r.Header.Get("Last-Event-ID"))
	if lastSeq == 0 {
		lastSeq = conversations.ParseLastEventID(r.URL.Query().Get("after_seq"))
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
			ev := conversations.StreamEvent{
				Seq:            m.Seq,
				ConversationID: convID,
				Type:           conversations.EventMessageCreated,
				Timestamp:      m.SentAt,
				Data:           raw,
			}
			if err := conversations.WriteSSEEvent(w, ev); err != nil {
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
	heartbeat := time.NewTicker(conversations.DefaultSSEHeartbeatInterval)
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
			if ev.Type == conversations.EventAuthRevoked {
				_ = conversations.WriteSSEEvent(w, ev)
				flusher.Flush()
				return
			}
		}
	}
}

const (
	maxMeetingAudioUploadBytes = 64 << 20 // 64 MiB raw audio/video payload
	maxMeetingAudioJSONBytes   = 96 << 20 // 96 MiB base64 JSON envelope
)
