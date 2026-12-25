package agent

import (
	"context"
	"encoding/json"
	"errors"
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
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	runtimeagent "github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, runtimeagent.ErrLocalOnlyViolation):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, runtimeagent.ErrHITLTimeout):
			return http.StatusGatewayTimeout, "APPROVAL_TIMEOUT"
		case errors.Is(err, runtimeagent.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, runtimeagent.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, runtimeagent.ErrLeaseStale):
			return http.StatusConflict, "ERR_LEASE_STALE"
		case errors.Is(err, runtimeagent.ErrInvalid):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, runtimeagent.ErrAdmissionDenied),
			errors.Is(err, runtimeagent.ErrRunnerUnavailable):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes the Layer 1/2 Headless Agent Execution Kernel HTTP API (`/api/v1/agent/runs`),
// operating independently of optional Layer 3 `ext-conversations`.
type Handler struct {
	Auth       *auth.Service
	Store      storage.Store
	Gateway    *gateway.Store
	Audit      *coreops.AuditService
	Agent      *runtimeagent.Service
	Compute    *compute.Service
	HA         *ha.ControlBus
	AgentRooms contracts.AgentProfileLookupBridge

	mu sync.RWMutex
}

// SetAgentRooms safely attaches or detaches the optional AgentRooms profile lookup bridge.
func (h *Handler) SetAgentRooms(b contracts.AgentProfileLookupBridge) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.AgentRooms = b
	h.mu.Unlock()
}

func (h *Handler) agentRooms() contracts.AgentProfileLookupBridge {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	b := h.AgentRooms
	h.mu.RUnlock()
	return b
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(r chi.Router, _ httpx.StreamingMounter) {
	if h.HA != nil {
		r.Post(ha.InternalRunCancelPath, h.handleInternalClusterRunCancel)
	}
}

func (h *Handler) handleInternalClusterRunCancel(w http.ResponseWriter, r *http.Request) {
	if h.HA == nil || h.Agent == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "ha cluster cancel unavailable")
		return
	}
	secret := strings.TrimSpace(h.HA.ClusterSecret())
	if secret == "" {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "cluster HMAC secret not configured")
		return
	}
	if _, ok := ha.VerifyRequest(r, secret, time.Now().UTC(), ha.DefaultSignatureMaxSkew); !ok {
		httpx.WriteJSONStatusError(w, http.StatusUnauthorized, "invalid cluster HMAC signature")
		return
	}
	var req ha.InternalCancelRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid cancel request")
		return
	}
	runID := strings.TrimSpace(req.RunID)
	convID := strings.TrimSpace(req.ConversationID)
	if convID == "" && runID == "" {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid cancel request: conversation_id or run_id required")
		return
	}
	if runID != "" {
		if _, err := h.Agent.CancelRun(r.Context(), runID, "ha_cancel"); err != nil && !errors.Is(err, runtimeagent.ErrNotFound) {
			httpx.WriteRawErr(w, err)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"aborted":         true,
		"conversation_id": convID,
		"run_id":          runID,
		"node_id":         h.HA.NodeID(),
	})
}

type CreateAgentRunInput struct {
	Body struct {
		SpaceID             string   `json:"space_id,omitempty" doc:"Target space UUID (either space_id or space_slug is required)"`
		SpaceSlug           string   `json:"space_slug,omitempty" doc:"Target space slug (either space_id or space_slug is required)"`
		ConversationID      string   `json:"conversation_id,omitempty" doc:"Optional soft conversation correlation UUID"`
		Prompt              string   `json:"prompt,omitempty" doc:"User prompt text (required unless execution_locality is desktop_local)"`
		Engine              string   `json:"engine,omitempty" doc:"Agent runtime engine (e.g. pi, gateway, acp:claude, cli:codex)"`
		ModelAlias          string   `json:"model_alias,omitempty" doc:"Model alias configured in Gateway"`
		Mode                string   `json:"mode,omitempty" enum:"execute,plan,deep_plan" doc:"Execution mode"`
		ExecutionLocality   string   `json:"execution_locality,omitempty" enum:"server_process,server_container,desktop_local,remote_node"`
		BillingMode         string   `json:"billing_mode,omitempty" enum:"byok_api,byos_subscription,local_free"`
		ComputeNodeID       string   `json:"compute_node_id,omitempty" doc:"Optional compute node UUID or slug"`
		ComputeNodeSlug     string   `json:"compute_node_slug,omitempty" doc:"Optional compute node slug"`
		WorkDir             string   `json:"work_dir,omitempty" doc:"Optional working directory for local/remote runtimes"`
		ParentRunID         string   `json:"parent_run_id,omitempty" doc:"Optional parent agent_run UUID"`
		ThreadRootMessageID *int64   `json:"thread_root_message_id,omitempty" doc:"Optional thread root message id"`
		AgentProfileID      string   `json:"agent_profile_id,omitempty" doc:"Optional AI Employee profile UUID"`
		ApprovalMode        string   `json:"approval_mode,omitempty" enum:"auto,confirm_write,confirm_all"`
		Locale              string   `json:"locale,omitempty"`
		Temperature         *float64 `json:"temperature,omitempty"`
		ReasoningEffort     string   `json:"reasoning_effort,omitempty"`
		Wait                bool     `json:"wait,omitempty" doc:"Wait synchronously until run completes (bounded by timeout_seconds)"`
		TimeoutSeconds      int      `json:"timeout_seconds,omitempty" doc:"Synchronous wait timeout in seconds (max 180)"`
	}
}

type CreateAgentRunOutput struct {
	Body runtimeagent.StartRunResult
}

type ListAgentRunsInput struct {
	SpaceID        string `query:"space_id"`
	SpaceSlug      string `query:"space_slug"`
	ConversationID string `query:"conversation_id"`
	Status         string `query:"status"`
	Limit          int    `query:"limit"`
	Offset         int    `query:"offset"`
}

type ListAgentRunsOutput struct {
	Body struct {
		Items []runtimeagent.AgentRun `json:"items"`
	}
}

type RunIDPathInput struct {
	RunID string `path:"run_id"`
}

type GetAgentRunOutput struct {
	Body struct {
		Run    runtimeagent.AgentRun `json:"run"`
		Output string                `json:"output,omitempty"`
	}
}

type CancelAgentRunInput struct {
	RunID string `path:"run_id"`
	Body  struct {
		Reason string `json:"reason,omitempty"`
	}
}

type CancelAgentRunOutput struct {
	Body struct {
		Run      runtimeagent.AgentRun `json:"run"`
		Canceled bool                  `json:"canceled"`
	}
}

type SyncAgentRunInput struct {
	RunID string `path:"run_id"`
	Body  struct {
		LeaseEpoch        int64           `json:"lease_epoch" minimum:"1"`
		Phase             string          `json:"phase" enum:"checkpoint,final"`
		Status            string          `json:"status,omitempty"`
		ContentMD         string          `json:"content_md,omitempty"`
		ContentJSON       json.RawMessage `json:"content_json,omitempty"`
		ToolMeta          json.RawMessage `json:"tool_meta,omitempty"`
		Citations         json.RawMessage `json:"citations,omitempty"`
		TokenUsage        json.RawMessage `json:"token_usage,omitempty"`
		ExternalMessageID string          `json:"external_message_id,omitempty"`
		ExternalSessionID string          `json:"external_session_id,omitempty"`
		RunnerMeta        json.RawMessage `json:"runner_meta,omitempty"`
		Error             string          `json:"error,omitempty"`
		BillingMode       string          `json:"billing_mode,omitempty"`
	}
}

type SyncAgentRunOutput struct {
	Body runtimeagent.SyncRunResult
}

type leaseStaleStatusError struct {
	OK      bool   `json:"ok"`
	Code    string `json:"code"`
	Message string `json:"message"`
	status  int
}

func (e *leaseStaleStatusError) GetStatus() int            { return e.status }
func (e *leaseStaleStatusError) Error() string             { return e.Message }
func (e *leaseStaleStatusError) ContentType(string) string { return "application/json" }

// RegisterHuma mounts the authenticated Headless Agent Run HTTP API on Huma OpenAPI 3.1.
func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "create-agent-run",
		Method:      http.MethodPost,
		Path:        "/api/v1/agent/runs",
		Summary:     "Start a headless agent execution run or acquire a desktop_local run lease",
		Tags:        []string{"Agent"},
	}, func(ctx context.Context, in *CreateAgentRunInput) (*CreateAgentRunOutput, error) {
		if h.Agent == nil {
			return nil, httpx.ErrDatabaseRequired("agent runtime service")
		}
		if h.Auth != nil {
			if _, ok := auth.PrincipalFromContext(ctx); !ok {
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
			}
		}

		spaceID, spaceSlug, err := h.resolveAuthorizedSpace(ctx, in.Body.SpaceID, in.Body.SpaceSlug, auth.PermWrite)
		if err != nil {
			return nil, err
		}

		orgID := httpx.CurrentOrgID(ctx)
		parentRunID := strings.TrimSpace(in.Body.ParentRunID)
		if parentRunID != "" {
			if _, parseErr := uuid.Parse(parentRunID); parseErr != nil {
				return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "invalid parent_run_id")
			}
			parentRun, pErr := h.Agent.GetRun(ctx, parentRunID)
			if pErr != nil || parentRun.OrgID != orgID || parentRun.SpaceID != spaceID || !h.canAccessConversationBoundRun(ctx, parentRun) {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "parent run not found")
			}
		}
		engine := strings.TrimSpace(in.Body.Engine)
		modelAlias := strings.TrimSpace(in.Body.ModelAlias)
		billingMode := strings.TrimSpace(in.Body.BillingMode)
		computeNodeID := strings.TrimSpace(in.Body.ComputeNodeID)
		computeNodeSlug := strings.TrimSpace(in.Body.ComputeNodeSlug)
		profileID := strings.TrimSpace(in.Body.AgentProfileID)
		var agentPolicy *runtimeagent.AgentPolicy

		executionLocality := strings.TrimSpace(in.Body.ExecutionLocality)
		workDir := strings.TrimSpace(in.Body.WorkDir)
		if workDir != "" && executionLocality != runtimeagent.LocalityDesktopLocal && executionLocality != runtimeagent.LocalityRemoteNode {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "work_dir is only permitted for desktop_local or remote_node runs")
		}

		spacePolicy := httpx.ResolveSpaceModelPolicy(ctx, h.Gateway, h.Store, spaceID)
		if ar := h.agentRooms(); profileID != "" && ar != nil {
			prof, pErr := ar.GetProfile(ctx, orgID, profileID)
			if pErr != nil {
				return nil, httpx.MapErr(pErr)
			}
			if strings.TrimSpace(prof.SpaceID) != "" && strings.TrimSpace(prof.SpaceID) != spaceID {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "agent profile not found")
			}
			if vErr := ar.ValidateProfileForSpace(*prof, spacePolicy); vErr != nil {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", vErr.Error())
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
				computeNodeSlug = prof.TargetNodeSlug
			}
			agentPolicy = buildAgentPolicyFromSnapshot(*prof)
		}
		if reqApproval := strings.TrimSpace(in.Body.ApprovalMode); reqApproval != "" {
			reqRank := approvalPolicyRank(reqApproval)
			if reqRank == 0 {
				return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "invalid approval_mode")
			}
			if agentPolicy == nil {
				agentPolicy = &runtimeagent.AgentPolicy{ApprovalPolicy: reqApproval}
			} else if existingRank := approvalPolicyRank(agentPolicy.ApprovalPolicy); existingRank > 0 && reqRank < existingRank {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "approval_mode cannot loosen agent profile approval policy")
			} else {
				agentPolicy.ApprovalPolicy = reqApproval
			}
		}

		computeNodeID, computeNodeSlug, err = h.resolveComputeNode(ctx, orgID, computeNodeID, computeNodeSlug)
		if err != nil {
			return nil, err
		}
		meta := httpx.MetaFromContext(ctx)

		actor := runtimeagent.Actor{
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
			AgentProfileID:    profileID,
			AgentPolicy:       agentPolicy,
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

		var timeout time.Duration
		if in.Body.TimeoutSeconds > 0 {
			timeout = time.Duration(in.Body.TimeoutSeconds) * time.Second
		}

		res, err := h.Agent.CreateRun(ctx, runtimeagent.StartRunInput{
			OrgID:               orgID,
			SpaceID:             spaceID,
			SpaceSlug:           spaceSlug,
			SpaceModelPolicy:    spacePolicy,
			ConversationID:      strings.TrimSpace(in.Body.ConversationID),
			Prompt:              in.Body.Prompt,
			Engine:              engine,
			ModelAlias:          modelAlias,
			Mode:                strings.TrimSpace(in.Body.Mode),
			ExecutionLocality:   strings.TrimSpace(in.Body.ExecutionLocality),
			BillingMode:         billingMode,
			ComputeNodeID:       computeNodeID,
			ComputeNodeSlug:     computeNodeSlug,
			WorkDir:             strings.TrimSpace(in.Body.WorkDir),
			ParentRunID:         strings.TrimSpace(in.Body.ParentRunID),
			ThreadRootMessageID: in.Body.ThreadRootMessageID,
			AgentProfileID:      profileID,
			AgentPolicy:         agentPolicy,
			Locale:              actor.Locale,
			Temperature:         in.Body.Temperature,
			ReasoningEffort:     strings.TrimSpace(in.Body.ReasoningEffort),
			Actor:               actor,
			Wait:                in.Body.Wait,
			Timeout:             timeout,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CreateAgentRunOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-agent-runs",
		Method:      http.MethodGet,
		Path:        "/api/v1/agent/runs",
		Summary:     "List agent execution runs scoped to the caller's organization and accessible spaces",
		Tags:        []string{"Agent"},
	}, func(ctx context.Context, in *ListAgentRunsInput) (*ListAgentRunsOutput, error) {
		if h.Agent == nil {
			return nil, httpx.ErrDatabaseRequired("agent runtime service")
		}
		if h.Auth != nil {
			if _, ok := auth.PrincipalFromContext(ctx); !ok {
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
			}
		}
		filter := runtimeagent.ListRunsFilter{
			OrgID:          httpx.CurrentOrgID(ctx),
			ConversationID: strings.TrimSpace(in.ConversationID),
			Status:         strings.TrimSpace(in.Status),
			Limit:          in.Limit,
			Offset:         in.Offset,
		}
		if strings.TrimSpace(in.SpaceID) != "" || strings.TrimSpace(in.SpaceSlug) != "" {
			spID, _, err := h.resolveAuthorizedSpace(ctx, in.SpaceID, in.SpaceSlug, auth.PermRead)
			if err != nil {
				return nil, err
			}
			filter.SpaceID = spID
		} else {
			restrict, allowedIDs, err := httpx.ResolveSpaceAccessFilter(ctx, h.Auth, h.Store)
			if err != nil {
				return nil, err
			}
			if restrict {
				filter.AllowedSpaceIDs = allowedIDs
			}
		}
		if h.Auth != nil {
			if p, ok := auth.PrincipalFromContext(ctx); ok && !httpx.IsAdminRole(p.User.Role) {
				filter.PrivateConvOwnerUserID = p.User.ID
			}
		}
		items, err := h.Agent.ListRuns(ctx, filter)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListAgentRunsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-agent-run",
		Method:      http.MethodGet,
		Path:        "/api/v1/agent/runs/{run_id}",
		Summary:     "Get status, metadata, and output of a single agent execution run",
		Tags:        []string{"Agent"},
	}, func(ctx context.Context, in *RunIDPathInput) (*GetAgentRunOutput, error) {
		run, err := h.requireRunAccess(ctx, in.RunID, auth.PermRead)
		if err != nil {
			return nil, err
		}
		out := &GetAgentRunOutput{}
		out.Body.Run = run
		out.Body.Output = runtimeagent.ExtractOutputMD(run.RunnerMeta)
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "cancel-agent-run",
		Method:      http.MethodPost,
		Path:        "/api/v1/agent/runs/{run_id}/cancel",
		Summary:     "Cancel an active agent execution run",
		Tags:        []string{"Agent"},
	}, func(ctx context.Context, in *CancelAgentRunInput) (*CancelAgentRunOutput, error) {
		run, err := h.requireRunAccess(ctx, in.RunID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		if h.Auth != nil {
			if p, ok := auth.PrincipalFromContext(ctx); ok {
				if !httpx.IsAdminRole(p.User.Role) && run.TriggeredByUserID != "" && run.TriggeredByUserID != p.User.ID {
					return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only the run initiator or org admin may cancel this run")
				}
			}
		}
		reason := strings.TrimSpace(in.Body.Reason)
		if reason == "" {
			reason = "user_canceled"
		}
		updated, err := h.Agent.CancelRun(ctx, run.ID, reason)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.HA != nil && run.OwnerNode != "" && run.OwnerNode != h.HA.NodeID() {
			if pubErr := h.HA.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventRunCancel,
				OrgID:  run.OrgID,
				ConvID: run.ConversationID,
				RunID:  run.ID,
				Reason: reason,
			}); pubErr != nil {
				slog.Warn("failed to publish cross-node agent run cancel signal", "run_id", run.ID, "error", pubErr)
			}
		}
		if h.Audit != nil {
			actorType, actorID := "system", "agent-api"
			if p, ok := auth.PrincipalFromContext(ctx); ok {
				actorType, actorID = "user", p.User.ID
			}
			h.Audit.Record(ctx, coreops.AuditWriteInput{
				OrgID:      run.OrgID,
				SpaceID:    run.SpaceID,
				ActorType:  actorType,
				ActorID:    actorID,
				Action:     "agent.run.canceled",
				TargetType: "agent_run",
				TargetID:   run.ID,
				Detail:     map[string]any{"reason": reason},
				IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			})
		}
		out := &CancelAgentRunOutput{}
		out.Body.Run = updated
		out.Body.Canceled = true
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "sync-agent-run",
		Method:      http.MethodPost,
		Path:        "/api/v1/agent/runs/{run_id}/sync",
		Summary:     "Sync checkpoint or final offline state for an externally executed (desktop_local) run",
		Tags:        []string{"Agent"},
	}, func(ctx context.Context, in *SyncAgentRunInput) (*SyncAgentRunOutput, error) {
		run, err := h.requireRunAccess(ctx, in.RunID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		if run.ExecutionLocality != runtimeagent.LocalityDesktopLocal {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "external run sync is only permitted for desktop_local runs")
		}
		if h.Auth != nil {
			if p, ok := auth.PrincipalFromContext(ctx); ok {
				if !httpx.IsAdminRole(p.User.Role) && (run.TriggeredByUserID == "" || run.TriggeredByUserID != p.User.ID) {
					return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only the run initiator or org admin may sync this run")
				}
			}
		}

		res, err := h.Agent.SyncExternalRun(ctx, runtimeagent.SyncRunInput{
			RunID:             run.ID,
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
			if errors.Is(err, runtimeagent.ErrLeaseStale) {
				return nil, &leaseStaleStatusError{
					OK:      false,
					Code:    "ERR_LEASE_STALE",
					Message: err.Error(),
					status:  http.StatusConflict,
				}
			}
			return nil, httpx.MapErr(err)
		}

		if strings.EqualFold(strings.TrimSpace(in.Body.Phase), runtimeagent.SyncPhaseFinal) && !res.Deduplicated && h.Gateway != nil {
			userID := httpx.CurrentUserID(ctx)
			if userID == "" {
				userID = res.Run.TriggeredByUserID
			}
			usageRec := buildExternalRunUsageRecord(res.Run, userID, in.Body.TokenUsage)
			if uErr := h.Gateway.RecordUsage(ctx, usageRec); uErr != nil {
				slog.Warn("failed to record byos_local usage for headless external run", "run_id", res.Run.ID, "error", uErr)
			}
		}

		return &SyncAgentRunOutput{Body: res}, nil
	})
}

func (h *Handler) resolveAuthorizedSpace(ctx context.Context, spaceID, spaceSlug, perm string) (string, string, error) {
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)
	if spaceID == "" && spaceSlug == "" {
		return "", "", httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "space_id or space_slug is required")
	}
	if h.Store == nil {
		if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, perm); err != nil {
				return "", "", err
			}
			return spaceID, spaceSlug, nil
		}
		return "", "", httpx.ErrServiceUnavailable("storage backend")
	}

	orgID := httpx.CurrentOrgID(ctx)
	var sp storage.Space
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return "", "", httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "invalid space_id")
		}
		spaces, err := h.Store.ListSpaces(ctx)
		if err != nil {
			return "", "", httpx.MapErr(err)
		}
		found := false
		for _, candidate := range spaces {
			if candidate.ID == spaceID && (orgID == "" || candidate.OrgID == orgID) {
				sp = candidate
				found = true
				break
			}
		}
		if !found {
			return "", "", httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
		}
	} else {
		var err error
		sp, err = h.Store.GetSpaceBySlug(ctx, orgID, spaceSlug)
		if err != nil {
			return "", "", httpx.MapErr(err)
		}
	}

	if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, perm); err != nil {
		return "", "", err
	}
	return sp.ID, sp.Slug, nil
}

func (h *Handler) requireRunAccess(ctx context.Context, runID, requiredPerm string) (runtimeagent.AgentRun, error) {
	if h.Agent == nil {
		return runtimeagent.AgentRun{}, httpx.ErrDatabaseRequired("agent runtime service")
	}
	if h.Auth != nil {
		if _, ok := auth.PrincipalFromContext(ctx); !ok {
			return runtimeagent.AgentRun{}, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
		}
	}
	run, err := h.Agent.GetRun(ctx, strings.TrimSpace(runID))
	if err != nil {
		return runtimeagent.AgentRun{}, httpx.MapErr(err)
	}
	if h.Auth != nil {
		if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.Org.ID) != "" && run.OrgID != p.Org.ID {
			return runtimeagent.AgentRun{}, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "run not found")
		}
	}
	if err := httpx.CheckSpacePermission(ctx, h.Auth, run.SpaceID, requiredPerm); err != nil {
		return runtimeagent.AgentRun{}, err
	}
	if !h.canAccessConversationBoundRun(ctx, run) {
		return runtimeagent.AgentRun{}, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "conversation-bound run access requires run initiator or org admin")
	}
	return run, nil
}

func (h *Handler) canAccessConversationBoundRun(ctx context.Context, run runtimeagent.AgentRun) bool {
	if h.Auth == nil || strings.TrimSpace(run.ConversationID) == "" {
		return true
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return false
	}
	if httpx.IsAdminRole(p.User.Role) {
		return true
	}
	return run.TriggeredByUserID != "" && run.TriggeredByUserID == p.User.ID
}

func (h *Handler) resolveComputeNode(ctx context.Context, orgID, computeNodeID, computeNodeSlug string) (string, string, error) {
	if computeNodeID != "" {
		if _, parseErr := uuid.Parse(computeNodeID); parseErr != nil {
			if computeNodeSlug == "" {
				computeNodeSlug = computeNodeID
			}
			computeNodeID = ""
		} else if h.Compute != nil {
			nodes, nErr := h.Compute.ListNodes(ctx, compute.ListNodesFilter{OrgID: orgID})
			if nErr != nil {
				return "", "", httpx.MapErr(nErr)
			}
			found := false
			for _, n := range nodes {
				if n.ID == computeNodeID {
					if computeNodeSlug == "" {
						computeNodeSlug = n.Slug
					}
					found = true
					break
				}
			}
			if !found {
				return "", "", httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "compute node not found")
			}
		}
	}
	if computeNodeID == "" && computeNodeSlug != "" && h.Compute != nil {
		if node, nErr := h.Compute.GetNodeBySlug(ctx, orgID, computeNodeSlug); nErr == nil && node != nil {
			computeNodeID = node.ID
		}
	}
	return computeNodeID, computeNodeSlug, nil
}

func approvalPolicyRank(mode string) int {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "auto":
		return 1
	case "confirm_write":
		return 2
	case "confirm_all":
		return 3
	default:
		return 0
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" && s != "*" {
			return s
		}
	}
	return ""
}

func buildAgentPolicyFromSnapshot(prof contracts.AgentProfileBridgeSnapshot) *runtimeagent.AgentPolicy {
	policy := &runtimeagent.AgentPolicy{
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

func buildExternalRunUsageRecord(run runtimeagent.AgentRun, userID string, rawUsage json.RawMessage) gateway.UsageRecord {
	var parsed struct {
		Model              string  `json:"model"`
		PromptTokens       int     `json:"prompt_tokens"`
		CompletionTokens   int     `json:"completion_tokens"`
		CachedTokens       int     `json:"cached_tokens"`
		InputTokens        int     `json:"input_tokens"`
		OutputTokens       int     `json:"output_tokens"`
		CacheReadTokens    int     `json:"cache_read_tokens"`
		EstimatedCostCents float64 `json:"estimated_cost_cents"`
		LatencyMs          int     `json:"latency_ms"`
		OriginalCurrency   string  `json:"original_currency"`
	}
	if len(rawUsage) > 0 {
		_ = json.Unmarshal(rawUsage, &parsed)
	}
	promptTokens := parsed.PromptTokens
	if promptTokens == 0 {
		promptTokens = parsed.InputTokens
	}
	completionTokens := parsed.CompletionTokens
	if completionTokens == 0 {
		completionTokens = parsed.OutputTokens
	}
	cachedTokens := parsed.CachedTokens
	if cachedTokens == 0 {
		cachedTokens = parsed.CacheReadTokens
	}
	model := strings.TrimSpace(parsed.Model)
	if model == "" {
		model = strings.TrimSpace(run.ModelAlias)
	}
	if model == "" {
		model = strings.TrimSpace(run.Engine)
	}
	currency := strings.TrimSpace(parsed.OriginalCurrency)
	if currency == "" {
		currency = "USD"
	}
	costCents := int64(parsed.EstimatedCostCents)
	if run.BillingMode == runtimeagent.BillingModeBYOS || run.BillingMode == runtimeagent.BillingModeLocalFree {
		costCents = 0
	}
	return gateway.UsageRecord{
		OrgID:              run.OrgID,
		UserID:             strings.TrimSpace(userID),
		SpaceID:            run.SpaceID,
		ConversationID:     run.ConversationID,
		RunID:              run.ID,
		Model:              model,
		Source:             "byos_local",
		PromptTokens:       promptTokens,
		CompletionTokens:   completionTokens,
		CachedTokens:       cachedTokens,
		OriginalCurrency:   currency,
		EstimatedCostCents: &costCents,
		IsEstimated:        true,
		LatencyMS:          parsed.LatencyMs,
	}
}
